/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { PASSED_OVER_MS, criticalLayout } from './critical.js';
import { wholeAddress } from '../common/pointers.js';
import { imm32 } from '../../../system/x86.js';

/**
 * Slim reader/writer locks, condition variables and one-time initialisation:
 * the synchronisation a program built for Vista and later reaches for instead
 * of critical sections and events. Each is one pointer-sized word the program
 * allocated and zeroed, and none needs a handle.
 *
 * What a thread waits for is kept here, by the word's address, and the word
 * itself is kept true -- zero while an SRW lock is free, its low bit set while
 * it is held and the holders counted above it while they share -- because a
 * program statically initialises one to zero and may look at it.
 *
 * Sleeping on a condition variable is two halves. Joining the variable's queue
 * and releasing the lock happen in one host call, because a wake that fell
 * between them would be lost for good. Taking the lock back afterwards is the
 * program's own call to acquire it, made by a few guest instructions after the
 * wait returns -- exactly what the wait promises, and something that may
 * itself have to wait.
 */

/**
 * An SRW lock's word, Windows' own layout: held; someone waits, and then every
 * release comes to the host to hand it on and only the host changes the word;
 * and the readers inside, counted from bit 4.
 */
export const SRW = Object.freeze({ HELD: 0x1, WAITING: 0x2, SHARED: 0x10 });

/** InitOnceBeginInitialize's and InitOnceComplete's flags. */
const INIT_ONCE_CHECK_ONLY = 0x1;
const INIT_ONCE_ASYNC = 0x2;
const INIT_ONCE_INIT_FAILED = 0x4;

/**
 * An INIT_ONCE's word: nobody has begun, one thread is initialising, some
 * are initialising without waiting on each other, or done -- then with the
 * context in the bits above the state.
 */
const ONCE_FRESH = 0;
const ONCE_RUNNING = 1;
const ONCE_DONE = 2;
const ONCE_RUNNING_ASYNC = 3;

const ERROR_INVALID_PARAMETER = 87;
const ERROR_GEN_FAILURE = 31;

/** SleepConditionVariableSRW's flag: the lock is held, and taken back, shared. */
const CONDITION_VARIABLE_LOCKMODE_SHARED = 0x1;
const INFINITE = 0xffffffff;
/** What a condition variable's sleep that ran out of time leaves as the error. */
const ERROR_TIMEOUT = 1460;

/**
 * A near call from `at` to `target`.
 *
 * @param {number} at @param {number} target
 * @returns {number[]}
 */
const call = (at, target)=>[0xe8, ...imm32(target - (at + 5))];

/**
 * BOOL SleepConditionVariableSRW(PCONDITION_VARIABLE, PSRWLOCK, DWORD, ULONG),
 * as guest code around the host's wait:
 *
 *     push the four arguments; call <cv-sleep-srw>
 *     push eax
 *     test eax, eax; jnz back; call <cv-timed-out>
 *   back:
 *     test byte [flags], LOCKMODE_SHARED
 *     push lock
 *     jz exclusive
 *     call AcquireSRWLockShared; jmp done
 *   exclusive:
 *     call AcquireSRWLockExclusive
 *   done:
 *     pop eax; ret 16
 *
 * @param {number} at
 * @param {{ sleep: number, timedOut: number, shared: number, exclusive: number }} traps
 * @returns {Uint8Array}
 */
export function sleepSrwCode(at, { sleep, timedOut, shared, exclusive }){
    return new Uint8Array([
        0xff, 0x74, 0x24, 0x10, //                push [esp+16]   flags
        0xff, 0x74, 0x24, 0x10, //                push [esp+16]   milliseconds
        0xff, 0x74, 0x24, 0x10, //                push [esp+16]   lock
        0xff, 0x74, 0x24, 0x10, //                push [esp+16]   condition variable
        ...call(at + 16, sleep),
        0x50, //                                  push eax
        0x85, 0xc0, //                            test eax, eax
        0x75, 0x05, //                            jnz back (+5)
        ...call(at + 26, timedOut),
        // back:
        0xf6, 0x44, 0x24, 0x14, CONDITION_VARIABLE_LOCKMODE_SHARED, // test byte [esp+20], 1
        0xff, 0x74, 0x24, 0x0c, //                push [esp+12]   lock
        0x74, 0x07, //                            jz exclusive (+7)
        ...call(at + 42, shared),
        0xeb, 0x05, //                            jmp done (+5)
        // exclusive:
        ...call(at + 49, exclusive),
        // done:
        0x58, //                                  pop eax
        0xc2, 0x10, 0x00, //                      ret 16
    ]);
}

/**
 * A near jump from `at` to `target`.
 *
 * @param {number} at @param {number} target
 * @returns {number[]}
 */
const jump = (at, target)=>[0xe9, ...imm32(target - (at + 5))];

/**
 * The SRW lock's six exports as 32-bit guest code: what takes or lets go of a
 * lock nobody waits for is the program's own `lock cmpxchg` on the word
 * (`SRW`), and only what has to wait or wake jumps to the host's trap with the
 * caller's stack as it came. The tries never trap. A .NET runtime loading took
 * and let go of one some 1 300 times a second, each a crossing.
 *
 *   AcquireSRWLockExclusive:          ReleaseSRWLockExclusive:
 *     mov ecx, [esp+4]                  mov ecx, [esp+4]
 *     xor eax, eax                      mov eax, HELD
 *     mov edx, HELD                     xor edx, edx
 *     lock cmpxchg [ecx], edx           lock cmpxchg [ecx], edx
 *     jnz trap                          jnz trap      ; shared, or someone waits
 *     ret 4                             ret 4
 *
 *   AcquireSRWLockShared:             ReleaseSRWLockShared:
 *     mov ecx, [esp+4]                  mov ecx, [esp+4]
 *     mov eax, [ecx]                    mov eax, [ecx]
 *   again:                            again:
 *     test al, WAITING; jnz trap        test al, WAITING; jnz trap
 *     cmp eax, HELD; je trap            xor edx, edx
 *     lea edx, [eax+SHARED]             cmp eax, HELD|SHARED; je swap   ; the last reader
 *     test eax, eax; jnz swap           jb trap                         ; not held shared
 *     mov edx, HELD|SHARED              lea edx, [eax-SHARED]
 *   swap:                             swap:
 *     lock cmpxchg [ecx], edx           lock cmpxchg [ecx], edx
 *     jnz again                         jnz again
 *     ret 4                             ret 4
 *
 * TryAcquireSRWLockExclusive is the first with `sete al; movzx eax, al` for
 * the jump, TryAcquireSRWLockShared the third answering 1, or 0 where it
 * would trap.
 *
 * @param {number} at  Where the six are placed, one after another.
 * @param {{ acquireExclusive: number, releaseExclusive: number,
 *     acquireShared: number, releaseShared: number }} traps
 * @returns {{ code: Uint8Array, entries: { acquireExclusive: number,
 *     releaseExclusive: number, acquireShared: number, releaseShared: number,
 *     tryExclusive: number, tryShared: number } }}
 */
export function srwCode(at, traps){
    const HELD = SRW.HELD;
    const WAITING = SRW.WAITING;
    const ONE_READER = SRW.HELD | SRW.SHARED;
    /** @type {number[]} */
    const bytes = [];
    /** @type {Record<string, number>} */
    const entries = {};
    /** @param {string} name @param {(start: number) => number[]} routine */
    const add = (name, routine)=>{
        entries[name] = at + bytes.length;
        bytes.push(...routine(at + bytes.length));
    };
    add('acquireExclusive', start=>[
        0x8b, 0x4c, 0x24, 0x04, //                mov ecx, [esp+4]
        0x31, 0xc0, //                            xor eax, eax
        0xba, ...imm32(HELD), //                  mov edx, HELD
        0xf0, 0x0f, 0xb1, 0x11, //                lock cmpxchg [ecx], edx
        0x75, 0x03, //                            jnz trap (+3)
        0xc2, 0x04, 0x00, //                      ret 4
        ...jump(start + 20, traps.acquireExclusive),
    ]);
    add('tryExclusive', ()=>[
        0x8b, 0x4c, 0x24, 0x04, //                mov ecx, [esp+4]
        0x31, 0xc0, //                            xor eax, eax
        0xba, ...imm32(HELD), //                  mov edx, HELD
        0xf0, 0x0f, 0xb1, 0x11, //                lock cmpxchg [ecx], edx
        0x0f, 0x94, 0xc0, //                      sete al
        0x0f, 0xb6, 0xc0, //                      movzx eax, al
        0xc2, 0x04, 0x00, //                      ret 4
    ]);
    add('releaseExclusive', start=>[
        0x8b, 0x4c, 0x24, 0x04, //                mov ecx, [esp+4]
        0xb8, ...imm32(HELD), //                  mov eax, HELD
        0x31, 0xd2, //                            xor edx, edx
        0xf0, 0x0f, 0xb1, 0x11, //                lock cmpxchg [ecx], edx
        0x75, 0x03, //                            jnz trap (+3)
        0xc2, 0x04, 0x00, //                      ret 4
        ...jump(start + 20, traps.releaseExclusive),
    ]);
    add('acquireShared', start=>[
        0x8b, 0x4c, 0x24, 0x04, //          00    mov ecx, [esp+4]
        0x8b, 0x01, //                      04    mov eax, [ecx]
        // again:
        0xa8, WAITING, //                   06    test al, WAITING
        0x75, 0x1a, //                      08    jnz trap (0x24)
        0x83, 0xf8, HELD, //                0a    cmp eax, HELD
        0x74, 0x15, //                      0d    je trap (0x24)
        0x8d, 0x50, SRW.SHARED, //          0f    lea edx, [eax+SHARED]
        0x85, 0xc0, //                      12    test eax, eax
        0x75, 0x05, //                      14    jnz swap (0x1b)
        0xba, ...imm32(ONE_READER), //      16    mov edx, HELD|SHARED
        // swap:
        0xf0, 0x0f, 0xb1, 0x11, //          1b    lock cmpxchg [ecx], edx
        0x75, 0xe5, //                      1f    jnz again (0x06)
        0xc2, 0x04, 0x00, //                21    ret 4
        ...jump(start + 0x24, traps.acquireShared),
    ]);
    add('tryShared', ()=>[
        0x8b, 0x4c, 0x24, 0x04, //          00    mov ecx, [esp+4]
        0x8b, 0x01, //                      04    mov eax, [ecx]
        // again:
        0xa8, WAITING, //                   06    test al, WAITING
        0x75, 0x1f, //                      08    jnz fail (0x29)
        0x83, 0xf8, HELD, //                0a    cmp eax, HELD
        0x74, 0x1a, //                      0d    je fail (0x29)
        0x8d, 0x50, SRW.SHARED, //          0f    lea edx, [eax+SHARED]
        0x85, 0xc0, //                      12    test eax, eax
        0x75, 0x05, //                      14    jnz swap (0x1b)
        0xba, ...imm32(ONE_READER), //      16    mov edx, HELD|SHARED
        // swap:
        0xf0, 0x0f, 0xb1, 0x11, //          1b    lock cmpxchg [ecx], edx
        0x75, 0xe5, //                      1f    jnz again (0x06)
        0xb8, ...imm32(1), //               21    mov eax, 1
        0xc2, 0x04, 0x00, //                26    ret 4
        // fail:
        0x31, 0xc0, //                      29    xor eax, eax
        0xc2, 0x04, 0x00, //                2b    ret 4
    ]);
    add('releaseShared', start=>[
        0x8b, 0x4c, 0x24, 0x04, //          00    mov ecx, [esp+4]
        0x8b, 0x01, //                      04    mov eax, [ecx]
        // again:
        0xa8, WAITING, //                   06    test al, WAITING
        0x75, 0x15, //                      08    jnz trap (0x1f)
        0x31, 0xd2, //                      0a    xor edx, edx
        0x83, 0xf8, ONE_READER, //          0c    cmp eax, HELD|SHARED
        0x74, 0x05, //                      0f    je swap (0x16)
        0x72, 0x0c, //                      11    jb trap (0x1f)
        0x8d, 0x50, 0x100 - SRW.SHARED, //  13    lea edx, [eax-SHARED]
        // swap:
        0xf0, 0x0f, 0xb1, 0x11, //          16    lock cmpxchg [ecx], edx
        0x75, 0xea, //                      1a    jnz again (0x06)
        0xc2, 0x04, 0x00, //                1c    ret 4
        ...jump(start + 0x1f, traps.releaseShared),
    ]);
    return { code: new Uint8Array(bytes),
        entries: /** @type {any} */ (entries) };
}

/**
 * BOOL SleepConditionVariableCS(PCONDITION_VARIABLE, PCRITICAL_SECTION, DWORD),
 * the same shape, taking the section back through EnterCriticalSection.
 *
 * @param {number} at
 * @param {{ sleep: number, timedOut: number, enter: number }} traps
 * @returns {Uint8Array}
 */
export function sleepCsCode(at, { sleep, timedOut, enter }){
    return new Uint8Array([
        0xff, 0x74, 0x24, 0x0c, //                push [esp+12]   milliseconds
        0xff, 0x74, 0x24, 0x0c, //                push [esp+12]   critical section
        0xff, 0x74, 0x24, 0x0c, //                push [esp+12]   condition variable
        ...call(at + 12, sleep),
        0x50, //                                  push eax
        0x85, 0xc0, //                            test eax, eax
        0x75, 0x05, //                            jnz back (+5)
        ...call(at + 22, timedOut),
        // back:
        0xff, 0x74, 0x24, 0x0c, //                push [esp+12]   critical section
        ...call(at + 31, enter),
        0x58, //                                  pop eax
        0xc2, 0x0c, 0x00, //                      ret 12
    ]);
}

/**
 * BOOL InitOnceExecuteOnce(PINIT_ONCE, PINIT_ONCE_FN, PVOID Parameter,
 * LPVOID *Context), as guest code: the host says whether this thread is the
 * one to initialise, the program's own function does it, and the host is told
 * how it went.
 *
 *     push Context; push InitOnce; call <init-once-begin>
 *     cmp eax, 1; je run
 *     test eax, eax; sete al; movzx eax, al; ret 16    ; done: TRUE, refused: FALSE
 *   run:
 *     push Context; push Parameter; push InitOnce; call [InitFn]
 *     push Context; push eax; push InitOnce; call <init-once-end>
 *     ret 16
 *
 * @param {number} at
 * @param {{ begin: number, end: number }} traps
 * @returns {Uint8Array}
 */
export function executeOnceCode(at, { begin, end }){
    return new Uint8Array([
        0xff, 0x74, 0x24, 0x10, //                push [esp+16]   Context
        0xff, 0x74, 0x24, 0x08, //                push [esp+8]    InitOnce
        ...call(at + 8, begin),
        0x83, 0xf8, 0x01, //                      cmp eax, 1
        0x74, 0x0b, //                            je run (+11)
        0x85, 0xc0, //                            test eax, eax
        0x0f, 0x94, 0xc0, //                      sete al
        0x0f, 0xb6, 0xc0, //                      movzx eax, al
        0xc2, 0x10, 0x00, //                      ret 16
        // run:
        0xff, 0x74, 0x24, 0x10, //                push [esp+16]   Context
        0xff, 0x74, 0x24, 0x10, //                push [esp+16]   Parameter
        0xff, 0x74, 0x24, 0x0c, //                push [esp+12]   InitOnce
        0xff, 0x54, 0x24, 0x14, //                call [esp+20]   InitFn
        0xff, 0x74, 0x24, 0x10, //                push [esp+16]   Context
        0x50, //                                  push eax
        0xff, 0x74, 0x24, 0x0c, //                push [esp+12]   InitOnce
        ...call(at + 54, end),
        0xc2, 0x10, 0x00, //                      ret 16
    ]);
}

/**
 * The x86-64 routines below call the host's traps through `call rel32`s whose
 * displacements the loader fills in (`jumps`, each named by the trap it
 * reaches), as it fills the `jmp rel32` of every other export placed with its
 * module. Each takes a frame of 40 bytes -- the home space its callees are
 * owed, and eight bytes of its own, RSP a multiple of 16 at every call -- and
 * keeps its arguments in its own home space across the calls.
 *
 * @typedef {{ code: Uint8Array, jumps: { at: number, trap: string }[] }} LongRoutine
 */

/** The four argument registers into the home space, then `sub rsp, 40`. */
const LONG_ENTRY = [
    0x48, 0x89, 0x4c, 0x24, 0x08, //              mov [rsp+8], rcx
    0x48, 0x89, 0x54, 0x24, 0x10, //              mov [rsp+16], rdx
    0x4c, 0x89, 0x44, 0x24, 0x18, //              mov [rsp+24], r8
    0x4c, 0x89, 0x4c, 0x24, 0x20, //              mov [rsp+32], r9
    0x48, 0x83, 0xec, 0x28, //                    sub rsp, 40
];
/** Where, past `sub rsp, 40`, the caller's RCX, RDX, R8 and R9 were kept. */
const HOME = [0x30, 0x38, 0x40, 0x48];
/** The eight bytes of the frame no callee owns: the answer kept across a call. */
const KEPT = 0x20;

/**
 * Lays out a routine of byte runs and `call`/`jmp` to named traps.
 *
 * @param {(number[] | { call: string } | { jmp: string })[]} parts
 * @returns {LongRoutine}
 */
const longRoutine = parts=>{
    /** @type {number[]} */
    const code = [];
    /** @type {{ at: number, trap: string }[]} */
    const jumps = [];
    for (const part of parts)
    {
        if (Array.isArray(part))
        {
            code.push(...part);
            continue;
        }
        const calls = 'call' in part;
        code.push(calls ? 0xe8 : 0xe9);
        jumps.push({ at: code.length, trap: calls ? part.call : part.jmp });
        code.push(0, 0, 0, 0);
    }
    return { code: new Uint8Array(code), jumps };
};

/**
 * SleepConditionVariableSRW in a 64-bit process, as `sleepSrwCode` is at 32
 * bits: the variable, lock, time and flags in RCX, RDX, R8 and R9.
 *
 *     (entry)
 *     call <cv-sleep-srw>                 ; the four as they came
 *     mov [rsp+32], eax
 *     test eax, eax; jnz back; call <cv-timed-out>
 *   back:
 *     mov rcx, [rsp+56]                   ; lock
 *     test byte [rsp+72], LOCKMODE_SHARED ; flags
 *     jz exclusive
 *     call <srw-acquire-shared>; jmp done
 *   exclusive:
 *     call <srw-acquire-exclusive>
 *   done:
 *     mov eax, [rsp+32]; add rsp, 40; ret
 *
 * @returns {LongRoutine}
 */
export const sleepSrwLongCode = ()=>longRoutine([
    LONG_ENTRY,
    { call: 'sleep' },
    [0x89, 0x44, 0x24, KEPT], //                 mov [rsp+32], eax
    [0x85, 0xc0, 0x75, 0x05], //                 test eax, eax; jnz back (+5)
    { call: 'timedOut' },
    // back:
    [0x48, 0x8b, 0x4c, 0x24, HOME[1]], //        mov rcx, [rsp+56]
    [0xf6, 0x44, 0x24, HOME[3], CONDITION_VARIABLE_LOCKMODE_SHARED], // test byte [rsp+72], 1
    [0x74, 0x07], //                             jz exclusive (+7)
    { call: 'shared' },
    [0xeb, 0x05], //                             jmp done (+5)
    // exclusive:
    { call: 'exclusive' },
    // done:
    [0x8b, 0x44, 0x24, KEPT], //                 mov eax, [rsp+32]
    [0x48, 0x83, 0xc4, 0x28, 0xc3], //           add rsp, 40; ret
]);

/**
 * SleepConditionVariableCS in a 64-bit process: the same shape, taking the
 * section back through EnterCriticalSection's trap.
 *
 * @returns {LongRoutine}
 */
export const sleepCsLongCode = ()=>longRoutine([
    LONG_ENTRY,
    { call: 'sleep' },
    [0x89, 0x44, 0x24, KEPT], //                 mov [rsp+32], eax
    [0x85, 0xc0, 0x75, 0x05], //                 test eax, eax; jnz back (+5)
    { call: 'timedOut' },
    // back:
    [0x48, 0x8b, 0x4c, 0x24, HOME[1]], //        mov rcx, [rsp+56]   critical section
    { call: 'enter' },
    [0x8b, 0x44, 0x24, KEPT], //                 mov eax, [rsp+32]
    [0x48, 0x83, 0xc4, 0x28, 0xc3], //           add rsp, 40; ret
]);

/**
 * InitOnceExecuteOnce in a 64-bit process, as `executeOnceCode` is at 32
 * bits: InitOnce, InitFn, Parameter and Context in RCX, RDX, R8 and R9. The
 * program's function is called as the x64 convention calls, and its BOOL --
 * EAX, RAX's upper half being undefined -- goes to the host as it is.
 *
 *     (entry)
 *     mov rdx, r9; call <init-once-begin>          ; InitOnce, Context
 *     cmp eax, 1; je run
 *     test eax, eax; sete al; movzx eax, al
 *     add rsp, 40; ret                             ; done: TRUE, refused: FALSE
 *   run:
 *     mov rcx, [rsp+48]; mov rdx, [rsp+64]; mov r8, [rsp+72]
 *     call [rsp+56]                                ; InitFn(InitOnce, Parameter, Context)
 *     mov rcx, [rsp+48]; mov edx, eax; mov r8, [rsp+72]
 *     add rsp, 40; jmp <init-once-end>
 *
 * @returns {LongRoutine}
 */
export const executeOnceLongCode = ()=>longRoutine([
    LONG_ENTRY,
    [0x4c, 0x89, 0xca], //                       mov rdx, r9
    { call: 'begin' },
    [0x83, 0xf8, 0x01, 0x74, 0x0d], //           cmp eax, 1; je run (+13)
    [0x85, 0xc0, 0x0f, 0x94, 0xc0, 0x0f, 0xb6, 0xc0], // test eax, eax; sete al; movzx eax, al
    [0x48, 0x83, 0xc4, 0x28, 0xc3], //           add rsp, 40; ret
    // run:
    [0x48, 0x8b, 0x4c, 0x24, HOME[0]], //        mov rcx, [rsp+48]   InitOnce
    [0x48, 0x8b, 0x54, 0x24, HOME[2]], //        mov rdx, [rsp+64]   Parameter
    [0x4c, 0x8b, 0x44, 0x24, HOME[3]], //        mov r8, [rsp+72]    Context
    [0xff, 0x54, 0x24, HOME[1]], //              call [rsp+56]       InitFn
    [0x48, 0x8b, 0x4c, 0x24, HOME[0]], //        mov rcx, [rsp+48]
    [0x89, 0xc2], //                             mov edx, eax
    [0x4c, 0x8b, 0x44, 0x24, HOME[3]], //        mov r8, [rsp+72]
    [0x48, 0x83, 0xc4, 0x28], //                 add rsp, 40
    { jmp: 'end' },
]);

/**
 * @typedef {Object} SlimHost
 * @property {any} kernel
 * @property {import('../common/guest.js').Guest} guest
 * @property {(address: number, expected: number, value: number) => number} [compareExchangeU32]
 *           indivisible against the guest's threads on the process's other executors
 * @property {() => any} currentThread
 * @property {(thread?: any) => any} park
 * @property {(bytes: number) => number} allocate
 * @property {(bytes: number) => number} [allocateCode]
 * @property {(code: number) => void} [setLastError]
 * @property {{ wake: (address: number) => number }} critical
 * @property {number} [pointerSize]  8 in a 64-bit process; absent, 4.
 */

/**
 * What a 64-bit process's module hands an export's x86-64 as it is placed.
 *
 * @typedef {{ register: (trap: any) => number,
 *     jump: (at: number, target: number) => void }} LongBuilder
 */

/**
 * @param {SlimHost} host
 * @param {(builder: any) => number} enterCritical
 *        Where EnterCriticalSection's guest code is, placed on first use.
 * @param {(args: number[]) => any} [enterSection]
 *        EnterCriticalSection's trap, which a 64-bit process's sleep takes
 *        the section back through.
 */
export function createSlimSync(host, enterCritical, enterSection){
    const { guest } = host;
    const { kernel } = host;
    const CS = criticalLayout(host.pointerSize);
    /** An SRW lock, condition variable, INIT_ONCE or context: a pointer's width. */
    const WORD = host.pointerSize ?? 4;

    /** @typedef {{ thread: any, exclusive: boolean, since: number, reason: string }} Waiter */
    /**
     * The threads waiting for each SRW lock, in arrival order. The word itself
     * is the lock (`SRW`): the guest's own instructions take and let go of one
     * nobody waits for, and only what they cannot do comes here.
     *
     * @type {Map<number, Waiter[]>}
     */
    const locks = new Map();
    /** Whom each lock was handed on to last: a writer, or readers. @type {Map<number, Waiter[]>} */
    const handed = new Map();
    /** @type {Map<number, any[]>} */
    const conditions = new Map();

    /** @param {number} address */
    const lockWord = address=>guest.u32(address);
    /**
     * The word replaced by `value` if it still holds `expected`, answering
     * what it held: a thread on another executor takes and lets go of the lock
     * with `lock cmpxchg` meanwhile, and a plain store would undo it.
     *
     * @param {number} address @param {number} expected @param {number} value
     */
    const swapWord = (address, expected, value)=>{
        if (host.compareExchangeU32 !== undefined)
        {
            return host.compareExchangeU32(address, expected >>> 0, value >>> 0) >>> 0;
        }
        const held = lockWord(address);
        if (held === expected >>> 0)
        {
            guest.set32(address, value);
        }
        return held;
    };

    /**
     * What a word taken now becomes, or null when it cannot be taken: free
     * for a writer; free or shared for a reader with nobody waiting, or a
     * stream of readers would keep a waiting writer out for ever.
     *
     * @param {number} word @param {boolean} exclusive
     * @returns {number | null}
     */
    const takenAs = (word, exclusive)=>{
        if (word === 0)
        {
            return exclusive ? SRW.HELD : SRW.HELD | SRW.SHARED;
        }
        return !exclusive && (word & SRW.WAITING) === 0 && (word & SRW.HELD) !== 0
            && word >= SRW.SHARED ? word + SRW.SHARED : null;
    };

    /**
     * Takes the lock at once when it can be taken, as the guest code does.
     *
     * @param {number} address @param {boolean} exclusive
     */
    const take = (address, exclusive)=>{
        for (;;)
        {
            const word = lockWord(address);
            const next = takenAs(word, exclusive);
            if (next === null)
            {
                return false;
            }
            if (swapWord(address, word, next) === word)
            {
                return true;
            }
        }
    };

    /** The word of a lock these hold: free, a writer's, or so many readers'. @param {Waiter[]} holders */
    const heldBy = holders=>(holders.length === 0 ? 0
        : holders[0].exclusive ? SRW.HELD : SRW.HELD | holders.length * SRW.SHARED);

    /**
     * Takes a lock for the running thread back from those it was handed on to,
     * none of whom has run since, as a section is (`critical.js`,
     * `roadmap/decisions.md` A304): they wait on, first in the queue.
     *
     * @param {number} address @param {number} word @param {boolean} exclusive
     */
    const takeBack = (address, word, exclusive)=>{
        const holders = handed.get(address);
        if (!holders || (word & ~SRW.WAITING) !== heldBy(holders)
            || kernel.clock.virtualTime() - holders[0].since >= PASSED_OVER_MS
            // A reader joins readers, or waits behind the writer who waits for them.
            || (!exclusive && !holders[0].exclusive))
        {
            return false;
        }
        const back = holders.filter(({ thread, reason })=>kernel.rewait(thread, reason));
        const taken = (exclusive ? SRW.HELD : SRW.HELD | SRW.SHARED) | SRW.WAITING;
        if (back.length < holders.length || swapWord(address, word, taken) !== word)
        {
            for (const { thread } of back)
            {
                kernel.wake(thread, 0);
            }
            return false;
        }
        handed.delete(address);
        locks.set(address, [...holders, ...locks.get(address) ?? []]);
        return true;
    };

    /**
     * Hands a lock its last holder let go of to whoever waits first: one
     * writer, or every reader queued before the next writer. The word says
     * someone waits until the queue is empty, and while it does no guest code
     * changes it.
     *
     * @param {number} address @param {number} word
     */
    const handOn = (address, word)=>{
        const waiters = locks.get(address) ?? [];
        const writer = waiters.findIndex(waiter=>waiter.exclusive);
        const taking = waiters.splice(0, writer === 0 ? 1 : writer < 0 ? waiters.length : writer);
        for (const { thread } of taking)
        {
            kernel.wake(thread, 0);
        }
        let next = heldBy(taking);
        if (taking.length > 0)
        {
            handed.set(address, taking);
        }
        else
        {
            handed.delete(address);
        }
        if (waiters.length > 0)
        {
            next |= SRW.WAITING;
        }
        else
        {
            locks.delete(address);
        }
        swapWord(address, word, next);
    };

    /** @param {number} address @param {boolean} exclusive */
    const acquire = (address, exclusive)=>{
        const thread = host.currentThread();
        for (;;)
        {
            const word = lockWord(address);
            const next = takenAs(word, exclusive);
            if (next !== null)
            {
                if (swapWord(address, word, next) === word)
                {
                    return 0;
                }
                continue;
            }
            if (takeBack(address, word, exclusive))
            {
                return 0;
            }
            // Marked as waited for first: from then on a release cannot be
            // the guest's own and comes here to hand the lock on.
            if ((word & SRW.WAITING) === 0
                && swapWord(address, word, word | SRW.WAITING) !== word)
            {
                continue;
            }
            const waiters = locks.get(address) ?? [];
            const reason = `${exclusive ? 'exclusive' : 'shared'} SRW lock`
                + ` 0x${address.toString(16)}`;
            waiters.push({ thread, exclusive, since: kernel.clock.virtualTime(), reason });
            locks.set(address, waiters);
            kernel.block(thread, reason);
            return host.park(thread);
        }
    };

    /** @param {number} address @param {boolean} exclusive */
    const release = (address, exclusive)=>{
        for (;;)
        {
            const word = lockWord(address);
            // A writer, or the last reader: free, or handed on. A word the
            // program set by hand, no acquire ever seen, is released the same
            // way (Wine's kernel32 sync test_srwlock_quirk).
            const last = exclusive || word < 2 * SRW.SHARED;
            if ((word & SRW.WAITING) !== 0)
            {
                if (last)
                {
                    handOn(address, word);
                }
                else
                {
                    swapWord(address, word, word - SRW.SHARED);
                }
                return;
            }
            if (swapWord(address, word, last ? 0 : word - SRW.SHARED) === word)
            {
                return;
            }
        }
    };

    // A sleeper whose time ran out has stopped waiting: a wake that found it
    // still queued would be spent on nobody.
    kernel.onTimeout((/** @type {any} */ thread)=>{
        for (const queue of conditions.values())
        {
            const at = queue.indexOf(thread);
            if (at >= 0)
            {
                queue.splice(at, 1);
            }
        }
    }, conditions);

    /**
     * Queues the caller on a condition variable, then lets go of the lock,
     * and answers TRUE when woken or FALSE when the time runs out.
     *
     * @param {number} variable @param {number} milliseconds @param {() => void} letGo
     */
    const sleep = (variable, milliseconds, letGo)=>{
        const thread = host.currentThread();
        const wait = wholeAddress(milliseconds);
        if (wait === 0)
        {
            letGo();
            return 0;
        }
        let queue = conditions.get(variable);
        if (!queue)
        {
            queue = [];
            conditions.set(variable, queue);
        }
        queue.push(thread);
        kernel.block(thread, `condition variable 0x${variable.toString(16)}`,
            wait === INFINITE
                ? undefined
                : { deadline: kernel.clock.virtualTime() + wait, result: 0 });
        letGo();
        return host.park(thread);
    };

    /** @param {number} variable @param {number} count */
    const wakeSleepers = (variable, count)=>{
        const queue = conditions.get(variable) ?? [];
        for (const thread of queue.splice(0, Math.min(count, queue.length)))
        {
            kernel.wake(thread, 1);
        }
    };

    /**
     * Leaves a critical section the caller entered once, as LeaveCriticalSection
     * would, from the host: the owner and its count cleared, then the count of
     * those wanting it lowered, and a waiter handed it when there is one.
     *
     * @param {number} section
     */
    const leaveSection = section=>{
        guest.set32(section + CS.RECURSION_COUNT, 0);
        guest.set32(section + CS.OWNING_THREAD, 0);
        // The count goes down as LeaveCriticalSection's `lock dec` takes it:
        // a thread on another executor entering meanwhile takes it up with
        // `lock inc`, and a plain store of the count read before lost that --
        // the section read free with the thread parked on it, never woken.
        const at = section + CS.LOCK_COUNT;
        let lockCount;
        for (;;)
        {
            const was = guest.i32(at);
            lockCount = (was - 1) | 0;
            if (host.compareExchangeU32 === undefined)
            {
                guest.set32(at, lockCount);
                break;
            }
            if ((host.compareExchangeU32(at, was >>> 0, lockCount >>> 0) | 0) === was)
            {
                break;
            }
        }
        if (lockCount >= 0)
        {
            host.critical.wake(section);
        }
    };

    /**
     * The traps the sleeps' guest code calls, by the name their x86-64
     * routines give them (`sleepSrwLongCode`, `sleepCsLongCode`).
     */
    const sleepTraps = {
        timedOut: {
            argBytes: 0,
            handler: ()=>{
                host.setLastError?.(ERROR_TIMEOUT);
                return 0;
            },
        },
        shared: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([lock])=>acquire(lock >>> 0, false),
        },
        exclusive: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([lock])=>acquire(lock >>> 0, true),
        },
        sleepSrw: {
            argBytes: 16,
            /** @param {number[]} args */
            handler: ([variable, lock, milliseconds, flags])=>sleep(variable >>> 0,
                milliseconds, ()=>release(lock >>> 0,
                    (flags & CONDITION_VARIABLE_LOCKMODE_SHARED) === 0)),
        },
        sleepCs: {
            argBytes: 12,
            /** @param {number[]} args */
            handler: ([variable, section, milliseconds])=>sleep(variable >>> 0,
                milliseconds, ()=>leaveSection(section >>> 0)),
        },
    };

    /** @type {ReturnType<typeof srwCode>['entries'] | null} */
    let srwEntries = null;
    /**
     * The SRW lock's guest code, placed on first use; what it cannot do
     * itself reaches these traps, each answering as the export's handler.
     *
     * @param {any} builder
     */
    const srwPlaced = builder=>{
        if (srwEntries)
        {
            return srwEntries;
        }
        /** @param {(lock: number) => any} answer */
        const trap = answer=>({ argBytes: 4,
            /** @param {number[]} args */
            handler: (/** @type {number[]} */ [lock])=>answer(lock >>> 0) });
        const traps = {
            acquireExclusive: builder.register('<srw-wait-exclusive>',
                trap(lock=>acquire(lock, true))),
            acquireShared: builder.register('<srw-wait-shared>', trap(lock=>acquire(lock, false))),
            releaseExclusive: builder.register('<srw-wake-exclusive>', trap(lock=>{
                release(lock, true);
                return 0;
            })),
            releaseShared: builder.register('<srw-wake-shared>', trap(lock=>{
                release(lock, false);
                return 0;
            })),
        };
        const size = srwCode(0, traps).code.length;
        const at = (host.allocateCode ?? host.allocate)(size);
        const { code, entries } = srwCode(at, traps);
        guest.setBytes(at, code);
        srwEntries = entries;
        return entries;
    };

    /** @type {{ srw: number, cs: number } | null} */
    let stubs = null;
    /** @param {any} builder */
    const placed = builder=>{
        if (stubs)
        {
            return stubs;
        }
        const timedOut = builder.register('<cv-timed-out>', sleepTraps.timedOut);
        const traps = {
            timedOut,
            shared: builder.register('<srw-acquire-shared>', sleepTraps.shared),
            exclusive: builder.register('<srw-acquire-exclusive>', sleepTraps.exclusive),
        };
        const sleepSrw = builder.register('<cv-sleep-srw>', sleepTraps.sleepSrw);
        const sleepCs = builder.register('<cv-sleep-cs>', sleepTraps.sleepCs);
        /** @param {(at: number) => Uint8Array} code */
        const place = code=>{
            const at = (host.allocateCode ?? host.allocate)(code(0).length);
            guest.setBytes(at, code(at));
            return at;
        };
        stubs = {
            srw: place(at=>sleepSrwCode(at, { ...traps, sleep: sleepSrw })),
            cs: place(at=>sleepCsCode(at,
                { sleep: sleepCs, timedOut, enter: enterCritical(builder) })),
        };
        return stubs;
    };

    /**
     * An x86-64 routine bound as its module is placed: each of its calls
     * reaches the trap it names.
     *
     * @param {LongRoutine} routine
     * @param {Record<string, { argBytes?: number, sig?: string, handler: (args: number[]) => any
     *     }>} traps
     * @returns {(builder: LongBuilder) => Uint8Array}
     */
    const bindLong = (routine, traps)=>builder=>{
        for (const { at, trap } of routine.jumps)
        {
            builder.jump(at, builder.register(traps[trap]));
        }
        return routine.code;
    };

    /** @param {number} address */
    const clear = address=>guest.fill(address, 0, WORD);

    /**
     * A pointer-sized word: an INIT_ONCE, or the context one hands out.
     *
     * @param {number} address @param {number} value
     */
    const publishOnce = (address, value)=>{
        if (address !== 0)
        {
            // Below 4 GiB, as every address is.
            guest.setPtr(address, value >>> 0);
        }
    };
    /**
     * A BOOL: fPending.
     *
     * @param {number} address @param {number} value
     */
    const writeBool = (address, value)=>{
        if (address !== 0)
        {
            guest.set32(address, value);
        }
    };

    /**
     * Threads blocked until an initialisation someone else began is over:
     * BeginInitialize's callers with where to say whether it is theirs now,
     * and ExecuteOnce's with where its context goes.
     *
     * @type {Map<number, { thread: any, execute: boolean, pending: number,
     *     context: number }[]>}
     */
    const onceWaiters = new Map();

    /** @param {number} code */
    const refuse = code=>{
        host.setLastError?.(code);
        return 0;
    };

    /**
     * An initialisation is over: done, and everyone waiting is told the
     * context; or failed, and the first waiting becomes the one to do it.
     *
     * @param {number} once @param {boolean} succeeded @param {number} context
     */
    const settle = (once, succeeded, context)=>{
        const waiters = onceWaiters.get(once) ?? [];
        if (succeeded)
        {
            publishOnce(once, (context & ~3) | ONCE_DONE);
            onceWaiters.delete(once);
            for (const waiter of waiters)
            {
                publishOnce(waiter.context, context & ~3);
                if (!waiter.execute)
                {
                    writeBool(waiter.pending, 0);
                }
                kernel.wake(waiter.thread, waiter.execute ? 0 : 1);
            }
            return;
        }
        const next = waiters.shift();
        publishOnce(once, next ? ONCE_RUNNING : ONCE_FRESH);
        if (next)
        {
            if (!next.execute)
            {
                writeBool(next.pending, 1);
            }
            kernel.wake(next.thread, 1);
        }
    };

    /**
     * The caller waits for the thread initialising to finish.
     *
     * @param {number} once @param {{ execute: boolean, pending: number, context: number }} how
     */
    const awaitOnce = (once, how)=>{
        const thread = host.currentThread();
        const waiters = onceWaiters.get(once) ?? [];
        waiters.push({ thread, ...how });
        onceWaiters.set(once, waiters);
        kernel.block(thread, `one-time initialisation 0x${once.toString(16)}`);
        return host.park(thread);
    };

    /** The traps ExecuteOnce's guest code calls, by the names its x86-64 gives them. */
    const onceTraps = {
        begin: {
            argBytes: 8,
            /** @param {number[]} args */
            handler: ([pointer, context])=>{
                const once = wholeAddress(pointer);
                const word = guest.u32(once);
                switch (word & 3)
                {
                    case ONCE_DONE:
                        publishOnce(wholeAddress(context), word & ~3);
                        return 0;
                    case ONCE_FRESH:
                        publishOnce(once, ONCE_RUNNING);
                        return 1;
                    case ONCE_RUNNING:
                        return awaitOnce(once,
                            { execute: true, pending: 0, context: context >>> 0 });
                    default:
                        // Begun without waiting by someone who will finish it
                        // the same way; a caller that waits has no part in it.
                        host.setLastError?.(ERROR_INVALID_PARAMETER);
                        return 2;
                }
            },
        },
        end: {
            argBytes: 12,
            /** @param {number[]} args */
            handler: ([pointer, succeeded, context])=>{
                const value = (context >>> 0) === 0 ? 0 : guest.u32(wholeAddress(context));
                settle(pointer >>> 0, succeeded !== 0, value);
                return succeeded !== 0 ? 1 : 0;
            },
        },
    };

    /** @type {number | null} */
    let executeOnce = null;
    /** @param {any} builder */
    const executeOnceAt = builder=>{
        if (executeOnce !== null)
        {
            return executeOnce;
        }
        const begin = builder.register('<init-once-begin>', onceTraps.begin);
        const end = builder.register('<init-once-end>', onceTraps.end);
        const code = (/** @type {number} */ at)=>executeOnceCode(at, { begin, end });
        executeOnce = (host.allocateCode ?? host.allocate)(code(0).length);
        guest.setBytes(executeOnce, code(executeOnce));
        return executeOnce;
    };

    return {
        InitializeSRWLock: {
            sig: 'VOID InitializeSRWLock(PSRWLOCK)',
            /** @param {number[]} args */
            handler: ([lock])=>{
                locks.delete(wholeAddress(lock));
                clear(wholeAddress(lock));
                return 0;
            },
        },
        AcquireSRWLockExclusive: {
            sig: 'VOID AcquireSRWLockExclusive(PSRWLOCK)',
            /** @param {any} builder */
            guest: builder=>srwPlaced(builder).acquireExclusive,
            /** @param {number[]} args */
            handler: ([lock])=>acquire(wholeAddress(lock), true),
        },
        AcquireSRWLockShared: {
            sig: 'VOID AcquireSRWLockShared(PSRWLOCK)',
            /** @param {any} builder */
            guest: builder=>srwPlaced(builder).acquireShared,
            /** @param {number[]} args */
            handler: ([lock])=>acquire(wholeAddress(lock), false),
        },
        TryAcquireSRWLockExclusive: {
            sig: 'BOOLEAN TryAcquireSRWLockExclusive(PSRWLOCK)',
            /** @param {any} builder */
            guest: builder=>srwPlaced(builder).tryExclusive,
            /** @param {number[]} args */
            handler: ([lock])=>(take(wholeAddress(lock), true) ? 1 : 0),
        },
        TryAcquireSRWLockShared: {
            sig: 'BOOLEAN TryAcquireSRWLockShared(PSRWLOCK)',
            /** @param {any} builder */
            guest: builder=>srwPlaced(builder).tryShared,
            /** @param {number[]} args */
            handler: ([lock])=>(take(wholeAddress(lock), false) ? 1 : 0),
        },
        ReleaseSRWLockExclusive: {
            sig: 'VOID ReleaseSRWLockExclusive(PSRWLOCK)',
            /** @param {any} builder */
            guest: builder=>srwPlaced(builder).releaseExclusive,
            /** @param {number[]} args */
            handler: ([lock])=>{
                release(wholeAddress(lock), true);
                return 0;
            },
        },
        ReleaseSRWLockShared: {
            sig: 'VOID ReleaseSRWLockShared(PSRWLOCK)',
            /** @param {any} builder */
            guest: builder=>srwPlaced(builder).releaseShared,
            /** @param {number[]} args */
            handler: ([lock])=>{
                release(wholeAddress(lock), false);
                return 0;
            },
        },

        InitializeConditionVariable: {
            sig: 'VOID InitializeConditionVariable(PCONDITION_VARIABLE)',
            /** @param {number[]} args */
            handler: ([variable])=>{
                conditions.delete(wholeAddress(variable));
                clear(wholeAddress(variable));
                return 0;
            },
        },
        WakeConditionVariable: {
            sig: 'VOID WakeConditionVariable(PCONDITION_VARIABLE)',
            /** @param {number[]} args */
            handler: ([variable])=>{
                wakeSleepers(wholeAddress(variable), 1);
                return 0;
            },
        },
        WakeAllConditionVariable: {
            sig: 'VOID WakeAllConditionVariable(PCONDITION_VARIABLE)',
            /** @param {number[]} args */
            handler: ([variable])=>{
                wakeSleepers(wholeAddress(variable), Infinity);
                return 0;
            },
        },
        SleepConditionVariableSRW: {
            sig: 'BOOL SleepConditionVariableSRW(PCONDITION_VARIABLE, PSRWLOCK, '
                + 'DWORD dwMilliseconds, ULONG Flags)',
            /** @param {any} builder */
            guest: builder=>placed(builder).srw,
            long: bindLong(sleepSrwLongCode(), { ...sleepTraps, sleep: sleepTraps.sleepSrw }),
        },
        SleepConditionVariableCS: {
            sig: 'BOOL SleepConditionVariableCS(PCONDITION_VARIABLE, PCRITICAL_SECTION, '
                + 'DWORD dwMilliseconds)',
            /** @param {any} builder */
            guest: builder=>placed(builder).cs,
            ...enterSection ? {
                long: bindLong(sleepCsLongCode(), { ...sleepTraps, sleep: sleepTraps.sleepCs,
                    enter: { argBytes: 4, handler: enterSection } }),
            } : {},
        },

        InitOnceInitialize: {
            sig: 'VOID InitOnceInitialize(PINIT_ONCE)',
            /** @param {number[]} args */
            handler: ([pointer])=>{
                onceWaiters.delete(wholeAddress(pointer));
                clear(wholeAddress(pointer));
                return 0;
            },
        },

        /**
         * Whether the caller is the one to initialise (pending) or it is done
         * and here is the context. A synchronous begin while another thread is
         * initialising waits for it; an asynchronous one runs beside the
         * others, and the two kinds do not mix.
         */
        InitOnceBeginInitialize: {
            sig: 'BOOL InitOnceBeginInitialize(LPINIT_ONCE, DWORD dwFlags, PBOOL fPending, '
                + 'LPVOID *lpContext)',
            /** @param {number[]} args */
            handler: ([pointer, flags, pending, context])=>{
                const once = wholeAddress(pointer);
                const asked = flags >>> 0;
                if ((asked & ~(INIT_ONCE_CHECK_ONLY | INIT_ONCE_ASYNC)) !== 0
                    || asked === (INIT_ONCE_CHECK_ONLY | INIT_ONCE_ASYNC))
                {
                    return refuse(ERROR_INVALID_PARAMETER);
                }
                const async = (asked & INIT_ONCE_ASYNC) !== 0;
                const word = guest.u32(once);
                const state = word & 3;
                if (state === ONCE_DONE)
                {
                    writeBool(wholeAddress(pending), 0);
                    publishOnce(wholeAddress(context), word & ~3);
                    return 1;
                }
                if ((asked & INIT_ONCE_CHECK_ONLY) !== 0)
                {
                    return refuse(ERROR_GEN_FAILURE);
                }
                if (state === ONCE_FRESH)
                {
                    publishOnce(once, async ? ONCE_RUNNING_ASYNC : ONCE_RUNNING);
                    writeBool(wholeAddress(pending), 1);
                    return 1;
                }
                if (async !== (state === ONCE_RUNNING_ASYNC))
                {
                    return refuse(ERROR_INVALID_PARAMETER);
                }
                if (async)
                {
                    writeBool(wholeAddress(pending), 1);
                    return 1;
                }
                return awaitOnce(once,
                    { execute: false, pending: wholeAddress(pending),
                        context: wholeAddress(context) });
            },
        },

        /**
         * The context keeps its two low bits clear -- they are the state --
         * and a failure has none to keep.
         */
        InitOnceComplete: {
            sig: 'BOOL InitOnceComplete(LPINIT_ONCE, DWORD dwFlags, LPVOID lpContext)',
            /** @param {number[]} args */
            handler: ([pointer, flags, context])=>{
                const once = wholeAddress(pointer);
                const asked = flags >>> 0;
                const failed = (asked & INIT_ONCE_INIT_FAILED) !== 0;
                const async = (asked & INIT_ONCE_ASYNC) !== 0;
                if ((asked & ~(INIT_ONCE_ASYNC | INIT_ONCE_INIT_FAILED)) !== 0
                    || (failed && async) || (wholeAddress(context) & 3) !== 0
                    || (failed && context !== 0))
                {
                    return refuse(ERROR_INVALID_PARAMETER);
                }
                const state = guest.u32(once) & 3;
                if (state === ONCE_FRESH || state === ONCE_DONE)
                {
                    return refuse(ERROR_GEN_FAILURE);
                }
                if (async !== (state === ONCE_RUNNING_ASYNC))
                {
                    return refuse(ERROR_INVALID_PARAMETER);
                }
                settle(once, !failed, wholeAddress(context));
                return 1;
            },
        },

        InitOnceExecuteOnce: {
            sig: 'BOOL InitOnceExecuteOnce(PINIT_ONCE, PINIT_ONCE_FN InitFn, PVOID Parameter, '
                + 'LPVOID *Context)',
            /** @param {any} builder */
            guest: builder=>executeOnceAt(builder),
            long: bindLong(executeOnceLongCode(), onceTraps),
        },
    };
}

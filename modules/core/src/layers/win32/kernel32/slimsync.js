/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { PASSED_OVER_MS } from './critical.js';
import { wholeAddress } from '../common/pointers.js';
import { imm32, layOut, linkedAt } from '../../../system/x86.js';
import { SRW, srwCode } from './lock-code.js';
import { dueAfter } from '../../../system/guest-time.js';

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
 * @typedef {import('../../../system/x86.js').Routine} LongRoutine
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
 * SleepConditionVariableSRW in a 64-bit process, as `sleepSrwCode` is at 32
 * bits: the variable, lock, time and flags in RCX, RDX, R8 and R9. The lock is
 * taken back as `srwCode` takes it.
 *
 *     (entry)
 *     call <cv-sleep-srw>                 ; the four as they came
 *     mov [rsp+32], eax
 *     test eax, eax; jnz back; call <cv-timed-out>
 *   back:
 *     xor edx, edx
 *   lost:
 *     mov rcx, [rsp+56]                   ; lock
 *     test byte [rsp+72], LOCKMODE_SHARED ; flags
 *     jz exclusive
 *     call <srw-wait-shared>; jmp tried
 *   exclusive:
 *     call <srw-wait-exclusive>
 *   tried:
 *     mov edx, 1
 *     test eax, eax; jz lost
 *     mov eax, [rsp+32]; add rsp, 40; ret
 *
 * @returns {LongRoutine}
 */
export const sleepSrwLongCode = ()=>layOut([
    LONG_ENTRY,
    { call: 'sleep' },
    [0x89, 0x44, 0x24, KEPT], //                 mov [rsp+32], eax
    [0x85, 0xc0, 0x75, 0x05], //                 test eax, eax; jnz back (+5)
    { call: 'timedOut' },
    // back:
    [0x31, 0xd2], //                             xor edx, edx
    // lost:
    [0x48, 0x8b, 0x4c, 0x24, HOME[1]], //        mov rcx, [rsp+56]
    [0xf6, 0x44, 0x24, HOME[3], CONDITION_VARIABLE_LOCKMODE_SHARED], // test byte [rsp+72], 1
    [0x74, 0x07], //                             jz exclusive (+7)
    { call: 'shared' },
    [0xeb, 0x05], //                             jmp tried (+5)
    // exclusive:
    { call: 'exclusive' },
    // tried:
    [0xba, ...imm32(1)], //                      mov edx, 1
    [0x85, 0xc0, 0x74, 0xdf], //                 test eax, eax; jz lost (-33)
    [0x8b, 0x44, 0x24, KEPT], //                 mov eax, [rsp+32]
    [0x48, 0x83, 0xc4, 0x28, 0xc3], //           add rsp, 40; ret
]);

/**
 * SleepConditionVariableCS in a 64-bit process: the same shape, taking the
 * section back through EnterCriticalSection's trap, again until it has it.
 *
 * @returns {LongRoutine}
 */
export const sleepCsLongCode = ()=>layOut([
    LONG_ENTRY,
    { call: 'sleep' },
    [0x89, 0x44, 0x24, KEPT], //                 mov [rsp+32], eax
    [0x85, 0xc0, 0x75, 0x05], //                 test eax, eax; jnz back (+5)
    { call: 'timedOut' },
    // back:
    [0x31, 0xd2], //                             xor edx, edx
    // lost:
    [0x48, 0x8b, 0x4c, 0x24, HOME[1]], //        mov rcx, [rsp+56]   critical section
    { call: 'enter' },
    [0xba, ...imm32(1)], //                      mov edx, 1
    [0x85, 0xc0, 0x74, 0xed], //                 test eax, eax; jz lost (-19)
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
export const executeOnceLongCode = ()=>layOut([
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
 * @property {{ leave: (address: number) => number }} critical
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
    /** An SRW lock, condition variable, INIT_ONCE or context: a pointer's width. */
    const WORD = host.pointerSize ?? 4;

    /** @typedef {{ thread: any, exclusive: boolean, since: number }} Waiter */
    /**
     * The threads waiting for each SRW lock, in arrival order. The word itself
     * is the lock (`SRW`): the guest's own instructions take and let go of one
     * nobody waits for, and only what they cannot do comes here.
     *
     * @type {Map<number, Waiter[]>}
     */
    const locks = new Map();
    /** A thread as it was woken to try for a lock, for when it loses. @type {WeakMap<any, Waiter>} */
    const woken = new WeakMap();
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
     * for whoever comes; shared for a reader with nobody waiting, or a stream
     * of readers would keep a waiting writer out for ever.
     *
     * @param {number} word @param {boolean} exclusive
     * @returns {number | null}
     */
    const takenAs = (word, exclusive)=>{
        if ((word & SRW.HELD) === 0)
        {
            return (word | SRW.HELD) + (exclusive ? 0 : SRW.SHARED);
        }
        return !exclusive && (word & SRW.WAITING) === 0 && word >= SRW.SHARED
            ? word + SRW.SHARED : null;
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

    /**
     * Takes the lock, answering 1, or waits for it, answered 0 once woken to
     * call again with `again` set: such a one waits on as the first, since
     * when it first waited.
     *
     * @param {number} address @param {boolean} exclusive @param {boolean} [again]
     */
    const acquire = (address, exclusive, again = false)=>{
        const thread = host.currentThread();
        for (;;)
        {
            const word = lockWord(address);
            const seen = again ? word & ~SRW.WAKING : word;
            const taken = takenAs(seen, exclusive);
            // Marked as waited for in one step with seeing it held: its
            // release then wakes, and finds the caller queued.
            if (swapWord(address, word, taken ?? seen | SRW.WAITING) !== word)
            {
                continue;
            }
            if (taken !== null)
            {
                return 1;
            }
            const waiters = locks.get(address) ?? [];
            locks.set(address, waiters);
            const before = again ? woken.get(thread) : undefined;
            if (before)
            {
                waiters.unshift(before);
            }
            else
            {
                waiters.push({ thread, exclusive, since: kernel.clock.virtualTime() });
            }
            kernel.block(thread, `${exclusive ? 'exclusive' : 'shared'} SRW lock`
                + ` 0x${address.toString(16)}`);
            return host.park(thread);
        }
    };

    /** A word free, waited for, with nobody woken on the way. @param {number} word */
    const owesWake = word=>(word & (SRW.HELD | SRW.WAITING | SRW.WAKING)) === SRW.WAITING;

    /**
     * A lock let go of with somebody waiting: whoever waits first - one writer,
     * or every reader queued before the next writer - is woken to try for it, or,
     * passed over for `PASSED_OVER_MS`, handed it. One taken again meanwhile is
     * left to the release that comes.
     *
     * @param {number} address
     */
    const wakeNext = address=>{
        const waiters = locks.get(address) ?? [];
        const writer = waiters.findIndex(waiter=>waiter.exclusive);
        const count = writer === 0 ? 1 : writer < 0 ? waiters.length : writer;
        const handed = count > 0
            && kernel.clock.virtualTime() - waiters[0].since >= PASSED_OVER_MS;
        const next = (count === 0 ? 0 : !handed ? SRW.WAKING
            : writer === 0 ? SRW.HELD : SRW.HELD | count * SRW.SHARED)
            | (waiters.length > count ? SRW.WAITING : 0);
        for (;;)
        {
            const word = lockWord(address);
            if (!owesWake(word))
            {
                return;
            }
            if (swapWord(address, word, next) === word)
            {
                break;
            }
        }
        for (const waiter of waiters.splice(0, count))
        {
            woken.set(waiter.thread, waiter);
            kernel.wake(waiter.thread, handed ? 1 : 0);
        }
        if (waiters.length === 0)
        {
            locks.delete(address);
        }
    };

    /** @param {number} address @param {boolean} exclusive */
    const release = (address, exclusive)=>{
        for (;;)
        {
            const word = lockWord(address);
            // A writer, or the last reader. A word the program set by hand, no
            // acquire ever seen, is released the same way (Wine's kernel32
            // sync test_srwlock_quirk).
            const next = exclusive || word < 2 * SRW.SHARED
                ? word & (SRW.WAITING | SRW.WAKING) : word - SRW.SHARED;
            if (swapWord(address, word, next) === word)
            {
                if (owesWake(next))
                {
                    wakeNext(address);
                }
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
                : { deadline: dueAfter(kernel.timeNow(), wait), result: 0 });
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
            sig: 'DWORD WaitShared(PSRWLOCK lock, BOOL again)',
            /** @param {number[]} args */
            handler: ([lock, again])=>acquire(wholeAddress(lock), false, again === 1),
        },
        exclusive: {
            sig: 'DWORD WaitExclusive(PSRWLOCK lock, BOOL again)',
            /** @param {number[]} args */
            handler: ([lock, again])=>acquire(wholeAddress(lock), true, again === 1),
        },
        sleepSrw: {
            sig: 'BOOL SleepSrw(PCONDITION_VARIABLE variable, PSRWLOCK lock, '
                + 'DWORD milliseconds, ULONG flags)',
            /** @param {number[]} args */
            handler: ([variable, lock, milliseconds, flags])=>sleep(wholeAddress(variable),
                milliseconds, ()=>release(wholeAddress(lock),
                    (flags & CONDITION_VARIABLE_LOCKMODE_SHARED) === 0)),
        },
        sleepCs: {
            sig: 'BOOL SleepCs(PCONDITION_VARIABLE variable, PCRITICAL_SECTION section, '
                + 'DWORD milliseconds)',
            /** @param {number[]} args */
            handler: ([variable, section, milliseconds])=>sleep(wholeAddress(variable),
                milliseconds, ()=>host.critical.leave(wholeAddress(section))),
        },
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

    /** What the SRW lock's guest code calls (`srwCode`), by name. */
    const srwTraps = {
        waitExclusive: sleepTraps.exclusive,
        waitShared: sleepTraps.shared,
        wake: {
            sig: 'VOID Wake(PSRWLOCK lock)',
            /** @param {number[]} args */
            handler: ([lock])=>{
                wakeNext(wholeAddress(lock));
                return 0;
            },
        },
        releaseExclusive: {
            sig: 'VOID ReleaseExclusive(PSRWLOCK lock)',
            /** @param {number[]} args */
            handler: ([lock])=>{
                release(wholeAddress(lock), true);
                return 0;
            },
        },
        releaseShared: {
            sig: 'VOID ReleaseShared(PSRWLOCK lock)',
            /** @param {number[]} args */
            handler: ([lock])=>{
                release(wholeAddress(lock), false);
                return 0;
            },
        },
    };
    const srwLong = srwCode(true);
    /** @typedef {keyof typeof srwLong} SrwRoutine */
    /** Where the 32-bit routines are. @type {Record<SrwRoutine, number> | null} */
    let srwEntries = null;
    /**
     * The SRW lock's guest code, placed on first use.
     *
     * @param {any} builder
     */
    const srwPlaced = builder=>{
        if (srwEntries === null)
        {
            const targets = Object.fromEntries(Object.entries(srwTraps).map(([name, trap])=>
                [name, builder.register(`<srw-${name}>`, trap)]));
            srwEntries = /** @type {any} */ (Object.fromEntries(Object.entries(srwCode(false))
                .map(([name, routine])=>{
                    const at = (host.allocateCode ?? host.allocate)(routine.code.length);
                    guest.setBytes(at, linkedAt(routine, at, targets));
                    return [name, at];
                })));
        }
        return /** @type {Record<SrwRoutine, number>} */ (srwEntries);
    };
    /**
     * An export of the SRW lock at both widths.
     *
     * @param {SrwRoutine} name
     */
    const srwExport = name=>({
        guest: (/** @type {any} */ builder)=>srwPlaced(builder)[name],
        long: bindLong(srwLong[name], srwTraps),
    });

    /** @type {{ srw: number, cs: number } | null} */
    let stubs = null;
    /** @param {any} builder */
    const placed = builder=>{
        if (stubs)
        {
            return stubs;
        }
        const timedOut = builder.register('<cv-timed-out>', sleepTraps.timedOut);
        const { acquireShared: shared, acquireExclusive: exclusive } = srwPlaced(builder);
        const sleepSrw = builder.register('<cv-sleep-srw>', sleepTraps.sleepSrw);
        const sleepCs = builder.register('<cv-sleep-cs>', sleepTraps.sleepCs);
        /** @param {(at: number) => Uint8Array} code */
        const place = code=>{
            const at = (host.allocateCode ?? host.allocate)(code(0).length);
            guest.setBytes(at, code(at));
            return at;
        };
        stubs = {
            srw: place(at=>sleepSrwCode(at,
                { sleep: sleepSrw, timedOut, shared, exclusive })),
            cs: place(at=>sleepCsCode(at,
                { sleep: sleepCs, timedOut, enter: enterCritical(builder) })),
        };
        return stubs;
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
            guest.setPtr(address, value);
        }
    };
    /**
     * The context in an INIT_ONCE's word: the pointer whole, its state bits clear.
     *
     * @param {number} word
     */
    const contextOf = word=>word - word % 4;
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
            publishOnce(once, contextOf(context) + ONCE_DONE);
            onceWaiters.delete(once);
            for (const waiter of waiters)
            {
                publishOnce(waiter.context, contextOf(context));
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
            sig: 'DWORD Begin(PINIT_ONCE once, LPVOID *context)',
            /** @param {number[]} args */
            handler: ([pointer, context])=>{
                const once = wholeAddress(pointer);
                const word = guest.ptr(once);
                switch (word & 3)
                {
                    case ONCE_DONE:
                        publishOnce(wholeAddress(context), contextOf(word));
                        return 0;
                    case ONCE_FRESH:
                        publishOnce(once, ONCE_RUNNING);
                        return 1;
                    case ONCE_RUNNING:
                        return awaitOnce(once,
                            { execute: true, pending: 0, context: wholeAddress(context) });
                    default:
                        // Begun without waiting by someone who will finish it
                        // the same way; a caller that waits has no part in it.
                        host.setLastError?.(ERROR_INVALID_PARAMETER);
                        return 2;
                }
            },
        },
        end: {
            sig: 'BOOL End(PINIT_ONCE once, BOOL succeeded, LPVOID *context)',
            /** @param {number[]} args */
            handler: ([pointer, succeeded, context])=>{
                const from = wholeAddress(context);
                settle(wholeAddress(pointer), succeeded !== 0, from === 0 ? 0 : guest.ptr(from));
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
            ...srwExport('acquireExclusive'),
            /** @param {number[]} args */
            handler: ([lock])=>acquire(wholeAddress(lock), true),
        },
        AcquireSRWLockShared: {
            sig: 'VOID AcquireSRWLockShared(PSRWLOCK)',
            ...srwExport('acquireShared'),
            /** @param {number[]} args */
            handler: ([lock])=>acquire(wholeAddress(lock), false),
        },
        TryAcquireSRWLockExclusive: {
            sig: 'BOOLEAN TryAcquireSRWLockExclusive(PSRWLOCK)',
            ...srwExport('tryExclusive'),
            /** @param {number[]} args */
            handler: ([lock])=>(take(wholeAddress(lock), true) ? 1 : 0),
        },
        TryAcquireSRWLockShared: {
            sig: 'BOOLEAN TryAcquireSRWLockShared(PSRWLOCK)',
            ...srwExport('tryShared'),
            /** @param {number[]} args */
            handler: ([lock])=>(take(wholeAddress(lock), false) ? 1 : 0),
        },
        ReleaseSRWLockExclusive: {
            sig: 'VOID ReleaseSRWLockExclusive(PSRWLOCK)',
            ...srwExport('releaseExclusive'),
            /** @param {number[]} args */
            handler: ([lock])=>{
                release(wholeAddress(lock), true);
                return 0;
            },
        },
        ReleaseSRWLockShared: {
            sig: 'VOID ReleaseSRWLockShared(PSRWLOCK)',
            ...srwExport('releaseShared'),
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
                    enter: { sig: 'DWORD Enter(PCRITICAL_SECTION section, BOOL again)',
                        handler: enterSection } }),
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
                const word = guest.ptr(once);
                const state = word & 3;
                if (state === ONCE_DONE)
                {
                    writeBool(wholeAddress(pending), 0);
                    publishOnce(wholeAddress(context), contextOf(word));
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

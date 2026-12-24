/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The guest code of critical sections and SRW locks, one source for the i386 and the
 * x86-64 (`long`): only a wait or a wake calls the host (`critical.js`, `slimsync.js`).
 * A wait answers 1 with the lock the caller's, or 0 to a waiter woken to try for it,
 * which asks again, saying so.
 */

import { struct } from '../../../system/layout.js';
import { imm32, layOut } from '../../../system/x86.js';

/** LockCount's two bits and what one waiter adds: free; no waiter woken and yet
 * to try, without which a release owes nobody a wake; and the count. */
export const LOCK = Object.freeze({ FREE: 1, QUIET: 2, WAITER: -4 });

/** winnt.h's RTL_CRITICAL_SECTION. */
export const CRITICAL_SECTION = struct([['DebugInfo', 'ptr'], ['LockCount', 'i32'],
    ['RecursionCount', 'i32'], ['OwningThread', 'handle'], ['LockSemaphore', 'handle'],
    ['SpinCount', 'ptr']]);

/**
 * Two counters the sections' code keeps in guest memory, because nothing on the
 * host side sees a call that never crosses. Read for diagnostics.
 */
export const COUNTERS = struct([['ENTERED', 'u32'], ['LEFT', 'u32']]).at(4);

/**
 * An SRW lock's word, Windows' own layout: held; someone waits; a waiter is woken
 * and yet to try for it, until when a release owes nobody a wake; and the readers
 * inside, counted from bit 4.
 */
export const SRW = Object.freeze({ HELD: 0x1, WAITING: 0x2, WAKING: 0x4, SHARED: 0x10 });

/** Where a thread's id lives in its environment block: FS:[0x24], GS:[0x48]. */
const TEB_THREAD_ID = 0x24;
const TEB64_THREAD_ID = 0x48;

const JB = 0x72;
const JAE = 0x73;
const JE = 0x74;
const JNE = 0x75;

/** @param {number} jcc @param {string} to */
const go = (jcc, to)=>({ jcc, to });
/** @param {string} label */
const at = label=>({ label });

/**
 * What the two widths write differently. The lock is in ECX, a 64-bit process's
 * argument register as it comes; the x86-64 keeps it in its caller's home space over a
 * call and makes no frame, so an exception a wait raises unwinds it as a leaf.
 *
 * @param {boolean} long
 */
const widthOf = long=>{
    /** The lock back in ECX after a call. */
    const lock = long ? [0x48, 0x8b, 0x4c, 0x24, 0x08] : [0x8b, 0x4c, 0x24, 0x04];
    return {
        lock,
        /** The lock into ECX as the routine starts. @type {number[]} */
        begin: long ? [] : lock,
        ret: long ? [0xc3] : [0xc2, 0x04, 0x00],
        /** The prefix of an instruction on a HANDLE. @type {number[]} */
        wide: long ? [0x48] : [],
        /** mov eax or edx, the thread's id. @param {0 | 2} reg */
        me: reg=>(long ? [0x65, 0x8b, reg << 3 | 4, 0x25, ...imm32(TEB64_THREAD_ID)]
            : [0x64, 0x8b, reg << 3 | 5, ...imm32(TEB_THREAD_ID)]),
        /** lock inc dword [address], which the engine placed under 2 GiB. @param {number} address */
        count: address=>{
            if (long && address >>> 0 >= 0x80000000)
            {
                throw new Error(`lock code: counters at 0x${(address >>> 0).toString(16)}, `
                    + 'past what a disp32 reaches at 64 bits');
            }
            return [0xf0, 0xff, ...long ? [0x04, 0x25] : [0x05], ...imm32(address)];
        },
        /** The host's wait, asked until the lock is the caller's. @param {string} trap */
        waits: trap=>[
            at('wait'),
            [0x31, 0xd2], //                                          xor edx, edx
            at('ask'),
            long ? [0x48, 0x89, 0x4c, 0x24, 0x08] : [0x52, 0x51], //  the lock and EDX
            { call: trap },
            lock,
            [0xba, ...imm32(1)], //                                   mov edx, 1
            [0x85, 0xc0], go(JE, 'ask'), //                           test eax, eax
            long ? [0xc3] : [0xc2, 0x04, 0x00],
        ],
    };
};

/**
 * EnterCriticalSection, LeaveCriticalSection and TryEnterCriticalSection, which
 * never waits: a try that would answers FALSE. A try that takes the section
 * counts as an entry, so that entries and leaves pair up. Each way of taking it
 * counts for itself: under the translator a jump backwards in a routine this small
 * cost the call more than all the rest of it.
 *
 * @param {boolean} long @param {number} counters  the counters block
 */
export function sectionCode(long, counters){
    const { begin, ret, wide, me, count, waits } = widthOf(long);
    const cs = CRITICAL_SECTION.at(long ? 8 : 4);
    const entered = count(counters + COUNTERS.ENTERED);
    const takes = [0xf0, 0x0f, 0xba, 0x71, cs.LockCount, 0]; //      lock btr [lock], 0
    const once = [0xc7, 0x41, cs.RecursionCount, ...imm32(1)]; //   mov [recursion], 1
    const again = [0xff, 0x41, cs.RecursionCount]; //               inc [recursion]
    return {
        enter: layOut([
            begin,
            entered,
            me(0),
            takes, go(JAE, 'taken'), //                              it was not free
            [...wide, 0x89, 0x41, cs.OwningThread], //              mov [owner], eax
            once,
            ret,
            at('taken'),
            [...wide, 0x39, 0x41, cs.OwningThread], go(JNE, 'wait'), // cmp [owner], eax
            again,
            ret,
            ...waits('wait'),
        ]),
        leave: layOut([
            begin,
            count(counters + COUNTERS.LEFT),
            [0xff, 0x49, cs.RecursionCount], go(JNE, 'done'), //    dec [recursion]
            [...wide, 0xc7, 0x41, cs.OwningThread, ...imm32(0)], // mov [owner], 0
            [0xb8, ...imm32(LOCK.FREE)], //                          mov eax, FREE
            [0xf0, 0x0f, 0xc1, 0x41, cs.LockCount], //              lock xadd [lock], eax
            [0x83, 0xf8, 0xfe], go(JNE, 'waited'), //                cmp eax, held and no more
            at('done'),
            ret,
            at('waited'),
            [0xa8, LOCK.QUIET], go(JE, 'done'), //                   test al, QUIET
            { jmp: 'wake' },
        ]),
        tryEnter: layOut([
            begin,
            me(2),
            takes, go(JAE, 'held'),
            [...wide, 0x89, 0x51, cs.OwningThread], //              mov [owner], edx
            once,
            entered,
            [0xb8, ...imm32(1)], //                                  mov eax, 1
            ret,
            at('held'),
            [...wide, 0x39, 0x51, cs.OwningThread], go(JNE, 'no'), // cmp [owner], edx
            again,
            entered,
            [0xb8, ...imm32(1)],
            ret,
            at('no'),
            [0x31, 0xc0], //                                         xor eax, eax
            ret,
        ]),
    };
}

/**
 * The SRW lock's six exports. A .NET runtime loading took and let go of one some
 * 1 300 times a second, each a crossing. Let go of as what the word does not say it
 * is held as, a lock is the host's to answer.
 *
 * @param {boolean} long
 */
export function srwCode(long){
    const { HELD, WAITING, WAKING, SHARED } = SRW;
    const { begin, ret, waits } = widthOf(long);
    const takes = [0xf0, 0x0f, 0xba, 0x29, 0]; //     lock bts [lock], 0
    const swap = [0xf0, 0x0f, 0xb1, 0x11]; //         lock cmpxchg [lock], edx
    const read = [0x8b, 0x01]; //                     mov eax, [lock]
    /** @param {number} bits */
    const test = bits=>[0xa8, bits]; //               test al, bits
    /** @param {number} value */
    const compare = value=>[0x83, 0xf8, value]; //    cmp eax, value
    /** @param {number} more */
    const add = more=>[0x8d, 0x50, more & 0xff]; //   lea edx, [eax+more]
    /** Joins the readers, or takes a free lock as the first: 'no' where neither. @param {string} no */
    const share = no=>[
        begin,
        read,
        at('seen'),
        add(HELD + SHARED), test(HELD), go(JE, 'swap'),
        compare(SHARED), go(JB, no), //               a writer's
        test(WAITING), go(JNE, no),
        add(SHARED),
        at('swap'),
        swap, go(JNE, 'seen'),
    ];
    /**
     * Lets go of the lock by the EDX `lower` works out, and wakes where a wake is owed.
     *
     * @param {string} trap @param {import('../../../system/x86.js').Part[]} lower
     */
    const release = (trap, lower)=>layOut([
        begin,
        read,
        at('seen'),
        ...lower,
        at('swap'),
        swap, go(JNE, 'seen'),
        compare(2 * SHARED), go(JAE, 'done'), //      others hold it still
        test(WAITING), go(JE, 'done'),
        test(WAKING), go(JE, 'wake'),
        at('done'),
        ret,
        at('wake'),
        { jmp: 'wake' },
        at('host'),
        { jmp: trap },
    ]);
    return {
        acquireExclusive: layOut([begin, takes, go(JB, 'wait'), ret, ...waits('waitExclusive')]),
        tryExclusive: layOut([begin, takes,
            [0x0f, 0x93, 0xc0, 0x0f, 0xb6, 0xc0], //  setnc al; movzx eax, al
            ret]),
        releaseExclusive: release('releaseExclusive', [
            compare(SHARED), go(JAE, 'host'),
            test(HELD), go(JE, 'host'),
            add(-HELD)]),
        acquireShared: layOut([...share('wait'), ret, ...waits('waitShared')]),
        tryShared: layOut([...share('no'),
            [0xb8, ...imm32(1)], ret, //              mov eax, 1
            at('no'),
            [0x31, 0xc0], ret]), //                   xor eax, eax
        releaseShared: release('releaseShared', [
            compare(SHARED), go(JB, 'host'),
            add(-SHARED),
            compare(2 * SHARED), go(JAE, 'swap'), //  not the last
            add(-SHARED - HELD)]),
    };
}

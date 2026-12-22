/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { createTestMachine } from '../../../../../cork/src/testing/machine.js';
import {
    CODE_64, ENTRY_64, KEPT_64, QUADS, STACK_64, argumentOf, callLong, longMachine,
} from '../../../../scripts/guest-code/long.mjs';
import {
    createSlimSync, executeOnceCode, executeOnceLongCode, sleepCsCode, sleepCsLongCode,
    sleepSrwCode, sleepSrwLongCode,
} from './slimsync.js';
import { SRW } from './lock-code.js';
import { argBytesOf } from '../../../system/signature.js';

/** What the bridge hands back for a call that cannot answer yet. */
const PARKED = Object.freeze({ parked: true });
const INFINITE = 0xffffffff;
const LOCK = 0x100;
const VARIABLE = 0x140;
const SECTION = 0x180;

/**
 * A kernel that records what blocks and what wakes, with a timeout the test
 * delivers itself, and a guest memory the words live in.
 *
 * @param {4 | 8} [pointerSize]
 */
function setup(pointerSize = 4){
    const bytes = new Uint8Array(0x1000);
    /** @type {any[]} */
    const blocked = [];
    /** @type {{ thread: any, result: number | undefined }[]} */
    const woken = [];
    const clock = { now: 1000 };
    /** @type {((thread: any) => void)[]} */
    const timeouts = [];
    /** @type {number[]} */
    const sectionsLeft = [];
    /** @type {number[]} */
    const errors = [];
    const threads = { a: { id: 1, name: 'a' }, b: { id: 2, name: 'b' }, c: { id: 3, name: 'c' } };
    /** @type {any} */
    let current = threads.a;
    const kernel = {
        /** @param {any} thread @param {string} reason @param {any} [timed] */
        block: (thread, reason, timed)=>{
            blocked.push({ thread, reason, timed });
        },
        /** @param {any} thread @param {number} [result] */
        wake: (thread, result)=>{
            woken.push({ thread, result });
        },
        /** @param {(thread: any) => void} handler */
        onTimeout: handler=>timeouts.push(handler),
        timeNow: ()=>clock.now,
        // As last credited: behind, and no deadline is counted from it.
        clock: { virtualTime: ()=>clock.now - 3 },
    };
    let free = 0x800;
    /** @type {{ label: string, trap: any }[]} */
    const registered = [];
    const builder = {
        /** @param {string} label @param {any} trap */
        register: (label, trap)=>{
            registered.push({ label, trap });
            return 0x105000 + registered.length * 0x10;
        },
    };
    const fns = createSlimSync({
        kernel,
        guest: guestOver(bytes, pointerSize),
        compareExchangeU32: (/** @type {number} */ address, /** @type {number} */ expected,
            /** @type {number} */ value)=>
        {
            const view = new DataView(bytes.buffer);
            const held = view.getUint32(address, true);
            if (held === expected)
            {
                view.setUint32(address, value, true);
            }
            return held;
        },
        currentThread: ()=>current,
        park: ()=>PARKED,
        allocate: size=>{
            const at = free;
            free += size;
            return at;
        },
        setLastError: code=>errors.push(code),
        critical: { leave: address=>sectionsLeft.push(address) },
    }, ()=>0x106000);
    return {
        bytes, fns, threads, blocked, woken, timeouts, sectionsLeft, errors, builder, registered,
        /** @param {any} thread */
        run: thread=>{
            current = thread;
        },
        clock,
        /** @param {number} address */
        word: address=>new DataView(bytes.buffer).getUint32(address, true),
        /** @param {string} label */
        trap: label=>registered.find(entry=>entry.label === label)?.trap,
    };
}

test('an SRW lock is taken, shared, and let go of to its waiters in arrival order', ()=>{
    const { fns, threads, blocked, woken, run, word, builder, trap } = setup();
    fns.AcquireSRWLockExclusive.guest(builder);
    const exclusive = trap('<srw-waitExclusive>');
    const shared = trap('<srw-waitShared>');

    assert.equal(fns.AcquireSRWLockExclusive.handler([LOCK]), 1, 'free, it is taken at once');
    assert.equal(word(LOCK), 1, 'and the word says it is held');
    run(threads.b);
    assert.equal(exclusive.handler([LOCK, 0]), PARKED);
    run(threads.c);
    assert.equal(shared.handler([LOCK, 0]), PARKED);
    assert.deepEqual(blocked.map(entry=>entry.thread), [threads.b, threads.c]);

    run(threads.a);
    fns.ReleaseSRWLockExclusive.handler([LOCK]);
    assert.deepEqual(woken, [{ thread: threads.b, result: 0 }], 'the writer that came first');
    assert.equal(word(LOCK), 0x6, 'free, one waiting and one on its way');
    run(threads.b);
    assert.equal(exclusive.handler([LOCK, 1]), 1);
    assert.equal(word(LOCK), 0x3);
    assert.equal(fns.TryAcquireSRWLockShared.handler([LOCK]), 0, 'held, nobody else gets in');
    fns.ReleaseSRWLockExclusive.handler([LOCK]);
    assert.deepEqual(woken.at(-1), { thread: threads.c, result: 0 });
    run(threads.c);
    assert.equal(shared.handler([LOCK, 1]), 1);
    assert.equal(word(LOCK), 0x11, 'one reader inside');

    run(threads.a);
    assert.equal(fns.TryAcquireSRWLockShared.handler([LOCK]), 1, 'readers share');
    assert.equal(word(LOCK), 0x21);
    assert.equal(fns.TryAcquireSRWLockExclusive.handler([LOCK]), 0);
    fns.ReleaseSRWLockShared.handler([LOCK]);
    run(threads.c);
    fns.ReleaseSRWLockShared.handler([LOCK]);
    assert.equal(word(LOCK), 0, 'free again');
    assert.equal(fns.TryAcquireSRWLockExclusive.handler([LOCK]), 1);
});

test('a lock let go of is the first asker\'s, until a waiter was passed over too long', ()=>{
    for (const [ask, letGo] of /** @type {const} */ ([
        ['AcquireSRWLockExclusive', 'ReleaseSRWLockExclusive'],
        ['AcquireSRWLockShared', 'ReleaseSRWLockShared']]))
    {
        const { fns, threads, woken, clock, run, word, builder, trap } = setup();
        fns.AcquireSRWLockExclusive.guest(builder);
        const wait = trap('<srw-waitExclusive>');
        fns.AcquireSRWLockExclusive.handler([LOCK]);
        for (const thread of [threads.b, threads.c])
        {
            run(thread);
            wait.handler([LOCK, 0]);
        }
        run(threads.a);
        fns.ReleaseSRWLockExclusive.handler([LOCK]);
        for (let round = 0; round < 10; round++)
        {
            assert.equal(fns[ask].handler([LOCK]), 1, 'no turn given away');
            fns[letGo].handler([LOCK]);
        }
        assert.equal(woken.length, 1, 'one on its way is enough');

        fns[ask].handler([LOCK]);
        run(threads.b);
        assert.equal(wait.handler([LOCK, 1]), PARKED, 'it lost');
        clock.now += 100;
        run(threads.a);
        fns[letGo].handler([LOCK]);
        assert.deepEqual(woken.at(-1), { thread: threads.b, result: 1 }, 'first, and handed it');
        assert.equal(word(LOCK), 0x3, 'its own, with c waiting');
        assert.equal(fns[ask].handler([LOCK]), PARKED);
    }
});

test('readers are woken together, and handed the lock together', ()=>{
    for (const late of [false, true])
    {
        const { fns, threads, woken, clock, run, word, builder, trap } = setup();
        fns.AcquireSRWLockExclusive.guest(builder);
        const wait = trap('<srw-waitShared>');
        fns.AcquireSRWLockExclusive.handler([LOCK]);
        for (const reader of [threads.b, threads.c])
        {
            run(reader);
            wait.handler([LOCK, 0]);
        }
        clock.now += late ? 100 : 0;
        run(threads.a);
        fns.ReleaseSRWLockExclusive.handler([LOCK]);
        assert.deepEqual(woken.map(({ thread })=>thread), [threads.b, threads.c]);
        assert.equal(word(LOCK), late ? 0x21 : 0x4);
        if (late)
        {
            continue;
        }
        // A writer gets in between the two: the second waits on, and is woken again.
        run(threads.b);
        assert.equal(wait.handler([LOCK, 1]), 1);
        fns.ReleaseSRWLockShared.handler([LOCK]);
        run(threads.a);
        assert.equal(fns.AcquireSRWLockExclusive.handler([LOCK]), 1);
        run(threads.c);
        assert.equal(wait.handler([LOCK, 1]), PARKED);
        run(threads.a);
        fns.ReleaseSRWLockExclusive.handler([LOCK]);
        assert.deepEqual(woken.at(-1), { thread: threads.c, result: 0 });
    }
});

test('releasing a lock the program set by hand clears the word', ()=>{
    // Wine's kernel32 sync test_srwlock_quirk: a word of 1 released
    // exclusively is 0, though no acquire was ever seen.
    const { fns, bytes, word } = setup();
    new DataView(bytes.buffer).setUint32(LOCK, 1, true);
    fns.ReleaseSRWLockExclusive.handler([LOCK]);
    assert.equal(word(LOCK), 0);
});

test('a reader does not overtake a writer already waiting', ()=>{
    const { fns, threads, woken, run, builder, trap } = setup();
    fns.AcquireSRWLockExclusive.guest(builder);
    fns.AcquireSRWLockShared.handler([LOCK]);
    run(threads.b);
    assert.equal(fns.AcquireSRWLockExclusive.handler([LOCK]), PARKED);
    run(threads.c);
    assert.equal(fns.AcquireSRWLockShared.handler([LOCK]), PARKED,
        'otherwise a stream of readers keeps the writer out for ever');

    run(threads.a);
    fns.ReleaseSRWLockShared.handler([LOCK]);
    assert.deepEqual(woken.map(entry=>entry.thread), [threads.b]);
    run(threads.b);
    assert.equal(trap('<srw-waitExclusive>').handler([LOCK, 1]), 1);
    fns.ReleaseSRWLockExclusive.handler([LOCK]);
    assert.deepEqual(woken.map(entry=>entry.thread), [threads.b, threads.c]);
});

test('sleeping on a condition variable queues, then lets go of the lock, in one call', ()=>{
    const { fns, threads, blocked, woken, run, word, builder, trap } = setup();
    fns.SleepConditionVariableSRW.guest(builder);
    const sleep = trap('<cv-sleep-srw>');

    fns.AcquireSRWLockExclusive.handler([LOCK]);
    run(threads.b);
    fns.AcquireSRWLockExclusive.handler([LOCK]);
    run(threads.a);
    assert.equal(sleep.handler([VARIABLE, LOCK, INFINITE, 0]), PARKED);
    assert.equal(blocked.at(-1).thread, threads.a);
    assert.equal(blocked.at(-1).timed, undefined, 'INFINITE has no deadline');
    assert.deepEqual(woken, [{ thread: threads.b, result: 0 }],
        'the lock was let go of to the thread waiting for it');
    assert.equal(word(LOCK), SRW.WAKING);

    run(threads.b);
    fns.WakeConditionVariable.handler([VARIABLE]);
    assert.deepEqual(woken.at(-1), { thread: threads.a, result: 1 }, 'TRUE, when woken');
    fns.WakeConditionVariable.handler([VARIABLE]);
    assert.equal(woken.length, 2, 'a wake with nobody asleep is spent on nobody');
});

test('a sleep that runs out of time leaves the queue, and every sleeper can be woken at once', ()=>{
    const { fns, threads, blocked, woken, timeouts, run, builder, trap } = setup();
    fns.SleepConditionVariableSRW.guest(builder);
    const sleep = trap('<cv-sleep-srw>');
    const CONDITION_VARIABLE_LOCKMODE_SHARED = 1;

    fns.AcquireSRWLockShared.handler([LOCK]);
    assert.equal(sleep.handler([VARIABLE, LOCK, 50, CONDITION_VARIABLE_LOCKMODE_SHARED]), PARKED);
    assert.deepEqual(blocked.at(-1).timed, { deadline: 1050, result: 0 },
        'FALSE when the time runs out');
    timeouts.forEach(handler=>handler(threads.a));
    fns.WakeConditionVariable.handler([VARIABLE]);
    assert.equal(woken.length, 0, 'it is no longer asleep');

    for (const thread of [threads.b, threads.c])
    {
        run(thread);
        sleep.handler([VARIABLE, LOCK, INFINITE, 0]);
    }
    fns.WakeAllConditionVariable.handler([VARIABLE]);
    assert.deepEqual(woken.map(entry=>entry.thread), [threads.b, threads.c]);
    assert.equal(sleep.handler([VARIABLE, LOCK, 0, 0]), 0, 'no time at all is FALSE at once');
});

test('sleeping on a condition variable with a critical section leaves the section', ()=>{
    const { fns, blocked, sectionsLeft, builder, trap } = setup();
    fns.SleepConditionVariableCS.guest(builder);
    assert.equal(trap('<cv-sleep-cs>').handler([VARIABLE, SECTION, INFINITE]), PARKED);
    assert.deepEqual(sectionsLeft, [SECTION]);
    assert.equal(blocked.length, 1);
});

test('the guest code around a sleep takes the lock back, and says when the time ran out', ()=>{
    /** @param {Uint8Array} code @param {number} at @param {number} offset */
    const target = (code, at, offset)=>{
        assert.equal(code[offset], 0xe8, `a call at +${offset}`);
        return at + offset + 5
            + new DataView(code.buffer, code.byteOffset).getInt32(offset + 1, true);
    };
    const at = 0x2000;
    const srw = sleepSrwCode(at, { sleep: 0x9000, timedOut: 0x9010, shared: 0x9020,
        exclusive: 0x9030 });
    assert.equal(target(srw, at, 16), 0x9000);
    assert.equal(target(srw, at, 26), 0x9010);
    assert.equal(target(srw, at, 42), 0x9020);
    assert.equal(target(srw, at, 49), 0x9030);
    assert.deepEqual([...srw.subarray(-4)], [0x58, 0xc2, 0x10, 0x00], 'pop eax; ret 16');

    const cs = sleepCsCode(at, { sleep: 0x9000, timedOut: 0x9010, enter: 0x9040 });
    assert.equal(target(cs, at, 12), 0x9000);
    assert.equal(target(cs, at, 22), 0x9010);
    assert.equal(target(cs, at, 31), 0x9040);
    assert.deepEqual([...cs.subarray(-4)], [0x58, 0xc2, 0x0c, 0x00], 'pop eax; ret 12');
});

const ONCE = 0x200;
const PENDING = 0x210;
const CONTEXT = 0x220;
const INIT_ONCE_CHECK_ONLY = 1;
const INIT_ONCE_ASYNC = 2;
const INIT_ONCE_INIT_FAILED = 4;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_GEN_FAILURE = 31;

test('a one-time initialisation begins once and completes once, as Wine\'s sync test has it', ()=>{
    const { bytes, fns, errors, word } = setup();
    const view = new DataView(bytes.buffer);
    /** @param {number} flags */
    const begin = flags=>fns.InitOnceBeginInitialize.handler([ONCE, flags, PENDING, CONTEXT]);
    /** @param {number} flags @param {number} context */
    const complete = (flags, context)=>fns.InitOnceComplete.handler([ONCE, flags, context]);
    /** @param {number} result @param {number} code */
    const refused = (result, code)=>{
        assert.equal(result, 0);
        assert.equal(errors.at(-1), code);
    };

    view.setUint32(ONCE, 0xdeadbeef, true);
    fns.InitOnceInitialize.handler([ONCE]);
    assert.equal(word(ONCE), 0);
    assert.equal(begin(0), 1);
    assert.equal(word(PENDING), 1, 'this caller is the one to do it');
    assert.equal(word(ONCE), 1);
    refused(begin(INIT_ONCE_CHECK_ONLY), ERROR_GEN_FAILURE);
    refused(complete(INIT_ONCE_INIT_FAILED, 0xdeadbee0), ERROR_INVALID_PARAMETER);
    assert.equal(complete(0, 0xdeadbee0), 1);
    assert.equal(word(ONCE), 0xdeadbee2, 'done, with its context above the state');
    assert.equal(begin(INIT_ONCE_CHECK_ONLY), 1);
    assert.equal(word(PENDING), 0);
    assert.equal(word(CONTEXT), 0xdeadbee0);

    fns.InitOnceInitialize.handler([ONCE]);
    refused(complete(INIT_ONCE_INIT_FAILED, 0), ERROR_GEN_FAILURE);
    refused(complete(INIT_ONCE_INIT_FAILED | INIT_ONCE_ASYNC, 0), ERROR_INVALID_PARAMETER);
    assert.equal(begin(0), 1);
    refused(begin(INIT_ONCE_ASYNC), ERROR_INVALID_PARAMETER);
    refused(complete(0, 0xdeadbeef), ERROR_INVALID_PARAMETER);
    assert.equal(complete(INIT_ONCE_INIT_FAILED, 0), 1);
    assert.equal(word(ONCE), 0, 'failed, it may be begun again');

    assert.equal(begin(INIT_ONCE_ASYNC), 1);
    assert.equal(word(ONCE), 3);
    refused(begin(0), ERROR_INVALID_PARAMETER);
    assert.equal(begin(INIT_ONCE_ASYNC), 1, 'others begin beside it without waiting');
    refused(complete(INIT_ONCE_INIT_FAILED, 0), ERROR_INVALID_PARAMETER);
    refused(complete(INIT_ONCE_ASYNC, 0xdeadbeef), ERROR_INVALID_PARAMETER);
    assert.equal(complete(INIT_ONCE_ASYNC, 0xdeadbee0), 1);
    assert.equal(word(ONCE), 0xdeadbee2);
    refused(complete(INIT_ONCE_INIT_FAILED | INIT_ONCE_ASYNC, 0), ERROR_INVALID_PARAMETER);
    refused(begin(INIT_ONCE_CHECK_ONLY | INIT_ONCE_ASYNC), ERROR_INVALID_PARAMETER);
});

test('a caller that finds initialisation under way waits for it, and is told how it went', ()=>{
    const { fns, threads, blocked, woken, run, word } = setup();
    /** @param {number} pending @param {number} context */
    const begin = (pending, context)=>
        fns.InitOnceBeginInitialize.handler([ONCE, 0, pending, context]);

    assert.equal(begin(PENDING, CONTEXT), 1);
    run(threads.b);
    assert.equal(begin(PENDING + 4, CONTEXT + 4), PARKED);
    run(threads.c);
    assert.equal(begin(PENDING + 8, CONTEXT + 8), PARKED);
    assert.deepEqual(blocked.map(entry=>entry.thread), [threads.b, threads.c]);

    run(threads.a);
    fns.InitOnceComplete.handler([ONCE, INIT_ONCE_INIT_FAILED, 0]);
    assert.deepEqual(woken, [{ thread: threads.b, result: 1 }],
        'a failure passes it to the next, who is now the one to do it');
    assert.equal(word(PENDING + 4), 1);
    assert.equal(word(ONCE), 1);

    run(threads.b);
    fns.InitOnceComplete.handler([ONCE, 0, 0x5550]);
    assert.deepEqual(woken.at(-1), { thread: threads.c, result: 1 });
    assert.equal(word(PENDING + 8), 0, 'done: not pending');
    assert.equal(word(CONTEXT + 8), 0x5550, 'and here is the context');
});

test('a 64-bit program has its context back whole, past 4 GiB as below it', ()=>{
    const { fns, threads, run, builder, trap, bytes } = setup(8);
    const view = new DataView(bytes.buffer);
    /** @param {number} address */
    const quad = address=>Number(view.getBigUint64(address, true));
    const HIGH = 0x7ff6_dead_bee0;

    assert.equal(fns.InitOnceBeginInitialize.handler([ONCE, 0, PENDING, CONTEXT]), 1);
    assert.equal(fns.InitOnceComplete.handler([ONCE, 0, HIGH]), 1);
    assert.equal(quad(ONCE), HIGH + 2, 'done, with its context above the state');
    assert.equal(fns.InitOnceBeginInitialize.handler([ONCE, 0, PENDING, CONTEXT]), 1);
    assert.equal(quad(CONTEXT), HIGH);

    fns.InitOnceInitialize.handler([ONCE]);
    fns.InitOnceExecuteOnce.guest(builder);
    const begin = trap('<init-once-begin>');
    assert.equal(begin.handler([ONCE, CONTEXT]), 1);
    run(threads.b);
    assert.equal(begin.handler([ONCE, CONTEXT + 8]), PARKED);
    run(threads.a);
    view.setBigUint64(CONTEXT, BigInt(HIGH), true);
    assert.equal(trap('<init-once-end>').handler([ONCE, 1, CONTEXT]), 1);
    assert.equal(quad(CONTEXT + 8), HIGH, 'the one that waited');
    assert.equal(begin.handler([ONCE, CONTEXT + 16]), 0);
    assert.equal(quad(CONTEXT + 16), HIGH, 'and the one that came after');
});

test('ExecuteOnce runs the function in the first caller only, and hands out its context', ()=>{
    const { fns, threads, woken, run, word, builder, trap, bytes } = setup();
    fns.InitOnceExecuteOnce.guest(builder);
    const begin = trap('<init-once-begin>');
    const end = trap('<init-once-end>');
    const view = new DataView(bytes.buffer);

    assert.equal(begin.handler([ONCE, CONTEXT]), 1, 'run the function');
    run(threads.b);
    assert.equal(begin.handler([ONCE, CONTEXT + 4]), PARKED, 'wait for the one running it');
    run(threads.a);
    view.setUint32(CONTEXT, 0xfffffff0, true);
    assert.equal(end.handler([ONCE, 1, CONTEXT]), 1, 'TRUE, as the function answered');
    assert.equal(word(ONCE), 0xfffffff2);
    assert.deepEqual(woken, [{ thread: threads.b, result: 0 }], 'done: nothing left to run');
    assert.equal(word(CONTEXT + 4), 0xfffffff0);
    assert.equal(begin.handler([ONCE, CONTEXT + 8]), 0);
    assert.equal(word(CONTEXT + 8), 0xfffffff0);

    fns.InitOnceInitialize.handler([ONCE]);
    assert.equal(begin.handler([ONCE, CONTEXT]), 1);
    assert.equal(end.handler([ONCE, 0, CONTEXT]), 0, 'FALSE, as the function answered');
    assert.equal(word(ONCE), 0, 'and it may be run again');
    fns.InitOnceBeginInitialize.handler([ONCE, INIT_ONCE_ASYNC, PENDING, CONTEXT]);
    assert.equal(begin.handler([ONCE, CONTEXT]), 2, 'an asynchronous one is not waited on');
});

test('argument sizes match what the guest compiled against', ()=>{
    const { fns } = setup();
    assert.deepEqual(Object.fromEntries(
        Object.entries(fns).map(([name, fn])=>[name, argBytesOf(fn)])), {
        InitializeSRWLock: 4, AcquireSRWLockExclusive: 4, AcquireSRWLockShared: 4,
        TryAcquireSRWLockExclusive: 4, TryAcquireSRWLockShared: 4, ReleaseSRWLockExclusive: 4,
        ReleaseSRWLockShared: 4, InitializeConditionVariable: 4, WakeConditionVariable: 4,
        WakeAllConditionVariable: 4, SleepConditionVariableSRW: 16, SleepConditionVariableCS: 12,
        InitOnceInitialize: 4, InitOnceBeginInitialize: 16, InitOnceComplete: 12,
        InitOnceExecuteOnce: 16,
    });
});

/*
 * The guest code's two widths, run: each routine on cork's test machine as
 * i386 and on its long-mode machine as x86-64, its traps and the program's
 * InitFn halts answered here from one seeded scenario. The two must make the
 * same calls with the same arguments and answer the same; the x86-64 must
 * also call with RSP a multiple of 16, keep what a callee keeps, and return
 * past its return address. A trap or InitFn spends every register a callee
 * may, so a routine that leaned on one would show.
 */
const I386 = { code: 0x1000, back: 0x0f00, stack: 0x7fff0, traps: 0x0e00 };
const X64 = { traps: 0x200000, back: 0x0f00 };
/** The program's InitFn, a halt like the traps. */
const INIT_FN = 'InitFn';

/**
 * @typedef {{ name: string, args: number[] }} Call
 * @typedef {(call: Call) => number} Answer  EAX for a trap or InitFn.
 */

/**
 * @param {Uint8Array} code  At I386.code, its calls reaching the traps.
 * @param {string[]} names  Each trap's name, by its place.
 * @param {Record<string, number>} argBytes  Each trap's, and InitFn's.
 * @param {number[]} args @param {Answer} answer
 */
function runI386(code, names, argBytes, args, answer){
    const m = createTestMachine();
    m.write(I386.code, code);
    names.forEach((_, i)=>m.write(I386.traps + i * 8, [0xf4]));
    m.write(I386.back, [0xf4]);
    m.writeU32(I386.stack, I386.back);
    args.forEach((word, i)=>m.writeU32(I386.stack + 4 + i * 4, word));
    m.setReg('esp', I386.stack);
    const kept = { ebx: 0x11111111, esi: 0x22222222, edi: 0x33333333, ebp: 0x44444444 };
    Object.entries(kept).forEach(([reg, value])=>m.setReg(reg, value));
    /** @type {Call[]} */
    const calls = [];
    let at = I386.code;
    for (let step = 0; step < 16; step++)
    {
        assert.equal(m.runProgram(at).kind, 3, 'a halt');
        const stopped = m.eip() - 1;
        if (stopped === I386.back)
        {
            assert.equal(m.reg('esp'), I386.stack + 4 + args.length * 4, 'stdcall: its arguments');
            assert.deepEqual(Object.keys(kept).map(reg=>m.reg(reg)), Object.values(kept));
            return { calls, result: m.reg('eax') };
        }
        const name = names[(stopped - I386.traps) / 8];
        const esp = m.reg('esp');
        const call = { name, args: Array.from({ length: argBytes[name] / 4 },
            (_, i)=>m.readU32(esp + 4 + i * 4)) };
        calls.push(call);
        m.setReg('eax', answer(call));
        m.setReg('ecx', 0xdeadbeef);
        m.setReg('edx', 0xdeadbeef);
        at = m.readU32(esp);
        m.setReg('esp', esp + 4 + argBytes[name]);
    }
    return assert.fail('the routine did not return');
}

/**
 * @param {import('./slimsync.js').LongRoutine} routine
 * @param {Record<string, number>} argBytes  Each trap's, and InitFn's.
 * @param {number[]} args  The first four; InitFn's place, when it has one, is the second.
 * @param {Answer} answer
 */
function runX64(routine, argBytes, args, answer){
    const m = longMachine();
    const names = [...new Set([...routine.jumps.map(jump=>jump.trap), INIT_FN])];
    const code = routine.code.slice();
    for (const { at, trap } of routine.jumps)
    {
        new DataView(code.buffer).setInt32(at,
            X64.traps + names.indexOf(trap) * 8 - (CODE_64 + at + 4), true);
    }
    m.write(CODE_64, code);
    names.forEach((_, i)=>m.write(X64.traps + i * 8, [0xf4]));
    m.write(X64.back, [0xf4]);
    const once = routine.jumps.some(jump=>jump.trap === 'begin');
    const given = args.map((word, i)=>(once && i === 1
        ? BigInt(X64.traps + names.indexOf(INIT_FN) * 8) : argumentOf(word, i)));
    /** @type {Call[]} */
    const calls = [];
    /** @type {{ halted: boolean }} */
    let ran = callLong(m, CODE_64, { args: given, returnTo: X64.back });
    for (let step = 0; step < 16; step++)
    {
        assert.ok(ran.halted, 'a halt');
        const stopped = m.rip() - 1;
        if (stopped === X64.back)
        {
            assert.equal(Number(m.reg('rsp')), STACK_64 + 8, 'past its return address');
            for (const reg of KEPT_64)
            {
                assert.equal(m.reg(reg), ENTRY_64[/** @type {keyof typeof ENTRY_64} */ (reg)],
                    `${reg} kept`);
            }
            return { calls, result: Number(m.reg('rax') & 0xffffffffn) };
        }
        const name = names[(stopped - X64.traps) / 8];
        const rsp = Number(m.reg('rsp'));
        assert.equal(rsp % 16, 8, `RSP a multiple of 16 at the call to ${name}`);
        const call = { name, args: ['rcx', 'rdx', 'r8', 'r9'].slice(0, argBytes[name] / 4)
            .map(reg=>Number(m.reg(reg) & 0xffffffffn)) };
        calls.push(call);
        // A trap answers its dword sign-extended; InitFn's BOOL leaves RAX's
        // upper half undefined.
        const eax = answer(call) >>> 0;
        const rax = name === INIT_FN ? BigInt(eax) | 0x5a5a5a5a00000000n
            : BigInt.asUintN(64, BigInt(eax | 0));
        /** @type {Record<string, bigint>} */
        const registers = Object.fromEntries(QUADS.map(reg=>[reg, m.reg(reg)]));
        for (const reg of ['rcx', 'rdx', 'r8', 'r9', 'r10', 'r11'])
        {
            registers[reg] = 0xdead0000dead0000n;
        }
        ran = m.call(Number(m.quad(rsp)), { ...registers, rax, rsp: BigInt(rsp + 8) });
    }
    return assert.fail('the routine did not return');
}

test('the sleeps and ExecuteOnce make the same calls and answer the same at 64 bits as at 32',
    ()=>{
        let state = 0x5eed;
        const next = ()=>{
            state = (Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
            return state;
        };
        const address = ()=>(next() & 0x7ffffff0) || 0x10;
        /** @type {Record<string, number>} */
        const BYTES = { sleep: 16, timedOut: 0, shared: 4, exclusive: 4, enter: 4,
            begin: 8, end: 12, [INIT_FN]: 12 };
        const at = I386.code;
        const trap = (/** @type {number} */ i)=>I386.traps + i * 8;
        const routines = {
            srw: {
                names: ['sleep', 'timedOut', 'shared', 'exclusive'],
                i386: sleepSrwCode(at, { sleep: trap(0), timedOut: trap(1), shared: trap(2),
                    exclusive: trap(3) }),
                x64: sleepSrwLongCode(),
                bytes: BYTES,
                args: ()=>[address(), address(), [0, 10, INFINITE, next()][next() & 3],
                    [0, 1, next()][next() % 3]],
            },
            cs: {
                names: ['sleep', 'timedOut', 'enter'],
                i386: sleepCsCode(at, { sleep: trap(0), timedOut: trap(1), enter: trap(2) }),
                x64: sleepCsLongCode(),
                bytes: { ...BYTES, sleep: 12 },
                args: ()=>[address(), address(), [0, 10, INFINITE, next()][next() & 3]],
            },
            once: {
                names: ['begin', 'end', INIT_FN],
                i386: executeOnceCode(at, { begin: trap(0), end: trap(1) }),
                x64: executeOnceLongCode(),
                bytes: BYTES,
                args: ()=>[address(), trap(2), next(), next() & 1 ? address() : 0],
            },
        };
        for (const [which, routine] of Object.entries(routines))
        {
            for (let round = 0; round < 40; round++)
            {
                const args = routine.args();
                /** @type {Record<string, number>} */
                const answers = { sleep: next() & 1, begin: [0, 1, 2][next() % 3],
                    [INIT_FN]: [0, 1, next()][next() % 3], end: next() & 1,
                    timedOut: 0, shared: 1, exclusive: 1, enter: 1 };
                const answer = (/** @type {Call} */ call)=>answers[call.name];
                const narrow = runI386(routine.i386, routine.names, routine.bytes, args, answer);
                const wide = runX64(routine.x64, routine.bytes, args, answer);
                assert.deepEqual(wide, narrow,
                    `${which}, round ${round}: ${JSON.stringify({ args, answers })}`);
                assert.ok(narrow.calls.length > 0);
            }
        }
    });

test('a 64-bit routine asks for its lock again until it has it, saying it lost', ()=>{
    const bytes = { sleep: 0, timedOut: 0, shared: 8, exclusive: 8, enter: 8 };
    for (const [routine, args, trap, lock] of /** @type {const} */ ([
        [sleepSrwLongCode(), [VARIABLE, LOCK, INFINITE, 0], 'exclusive', LOCK],
        [sleepSrwLongCode(), [VARIABLE, LOCK, INFINITE, 1], 'shared', LOCK],
        [sleepCsLongCode(), [VARIABLE, SECTION, INFINITE, 0], 'enter', SECTION]]))
    {
        let asked = 0;
        const { calls, result } = runX64(routine, bytes, [...args],
            ({ name })=>(name === 'sleep' ? 1 : ++asked > 2 ? 1 : 0));
        assert.deepEqual(calls.filter(({ name })=>name === trap).map(call=>call.args),
            [[lock, 0], [lock, 1], [lock, 1]], trap);
        assert.equal(result, 1);
    }
});

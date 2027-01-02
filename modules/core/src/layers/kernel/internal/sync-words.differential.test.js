/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of one ownership protocol for every synchronisation word
 * (`sync-words.js`): seeded programs of several guest threads -- each a node
 * worker exchanging words of one shared memory with `Atomics`, as an executor
 * does with `lock cmpxchg` -- answer alike, step by step, and leave every word
 * alike, run over the words as they were before (`sync-words.before.fixture.js`)
 * and over the protocol. A step is the guest's own (its read and its exchange
 * apart, so the host or another thread can come between them: a lost race),
 * or the host's: a call that crossed, a wait on several objects, a wait run
 * out, a thread dying with a mutex in its word or in the host's hands, the
 * guest's answers switched off and on.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testRun } from '../../../system/byte-run.fixture.js';
import { placeWords, runWords, wordsAt } from '../../../system/placed-words.js';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { HANDLE_CHANGE } from './handles.js';
import { SyncKind, WaitResult, createSyncObjects } from './sync.js';
import { EVENT_WORD, MUTEX_WORD, SEMAPHORE_WORD, KEEPS, createSyncWords, pinWords }
    from './sync-words.js';
import { createEventWords, createMutexWords, createSemaphoreWords }
    from './sync-words.before.fixture.js';

const EVENTS = 0x100;
const MUTEXES = 0x200;
const SEMAPHORES = 0x300;
const SLOTS = 16;
const THREADS = 4;
const SEEDS = 40;
const STEPS = 400;

/**
 * A guest thread: told an operation on a word, it reads the word (`read`),
 * and exchanges it as that read decided (`commit`), or both at once. It
 * answers what the guest answers by itself, or `cross` where the call is the
 * host's: a word the host keeps, a change the guest leaves to it; `lost` where
 * the word changed between the two, which crosses too.
 */
const GUEST = `
const { parentPort, workerData } = require('node:worker_threads');
const words = new Uint32Array(workerData.buffer, workerData.from, 0x100);
const { E, M, S } = workerData;
let plan = null;
const decide = ({ kind, op, at, n, tid })=>{
    const was = Atomics.load(words, at >>> 2);
    const cas = (value, answer)=>({ at, was, value: value >>> 0, answer });
    if (kind === 'event')
    {
        const signalled = (was & E.SIGNALLED) !== 0;
        if (op === 'set')
        {
            return signalled ? { answer: 'done' } : (was & E.HOST) ? { answer: 'cross' }
                : cas(was | E.SIGNALLED, 'done');
        }
        if (op === 'reset')
        {
            return !signalled ? { answer: 'done' } : (was & E.HOST) ? { answer: 'cross' }
                : cas(was & ~E.SIGNALLED, 'done');
        }
        if (!signalled)
        {
            return { answer: op === 'poll' ? 'timeout' : 'cross' };
        }
        return (was & E.HOST) ? { answer: 'cross' }
            : cas((was & E.MANUAL) ? was : was & ~E.SIGNALLED, 'object0');
    }
    if (kind === 'mutex')
    {
        if (was & M.HOST)
        {
            return { answer: 'cross' };
        }
        const owner = was >>> M.OWNER_SHIFT;
        const count = was & M.RECURSION;
        if (op === 'release')
        {
            return owner !== tid ? { answer: 'cross' }
                : cas(count === 1 ? 0 : was - 1, 'released');
        }
        if (owner === 0)
        {
            return cas((tid << M.OWNER_SHIFT) | 1, 'object0');
        }
        return owner === tid && count < M.RECURSION ? cas(was + 1, 'object0') : { answer: 'cross' };
    }
    const count = was >>> S.COUNT_SHIFT;
    if (op === 'release')
    {
        const maximum = Atomics.load(words, (at + 4) >>> 2);
        return (was & S.HOST) || count + n > maximum ? { answer: 'cross' }
            : cas((was + n * (1 << S.COUNT_SHIFT)) >>> 0, 'previous ' + count);
    }
    if (count === 0)
    {
        return { answer: op === 'poll' ? 'timeout' : 'cross' };
    }
    return (was & S.HOST) ? { answer: 'cross' } : cas(was - (1 << S.COUNT_SHIFT), 'object0');
};
const commit = ()=>{
    const { at, was, value, answer } = plan;
    plan = null;
    if (value === undefined)
    {
        return answer;
    }
    return Atomics.compareExchange(words, at >>> 2, was, value) === was ? answer : 'lost';
};
parentPort.on('message', step=>{
    if (step.phase !== 'commit')
    {
        plan = decide(step);
    }
    parentPort.postMessage(step.phase === 'read' ? 'read' : commit());
});
`;

/** The program's memory, in the run's as a process's is. */
const RAM = placeWords(testRun, 0x100, 'ram');
/** As the kernel's `placeTables` has them: the events', the mutexes' and the semaphores' words. */
const pin = (/** @type {any} */ table)=>{
    /** @type {number[]} */
    const rows = [];
    const placed = pinWords(testRun, { pin(kind, where){
        rows.push(where.row);
        table.pin(kind, where);
    } }, { at: 0, count: 0 }, [{ from: EVENTS, at: (RAM.at + EVENTS) / 4,
        count: (SEMAPHORES - EVENTS) / 4 + SLOTS * 2,
        kinds: [[SyncKind.EVENT, SLOTS], [SyncKind.SEMAPHORE, SLOTS]] },
    { from: MUTEXES, at: (RAM.at + MUTEXES) / 4, count: SLOTS,
        kinds: [[SyncKind.MUTEX, SLOTS]] }], placeWords(testRun, 16, 'lock').at / 4);
    const reach = runWords(testRun);
    /** How many words the lists of the host's have. */
    return { listed: ()=>rows.reduce((sum, row)=>sum + reach(row)[row + KEEPS], 0),
        give: ()=>testRun.give(placed.at) };
};

/** @param {number} seed */
const random = seed=>()=>{
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/**
 * The words as they were: three tables, settled and switched in the order
 * the kernel did.
 *
 * @param {any} memory @param {(id: number) => any} threadById
 */
const before = (memory, threadById)=>{
    const tables = { [SyncKind.EVENT]: createEventWords(memory),
        [SyncKind.MUTEX]: createMutexWords(memory, threadById),
        [SyncKind.SEMAPHORE]: createSemaphoreWords(memory) };
    const order = [tables.mutex, tables.event, tables.semaphore];
    return {
        /** @param {string} kind @param {number} at @param {number} count */
        attach: (kind, at, count)=>/** @type {any} */ (tables)[kind].attach(at, count),
        /** @param {any} object */
        made: object=>/** @type {any} */ (tables)[object.kind]?.made(object),
        settle: ()=>order.forEach(one=>one.settle()),
        detach: ()=>order.forEach(one=>one.detach()),
        reattach: ()=>order.forEach(one=>one.reattach()),
    };
};

/**
 * One seeded program over the words `which` makes: every answer, wake and
 * word, in order.
 *
 * @param {number} seed @param {'before' | 'protocol' | 'rust'} which @param {Worker[]} guests
 * @param {SharedArrayBuffer} buffer
 */
async function run(seed, which, guests, buffer){
    const next = random(seed);
    const pick = (/** @type {any[]} */ list)=>list[Math.floor(next() * list.length)];
    /** Most waits run out some time; the rest wait for ever. */
    const limit = ()=>(next() < 0.8 ? { deadline: 0 } : undefined);
    const words = new Uint32Array(buffer, RAM.at, RAM.count);
    words.fill(0);
    const memory = {
        readU32: (/** @type {number} */ at)=>Atomics.load(words, at >>> 2),
        writeU32: (/** @type {number} */ at, /** @type {number} */ value)=>
            void Atomics.store(words, at >>> 2, value),
        /** @param {number} at @param {number} expected @param {number} value */
        compareExchangeU32: (at, expected, value)=>
            Atomics.compareExchange(words, at >>> 2, expected, value),
    };
    /** @type {string[]} */
    const trace = [];
    let born = 0;
    /** A thread on the guest `slot` runs: one that died there is followed by another. */
    const birth = (/** @type {number} */ slot)=>({ name: `t${born}`, id: 4 + born++ * 4,
        state: 'ready', waitResult: /** @type {number | null} */ (null), timed: false,
        pending: /** @type {any} */ (null), suspendCount: 0, guest: guests[slot] });
    const threads = guests.map((_, slot)=>birth(slot));
    const threadById = (/** @type {number} */ id)=>threads.find(one=>one.id === id) ?? null;
    const table = which === 'before' ? before(memory, threadById)
        : createSyncWords(memory, threadById);
    /** Whether the host has its word. @param {any} object */
    const kept = object=>(object.wordAt > 0 ? /** @type {any} */ (table).keeps(object)
        : object.hostKeeps);
    /** @type {((thread: any) => void) | null} */
    let stopWaiting = null;
    const scheduler = {
        block: (/** @type {any} */ thread, /** @type {string} */ _, /** @type {any} */ timed)=>{
            thread.state = 'blocked';
            thread.timed = timed !== undefined;
        },
        wake: (/** @type {any} */ thread)=>{
            thread.state = 'ready';
            trace.push(`wake ${thread.name} ${thread.waitResult}`);
            return true;
        },
        onTimeout: (/** @type {(thread: any) => void} */ stop)=>void (stopWaiting = stop),
    };
    const sync = createSyncObjects({ run: testRun, scheduler, words: table });
    /** @type {any[]} */
    const objects = [];
    const make = ()=>{
        objects.push(sync.createEvent({ name: `auto${objects.length}` }),
            sync.createEvent({ manualReset: true, signalled: next() < 0.5,
                name: `manual${objects.length}` }),
            sync.createMutex({ name: `mutex${objects.length}` }),
            sync.createSemaphore({ initial: Math.floor(next() * 3), maximum: 3,
                name: `semaphore${objects.length}` }));
    };
    // Some made before there is room for their words, some after.
    make();
    if (which === 'rust')
    {
        pin(table);
    }
    table.attach(SyncKind.EVENT, EVENTS, SLOTS);
    table.attach(SyncKind.MUTEX, MUTEXES, SLOTS);
    table.attach(SyncKind.SEMAPHORE, SEMAPHORES, SLOTS);
    make();
    let detached = false;

    /** @param {any} thread @param {any} step */
    const ask = async(thread, step)=>{
        thread.guest.postMessage(step);
        const [answer] = await once(thread.guest, 'message');
        return answer;
    };
    /** The host's answer to a call that crossed. @param {any} thread @param {any} call */
    const host = (thread, call)=>{
        const { object, op, n } = call;
        switch (op)
        {
            case 'set':
                sync.setEvent(object);
                return 'done';
            case 'reset':
                sync.resetEvent(object);
                return 'done';
            case 'poll':
                return sync.poll(object, thread) ?? 'timeout';
            case 'wait':
                return sync.wait(object, thread, limit()) ?? 'blocked';
            default:
                if (object.kind === SyncKind.MUTEX)
                {
                    return sync.releaseMutex(object, thread) ? 'released' : 'not owner';
                }
                // ReleaseSemaphore refuses a release past the maximum before it asks.
                return object.count + n > object.maximum ? 'past the maximum'
                    : `previous ${sync.releaseSemaphore(object, n)}`;
        }
    };
    /** @param {any} thread */
    const finish = async thread=>{
        const call = thread.pending;
        thread.pending = null;
        const answer = await ask(thread, { phase: 'commit' });
        trace.push(`${thread.name} ${call.op} ${call.object.name}: guest ${answer}`
            + (answer === 'cross' || answer === 'lost' ? ` host ${host(thread, call)}` : ''));
    };

    for (let step = 0; step < STEPS; step++)
    {
        const ready = threads.filter(one=>one.state === 'ready');
        const halfway = ready.filter(one=>one.pending !== null);
        const free = ready.filter(one=>one.pending === null);
        const timed = threads.filter(one=>one.state === 'blocked' && one.timed);
        // Where every thread waits, the clock is all that moves.
        const roll = ready.length === 0 ? 0.4 : next();
        if (halfway.length > 0 && roll < 0.35)
        {
            await finish(pick(halfway));
        }
        else if (roll < 0.42 && timed.length > 0)
        {
            const thread = pick(timed);
            /** @type {any} */ (stopWaiting)(thread);
            thread.state = 'ready';
            trace.push(`${thread.name} ran out: ${thread.waitResult ?? WaitResult.TIMEOUT}`);
        }
        else if (roll < 0.45 && free.length > 0)
        {
            // Its mutexes the host saw it take are abandoned now; those in
            // their words, when the host next reads them.
            const thread = pick(free);
            // One whose mutex the host has is never unseen: the reference would wait for it for
            // good, where an owner that is gone has abandoned it.
            const holds = objects.some((/** @type {any} */ object)=>
                object.kind === SyncKind.MUTEX && kept(object) && object.owner === thread);
            const seen = next() < 0.5 || holds;
            if (seen)
            {
                // While it still has its id, as `exitThread` does.
                sync.abandonMutexesOwnedBy(thread);
            }
            thread.state = 'dead';
            threads[threads.indexOf(thread)] = birth(guests.indexOf(thread.guest));
            trace.push(`${thread.name} died${seen ? ', seen' : ''}`);
        }
        else if (roll < 0.48)
        {
            detached = !detached;
            if (detached)
            {
                table.detach();
            }
            else
            {
                table.reattach();
            }
            trace.push(detached ? 'detached' : 'reattached');
        }
        else if (roll < 0.56 && free.length > 0)
        {
            const thread = pick(free);
            const set = [...new Set([pick(objects), pick(objects), pick(objects)])];
            const all = next() < 0.4;
            const limited = limit();
            const answer = all ? sync.waitAll(set, thread, limited)
                : sync.waitAny(set, thread, limited);
            trace.push(`${thread.name} wait ${all ? 'all' : 'any'} of`
                + ` ${set.map(one=>one.name).join(',')}: ${JSON.stringify(answer) ?? 'blocked'}`);
        }
        else if (roll < 0.57)
        {
            make();
            trace.push('made four more');
        }
        else if (free.length > 0)
        {
            const thread = pick(free);
            const object = pick(objects);
            const op = pick(object.kind === SyncKind.EVENT ? ['set', 'reset', 'poll', 'wait']
                : ['release', 'poll', 'wait', 'wait']);
            const n = 1 + Math.floor(next() * 2);
            thread.pending = { object, op, n };
            if (typeof object.word !== 'number')
            {
                // No word: every call is the host's.
                thread.pending = null;
                trace.push(`${thread.name} ${op} ${object.name}:`
                    + ` host ${host(thread, { object, op, n })}`);
                continue;
            }
            await ask(thread, { phase: 'read', kind: object.kind, op, at: object.word, n,
                tid: thread.id });
            if (next() < 0.6)
            {
                await finish(thread);
            }
        }
    }
    // A mutex the host has said nothing of its owner before.
    trace.push(`words ${Array.from(words.subarray(EVENTS >>> 2, (SEMAPHORES >>> 2) + SLOTS * 2))
        .map((one, k)=>(k >= (MUTEXES - EVENTS) / 4 && k < (SEMAPHORES - EVENTS) / 4
            && (one & MUTEX_WORD.HOST) !== 0 ? MUTEX_WORD.HOST : one).toString(16)).join(' ')}`);
    for (const object of objects)
    {
        trace.push(`${object.name}: ${JSON.stringify({ signalled: object.signalled,
            owner: object.owner?.name, recursion: object.recursion, abandoned: object.abandoned,
            count: object.count, waiters: object.waiters?.list().map((/** @type {any} */ one)=>one.name),
            word: object.word, hostKeeps: kept(object) })}`);
    }
    return trace;
}

test('seeded programs of several guest threads answer alike, and leave every word alike, over the'
    + ' words as they were, over one ownership protocol and with it in Rust', async()=>{
    const buffer = /** @type {SharedArrayBuffer} */ (wordsAt(RAM).buffer);
    const guests = Array.from({ length: THREADS }, ()=>new Worker(GUEST, { eval: true,
        workerData: { buffer, from: RAM.at, E: EVENT_WORD, M: MUTEX_WORD, S: SEMAPHORE_WORD } }));
    try
    {
        /** What the programs reached, that a gate which never came there would not prove. */
        const reached = { lostRaces: 0, crossings: 0, guestAnswers: 0, abandoned: 0, waitAll: 0 };
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            const was = await run(seed, 'before', guests, buffer);
            const now = await run(seed, 'protocol', guests, buffer);
            assert.deepEqual(now, was, `seed ${seed}`);
            assert.deepEqual(await run(seed, 'rust', guests, buffer), was, `seed ${seed}, in Rust`);
            const text = now.join('\n');
            reached.crossings += (text.match(/guest cross host/g) ?? []).length;
            reached.lostRaces += (text.match(/guest lost host/g) ?? []).length;
            reached.guestAnswers += (text.match(/guest (?!cross|lost)/g) ?? []).length;
            const abandoned = new RegExp(`(: |wake \\S+ )${WaitResult.ABANDONED}\\b`, 'g');
            reached.abandoned += (text.match(abandoned) ?? []).length;
            reached.waitAll += (text.match(/wait all/g) ?? []).length;
        }
        for (const [what, count] of Object.entries(reached))
        {
            assert.ok(count > 0, `the programs never reached ${what}`);
        }
    }
    finally
    {
        await Promise.all(guests.map(one=>one.terminate()));
    }
});

test('an object closed while the host has its word leaves the list of them, however many come',
    ()=>{
        const words = new Uint32Array(wordsAt(RAM).buffer, RAM.at, RAM.count).fill(0);
        const at = (/** @type {number} */ address)=>address >>> 2;
        const table = createSyncWords({
            readU32: address=>words[at(address)],
            writeU32: (address, value)=>void (words[at(address)] = value),
            compareExchangeU32: (address, was, value)=>
                Atomics.compareExchange(words, at(address), was, value),
        }, ()=>null);
        const own = pin(table);
        table.attach(SyncKind.EVENT, EVENTS, SLOTS);
        table.attach(SyncKind.SEMAPHORE, SEMAPHORES, SLOTS);
        const sync = createSyncObjects({ run: testRun, words: table,
            scheduler: { block(){}, wake(){}, onTimeout(){} } });
        for (let round = 0; round < 200; round++)
        {
            const made = /** @type {any[]} */ ([sync.createEvent({ handleOwned: true }),
                sync.createSemaphore({ initial: 1, maximum: 2, handleOwned: true })]);
            // Read, it is the host's; the call over, it is the guest's again.
            assert.deepEqual([made[0].signalled, made[1].count, own.listed()], [false, 1, 2]);
            table.settle();
            assert.equal(own.listed(), 0);
            void (made[0].signalled, made[1].count);
            for (const object of made)
            {
                object[HANDLE_CHANGE](object, 1);
                object[HANDLE_CHANGE](object, -1);
            }
            assert.equal(own.listed(), 0, `round ${round}: gone with its object`);
        }
        own.give();
    });

test('a mutex\'s word says who has it while the host keeps it, and goes back to the guest but where'
    + ' it was abandoned or has no room for its owner', ()=>{
    const words = new Uint32Array(wordsAt(RAM).buffer, RAM.at, RAM.count).fill(0);
    const at = (/** @type {number} */ address)=>address >>> 2;
    /** @type {any[]} */
    const threads = [{ id: 0x2c, name: 'a' }, { id: 0x30, name: 'b' }];
    const table = createSyncWords({
        readU32: address=>words[at(address)],
        writeU32: (address, value)=>void (words[at(address)] = value),
        compareExchangeU32: (address, was, value)=>
            Atomics.compareExchange(words, at(address), was, value),
    }, id=>threads.find(thread=>thread.id === id) ?? null);
    const own = pin(table);
    table.attach(SyncKind.MUTEX, MUTEXES, SLOTS);
    const sync = createSyncObjects({ run: testRun, words: table,
        scheduler: { block(){}, wake(){}, onTimeout(){} } });
    const [a, b] = threads;
    const mutex = /** @type {any} */ (sync.createMutex({}));
    const word = ()=>words[at(mutex.word)];
    const { HOST, LOCAL, ABANDONED, RECURSION } = MUTEX_WORD;
    const { owner, recursion } = mutex;
    assert.deepEqual([owner, recursion, word()], [null, 0, HOST], 'read, the host has it');
    table.settle();
    assert.equal(word(), 0, 'free, the guest\'s');
    sync.poll(mutex, a);
    sync.poll(mutex, a);
    assert.equal(word(), (0x2c << 8 | 2) >>> 0, 'taken twice, and the guest\'s as the call ends');
    assert.deepEqual([mutex.owner, mutex.recursion], [a, 2]);
    assert.equal(word(), (0x2c << 8 | HOST | 2) >>> 0, 'looked at, the host\'s, and the same');
    mutex.recursion = RECURSION + 1;
    assert.equal(word(), (LOCAL << 8 | HOST) >>> 0, 'more often than it has room for');
    table.settle();
    assert.deepEqual([word(), mutex.owner, mutex.recursion],
        [(LOCAL << 8 | HOST) >>> 0, a, RECURSION + 1], 'kept, and known');
    sync.releaseMutex(mutex, a);
    assert.equal(word(), (0x2c << 8 | RECURSION) >>> 0, 'and in its word again');
    sync.abandonMutexesOwnedBy(a);
    table.settle();
    assert.equal(word(), HOST | ABANDONED, 'abandoned, the next to take it is told by the host');
    assert.equal(sync.poll(mutex, b), WaitResult.ABANDONED);
    table.settle();
    assert.equal(word(), (0x30 << 8 | 1) >>> 0);
    for (const whose of ['the guest\'s', 'the host\'s'])
    {
        whose === 'the host\'s' && assert.equal(mutex.owner, threads[1]);
        threads.pop();
        assert.equal(mutex.owner, null, `gone with nobody told, the word ${whose}`);
        assert.equal(word(), HOST | ABANDONED);
        threads.push({ id: 0x34, name: 'c' });
        assert.equal(sync.poll(mutex, threads[1]), WaitResult.ABANDONED);
    }
    const { taken, givenBack, hostKeeps } = table.diagnostics().mutex;
    assert.ok(givenBack >= 4, `${givenBack} given back`);
    assert.equal(taken - givenBack, hostKeeps);
    assert.equal(hostKeeps, Number(table.keeps(mutex)));
    own.give();
});

test('a mutex another process holds on to is plain once its maker is gone, its owner told', ()=>{
    const words = new Uint32Array(wordsAt(RAM).buffer, RAM.at, RAM.count).fill(0);
    // As the program's memory is: nothing lies at no address.
    const at = (/** @type {number} */ address)=>{
        assert.ok(address >= EVENTS && address < RAM.count * 4, `a word at ${address}`);
        return address >>> 2;
    };
    const mine = { id: 0x2c, name: 'mine' };
    const table = createSyncWords({
        readU32: address=>words[at(address)],
        writeU32: (address, value)=>void (words[at(address)] = value),
        compareExchangeU32: (address, was, value)=>
            Atomics.compareExchange(words, at(address), was, value),
    }, id=>(id === mine.id ? mine : null));
    const own = pin(table);
    table.attach(SyncKind.EVENT, EVENTS, SLOTS);
    table.attach(SyncKind.MUTEX, MUTEXES, SLOTS);
    table.attach(SyncKind.SEMAPHORE, SEMAPHORES, SLOTS);
    const scheduler = { block(){}, wake(){}, onTimeout(){} };
    const sync = createSyncObjects({ run: testRun, words: table, scheduler });
    const mutex = /** @type {any} */ (sync.createMutex({}));
    const event = /** @type {any} */ (sync.createEvent({ signalled: true }));
    const semaphore = /** @type {any} */ (sync.createSemaphore({ initial: 3, maximum: 4 }));
    sync.poll(mutex, mine);
    sync.settleAll(thread=>thread === mine, [mine]);
    words.fill(0xffffffff);
    assert.deepEqual([mutex.owner, mutex.recursion, mutex.abandoned, mutex.held],
        [null, 0, true, undefined], 'none of it read in the memory that is gone');
    assert.deepEqual([event.signalled, semaphore.count], [true, 3]);
    const other = { id: 0x40, name: 'other' };
    const theirs = createSyncObjects({ run: testRun, scheduler });
    assert.equal(theirs.poll(mutex, other), WaitResult.ABANDONED);
    assert.deepEqual([mutex.owner, mutex.recursion], [other, 1]);
    assert.ok(theirs.releaseMutex(mutex, other));
    own.give();
});

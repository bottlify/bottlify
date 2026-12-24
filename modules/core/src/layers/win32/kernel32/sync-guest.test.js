/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The guest's waits, sets and releases (`sync-guest.js`) answer and write as
 * their JavaScript, input by input, through the i386 and the x86-64: handles
 * past the table and of every kind of word, words free, taken, kept by the
 * host and at their limits, each thread by its own block. Then the table of
 * what each call answers and leaves, state by state. Against the host's own
 * handlers they are held by `sync-guest.itest.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compiledAt } from '../../../system/guest-code.js';
import { COMPILED } from './sync-guest.calls.js';
import * as sources from './sync-guest.js';
import { DATA, equivalence, random } from '../../../../scripts/guest-code/equivalence.mjs';
import { EVENT_TAG, HANDLE_WORD, MUTEX_TAG, SEMAPHORE_TAG }
    from '../../kernel/internal/handle-words.js';
import { EVENT_WORD, MUTEX_WORD, SEMAPHORE_WORD } from '../../kernel/internal/sync-words.js';

/** @typedef {import('../../../../scripts/guest-code/equivalence.mjs').Case} Case */

const { EVENT_SLOTS } = sources;
/** The handle table, a few handles' worth, the objects' words, a previous count, two threads. */
const TABLE = DATA;
const WORDS = DATA + 0x100;
const PREVIOUS = DATA + 0x200;
const READY = DATA + 0x208;
/** How many routines are queued, and a set's handles. */
const QUEUED = DATA + 0x20c;
const SET = DATA + 0x210;
/** What waits look again by: none until a case says how long. */
const LOOK = DATA + 0x1000;
/** Few enough for a word no other thread changes here. */
const LOOKS = 3;
const THREADS = [DATA + 0x400, DATA + 0x800];
const HANDLES = 32;
/** Where a 32-bit thread's last error is. */
const LAST_ERROR = 0x34;
const THREAD_ID = [0x24, 0x48];

/** Each function's code as the binding places it, HANDLE_WORDS the table a case lays out. */
const placedOf = (/** @type {32 | 64} */ bits)=>Object.fromEntries(
    Object.entries(COMPILED).filter(([name])=>/^[A-Z]/.test(name)).map(([name, fn])=>{
        const record = /** @type {any} */ (fn.at(bits));
        return [name, { ...record, code: compiledAt(record, 0, 0,
            name.startsWith('Sleep') ? { READY_WORD: READY } : { HANDLE_WORDS: TABLE,
                ...name.startsWith('Wait')
                    ? { MUTEX_LOOKS: LOOKS, WAIT_LOOK: LOOK, READY_WORD: READY } : {},
                ...name.endsWith('Ex') ? { QUEUED_WORD: QUEUED } : {} }) }];
    }));
sources.HANDLE_WORDS[0] = TABLE;
sources.READY_WORD[0] = READY;
sources.MUTEX_LOOKS[0] = LOOKS;
sources.QUEUED_WORD[0] = QUEUED;
sources.WAIT_LOOK[0] = LOOK;
const { same } = equivalence(/** @type {any} */ (placedOf(32)), sources, undefined,
    /** @type {any} */ (placedOf(64)));
/** The host's stand-in: here only that it was reached. */
const HANDED = { host: ()=>0x0badf00d };

test('the constants the guest code reads are the kernel\'s', async()=>{
    const text = await readFile(new URL('./sync-guest.js', import.meta.url), 'utf8');
    /** @param {string} name */
    const literal = name=>Number(new RegExp(`^const ${name} = (0x[0-9a-f]+|\\d+);`, 'm')
        .exec(text)?.[1]);
    for (const [name, value] of Object.entries({ EVENT_TAG, MUTEX_TAG, SEMAPHORE_TAG,
        INVALID: HANDLE_WORD.INVALID,
        SIGNALLED: EVENT_WORD.SIGNALLED, MANUAL: EVENT_WORD.MANUAL,
        RECURSION: MUTEX_WORD.RECURSION, MUTEX_HOST: MUTEX_WORD.HOST,
        OWNER_SHIFT: MUTEX_WORD.OWNER_SHIFT,
        HOST: SEMAPHORE_WORD.HOST, COUNT: SEMAPHORE_WORD.COUNT }))
    {
        assert.equal(literal(name), value, name);
    }
});

/** A thread's block: its id at each width's place, no error yet. @param {number} id */
const blockOf = id=>{
    const bytes = new Uint8Array(0x100);
    const view = new DataView(bytes.buffer);
    THREAD_ID.forEach(at=>view.setUint32(at, id, true));
    return bytes;
};
const mine = (/** @type {number} */ id, /** @type {number} */ takes)=>
    (id << MUTEX_WORD.OWNER_SHIFT | takes) >>> 0;

test('every call in the guest answers and writes as its JavaScript, whichever thread calls', ()=>{
    const next = random(7);
    const ids = [0x2c, 0x1008];
    /** How often each was answered in the guest and handed over: neither may be never. */
    const taken = /** @type {Record<string, number[]>} */ ({});
    /** @param {string} name @param {Case} input */
    const run = (name, input)=>{
        (taken[name] ??= [0, 0])[same(name, input, HANDED).handedOver ? 1 : 0]++;
    };
    for (let round = 0; round < 300; round++)
    {
        const bytes = new Uint8Array(0x224);
        const view = new DataView(bytes.buffer);
        const who = next() % 2;
        // Each handle's word: an object's own, NULL's, or nothing.
        for (let slot = 0; slot < HANDLES; slot++)
        {
            const own = WORDS + (slot % 8) * SEMAPHORE_WORD.SIZE;
            const kinds = [own | SEMAPHORE_TAG, own | SEMAPHORE_TAG, own | EVENT_TAG,
                own | EVENT_TAG, own | MUTEX_TAG, own | MUTEX_TAG, HANDLE_WORD.NONE,
                HANDLE_WORD.INVALID];
            view.setUint32(slot * 4, kinds[next() % kinds.length] >>> 0, true);
        }
        for (let one = 0; one < 8; one++)
        {
            const maximum = [1, 2, 100, 0x7fffffff][next() % 4];
            const word = [0, 1, 2, 3, maximum, maximum - 1, mine(ids[who], 1), mine(ids[who], 2),
                mine(ids[who], 0x7e), mine(ids[who], 0x7f), mine(ids[1 - who], 1),
                next()][next() % 12];
            const kept = [0, 0, 0, EVENT_WORD.HOST, SEMAPHORE_WORD.HOST][next() % 5];
            view.setUint32(0x100 + one * 8, (word | kept) >>> 0, true);
            view.setUint32(0x104 + one * 8, maximum, true);
        }
        view.setUint32(0x200, 0x5a5a5a5a, true);
        view.setUint32(0x20c, next() % 4 === 0 ? 1 : 0, true);
        const handle = [(next() % HANDLES) * 4 + next() % 4, EVENT_SLOTS * 4, 0xffffffff,
            0][next() % 12 === 0 ? 1 + next() % 3 : 0];
        /** Half the time a handle of the function's own kind, if there is one. */
        const suited = (/** @type {number} */ tag)=>{
            const from = next() % HANDLES;
            const slot = Array.from({ length: HANDLES }, (_, i)=>(from + i) % HANDLES).find(one=>{
                const word = view.getUint32(one * 4, true);
                return word > 3 && (word & 3) === tag;
            });
            return next() % 2 === 0 && slot !== undefined ? slot * 4 : handle;
        };
        const timeout = [0, 0, 1, 0xffffffff, next()][next() % 5];
        const count = [1, 1, 2, 3, 0, 0xffffffff, 0x7fffffff, 0x80000000, next()][next() % 9];
        const input = { teb: THREADS[who], memory: /** @type {[number, Uint8Array][]} */ ([
            [DATA, bytes], ...THREADS.map((at, i)=>[at, blockOf(ids[i])])]) };
        // A set's one handle, at the width it is read at, and another past it.
        view.setUint32(0x210, handle >>> 0, true);
        view.setUint32(0x218, 0x7771, true);
        const alertable = next() % 2;
        const many = [next() % 6 === 0 ? next() % 3 * 2 : 1, next() % 8 === 0 ? 0 : SET, next() % 2,
            timeout];
        run('WaitForSingleObject', { stack: [handle, timeout], ...input });
        run('WaitForSingleObjectEx', { stack: [handle, timeout, alertable], ...input });
        run('WaitForMultipleObjects', { stack: many, ...input });
        run('WaitForMultipleObjectsEx', { stack: [...many, alertable], ...input });
        run('ReleaseSemaphore', { stack: [suited(SEMAPHORE_TAG), count,
            next() % 3 === 0 ? 0 : PREVIOUS], ...input });
        run('SetEvent', { stack: [suited(EVENT_TAG)], ...input });
        run('ResetEvent', { stack: [suited(EVENT_TAG)], ...input });
        run('ReleaseMutex', { stack: [suited(MUTEX_TAG)], ...input });
    }
    for (const [name, [answered, handed]] of Object.entries(taken))
    {
        assert.ok(answered > 20 && handed > 20, `${name}: ${answered} answered, ${handed} not`);
    }
});

const [ME, OTHER] = [0x2c, 0x30];
const HANDLE = 0x14;
/**
 * One call over one object's word: its answer, or 'host', and the word after.
 *
 * @param {string} name @param {number} tag @param {number} word @param {number[]} [rest]
 *     the arguments past the handle
 * @param {{ handle?: number, table?: number }} [over]
 */
const calls = (name, tag, word, rest = [], over = {})=>{
    const { handle = HANDLE, table } = over;
    const bytes = new Uint8Array(0x224);
    const view = new DataView(bytes.buffer);
    view.setUint32((handle >>> 2) * 4 % 0x100, (table ?? (WORDS | tag)) >>> 0, true);
    view.setUint32(0x100, word >>> 0, true);
    const { eax, handedOver, data } = same(name, { stack: [handle, ...rest], teb: THREADS[0],
        memory: [[DATA, bytes], [THREADS[0], blockOf(ME)]] }, HANDED);
    const after = new DataView(data.buffer, data.byteOffset);
    return [handedOver ? 'host' : eax >>> 0, after.getUint32(0x100, true),
        after.getUint32(THREADS[0] - DATA + LAST_ERROR, true)];
};
const [TIMEOUT, FAILED, FOREVER] = [0x102, 0xffffffff, 0xffffffff];

test('an event is taken, set and reset by its word, and what changes nothing of one kept', ()=>{
    const { SIGNALLED: S, MANUAL: M, HOST: H } = EVENT_WORD;
    /** [the word before, a poll, a wait, a set, a reset], each the answer and the word after. */
    const states = [
        [0, [TIMEOUT, 0], ['host', 0], [1, S], [1, 0]],
        [S, [0, 0], [0, 0], [1, S], [1, 0]],
        [M, [TIMEOUT, M], ['host', M], [1, S | M], [1, M]],
        [S | M, [0, S | M], [0, S | M], [1, S | M], [1, M]],
        [H, [TIMEOUT, H], ['host', H], ['host', H], [1, H]],
        [H | M, [TIMEOUT, H | M], ['host', H | M], ['host', H | M], [1, H | M]],
        [H | S, ['host', H | S], ['host', H | S], [1, H | S], ['host', H | S]],
        [H | S | M, ['host', H | S | M], ['host', H | S | M], [1, H | S | M], ['host', H | S | M]],
    ];
    for (const [word, poll, wait, set, reset] of /** @type {any[]} */ (states))
    {
        const of = (/** @type {string} */ name, /** @type {number[]} */ ...rest)=>
            calls(name, EVENT_TAG, word, rest).slice(0, 2);
        assert.deepEqual(of('WaitForSingleObject', 0), poll, `poll of ${word}`);
        assert.deepEqual(of('WaitForSingleObject', FOREVER), wait, `wait on ${word}`);
        assert.deepEqual(of('SetEvent'), set, `set of ${word}`);
        assert.deepEqual(of('ResetEvent'), reset, `reset of ${word}`);
        assert.deepEqual(of('ReleaseMutex'), ['host', word], 'no mutex');
        assert.deepEqual(of('ReleaseSemaphore', 1, 0), ['host', word], 'no semaphore');
    }
});

test('a mutex is taken free or by its owner again, and given back by its owner alone', ()=>{
    const H = MUTEX_WORD.HOST;
    const top = MUTEX_WORD.RECURSION;
    for (const [word, wait, release] of /** @type {any[]} */ ([
        [0, [0, mine(ME, 1)], ['host', 0]],
        [mine(ME, 1), [0, mine(ME, 2)], [1, 0]],
        [mine(ME, 2), [0, mine(ME, 3)], [1, mine(ME, 1)]],
        [mine(ME, top), ['host', mine(ME, top)], [1, mine(ME, top - 1)]],
        ...[mine(OTHER, 1), H, mine(ME, 1) | H, mine(OTHER, 1) | H]
            .map(kept=>[kept >>> 0, ['host', kept >>> 0], ['host', kept >>> 0]]),
    ]))
    {
        for (const timeout of [0, FOREVER])
        {
            assert.deepEqual(calls('WaitForSingleObject', MUTEX_TAG, word, [timeout]).slice(0, 2),
                wait, `wait on ${word.toString(16)}`);
        }
        assert.deepEqual(calls('ReleaseMutex', MUTEX_TAG, word).slice(0, 2), release,
            `release of ${word.toString(16)}`);
        assert.deepEqual(calls('SetEvent', MUTEX_TAG, word).slice(0, 2), ['host', word]);
    }
});

test('a wait looks at a mutex another holds as often as it is told, and takes it once it is free',
    ()=>{
        // The JavaScript alone, over a word another thread lets go of at the
        // nth look: the bytes are held to it above.
        /** @param {number} timeout @param {number} freeAt @param {number} [kept] */
        const wait = (timeout, freeAt, kept = 0)=>{
            let looks = 0;
            let word = mine(OTHER, 1) | kept;
            const answer = sources.WaitForSingleObject(/** @type {any} */ ({
                pointerBytes: 4, teb: ()=>THREADS[0], host: ()=>'host',
                u32: (/** @type {number} */ at)=>{
                    if (at === TABLE + 4)
                    {
                        return (WORDS | MUTEX_TAG) >>> 0;
                    }
                    if (at !== WORDS)
                    {
                        return ME;
                    }
                    word = looks++ >= freeAt ? 0 : word;
                    return word >>> 0;
                },
                /** @param {number} _at @param {number} expected @param {number} value */
                compareExchange: (_at, expected, value)=>{
                    const held = word >>> 0;
                    word = held === expected ? value : word;
                    return held;
                },
            }), 4, timeout);
            return [answer, looks, word >>> 0];
        };
        assert.deepEqual(wait(FOREVER, 2), [0, 3, mine(ME, 1)], 'free at the second look again');
        assert.deepEqual(wait(FOREVER, LOOKS), [0, LOOKS + 1, mine(ME, 1)], 'at the last');
        assert.deepEqual(wait(FOREVER, 99), ['host', LOOKS + 1, mine(OTHER, 1)], 'never');
        assert.deepEqual(wait(0, 2), ['host', 1, mine(OTHER, 1)], 'a poll looks once');
        assert.deepEqual(wait(FOREVER, 99, MUTEX_WORD.HOST).slice(0, 2), ['host', 1],
            'one a thread is queued on is the host\'s at once');
    });

test('a handle with no word of its own, NULL and what is no handle of the table\'s', ()=>{
    const of = (/** @type {string} */ name, /** @type {number} */ handle,
        /** @type {number} */ table, /** @type {number[]} */ ...rest)=>
        calls(name, 0, 0, rest, { handle, table });
    // NULL fails with ERROR_INVALID_HANDLE whatever the timeout; 1 to 3 are the console's.
    for (const timeout of [0, 5, FOREVER])
    {
        assert.deepEqual(of('WaitForSingleObject', 0, HANDLE_WORD.INVALID, timeout).slice(0, 1)
            .concat(of('WaitForSingleObject', 0, HANDLE_WORD.INVALID, timeout)[2]), [FAILED, 6]);
        assert.deepEqual(of('WaitForSingleObject', 3, HANDLE_WORD.INVALID, timeout)[2], 0);
    }
    for (const name of ['WaitForSingleObject', 'SetEvent', 'ResetEvent', 'ReleaseMutex'])
    {
        const rest = name === 'WaitForSingleObject' ? [0] : [];
        assert.equal(of(name, HANDLE, HANDLE_WORD.NONE, ...rest)[0], 'host', name);
        for (const handle of [EVENT_SLOTS * 4, 0xffffffff, 0xfffffff6])
        {
            // The word there would be an event's: it is not read.
            assert.equal(of(name, handle, WORDS | EVENT_TAG, ...rest)[0], 'host', name);
        }
    }
});

test('a sleep of zero with no thread waiting to run is over; any other is the host\'s', ()=>{
    for (const ready of [0, 1, 7])
    {
        const memory = /** @type {[number, number[]][]} */ ([[READY, [ready, 0, 0, 0]]]);
        for (const time of [0, 1, 0xffffffff])
        {
            const slept = same('Sleep', { stack: [time], memory }, HANDED);
            assert.equal(slept.handedOver, ready !== 0 || time !== 0, `Sleep(${time})`);
            for (const alertable of [0, 1, 0x100])
            {
                const { handedOver, eax } = same('SleepEx', { stack: [time, alertable], memory },
                    HANDED);
                assert.equal(handedOver, ready !== 0 || time !== 0 || alertable !== 0,
                    `SleepEx(${time}, ${alertable})`);
                assert.equal(eax, handedOver ? HANDED.host() : 0);
            }
        }
    }
});

test('a routine queued before its object is signalled is never passed over by a wait', ()=>{
    // Another thread's two steps, the routine queued and the object signalled, put between every
    // two looks of the wait's at memory: Wine's file.c 3951-3972 reads Windows running the routine.
    /** @type {[number, number][]} */
    const objects = [[EVENT_TAG, 1], [EVENT_TAG, 3], [SEMAPHORE_TAG, 1]];
    for (const [tag, signalled] of objects)
    {
        for (let at = 0; at < 2 * 8 * 8; at++)
        {
            const [timeout, queued, set] = [at < 64 ? 0 : FOREVER, at >> 3 & 7, at & 7];
            const words = new Map([[TABLE + (HANDLE >>> 2) * 4, WORDS | tag],
                [WORDS, signalled & 2], [WORDS + 4, 5], [QUEUED, 0]]);
            let step = 0;
            /** @param {number} address */
            const seen = address=>{
                if (step === queued)
                {
                    words.set(QUEUED, 1);
                }
                if (step === Math.max(queued, set))
                {
                    words.set(WORDS, signalled);
                }
                step++;
                return words.get(address) ?? 0;
            };
            let handed = false;
            /** @param {number} address @param {number} expected @param {number} value */
            const compareExchange = (address, expected, value)=>{
                const was = seen(address);
                words.set(address, was === expected ? value : was);
                return was;
            };
            const host = ()=>{
                handed = true;
            };
            const guest = /** @type {any} */ ({ u32: seen, compareExchange, host, teb: ()=>0,
                setU32: ()=>{}, pointerBytes: 4 });
            const answer = sources.WaitForSingleObjectEx(guest, HANDLE, timeout, 1);
            assert.ok(handed || answer !== 0, `queued at ${queued}, signalled at ${set}`);
        }
    }
});

const { WAIT_LOOK_BLOCK: AT, CREDIT_LOOKS } = sources;
/** The credit of the object at `WORDS`. */
const CREDIT = AT.CREDIT + (WORDS >>> 2 & AT.OBJECTS - 1) * 4;

test('a wait looks again by its block, the same in the guest code and in its JavaScript', ()=>{
    // The clock stands still here, so a look that is made runs to the most of them.
    for (const [ticks, credit, ready, queued, counted] of /** @type {const} */ ([
        [0, CREDIT_LOOKS, 0, 0, null], [300, CREDIT_LOOKS, 0, 0, 'MISSED'],
        [300, CREDIT_LOOKS + 9, 0, 0, 'MISSED'], [300, 0, 0, 0, 'PASSED'],
        [300, CREDIT_LOOKS - 1, 0, 0, 'PASSED'], [300, CREDIT_LOOKS, 2, 0, 'GAVE_WAY'],
        [300, CREDIT_LOOKS, 0, 1, 'GAVE_WAY']]))
    {
        for (const tag of [EVENT_TAG, SEMAPHORE_TAG])
        {
            const bytes = new Uint8Array(0x224);
            const view = new DataView(bytes.buffer);
            view.setUint32(HANDLE, WORDS | tag, true);
            view.setUint32(READY - DATA, ready, true);
            view.setUint32(QUEUED - DATA, queued, true);
            const block = new Uint8Array(AT.SIZE);
            new DataView(block.buffer).setUint32(AT.TICKS, ticks, true);
            new DataView(block.buffer).setUint32(CREDIT, credit, true);
            const { data, handedOver } = same('WaitForSingleObjectEx', { teb: THREADS[0],
                stack: [HANDLE, FOREVER, 1], notes: [LOOK, AT.SIZE],
                memory: [[DATA, bytes], [THREADS[0], blockOf(ME)], [LOOK, block]] }, HANDED);
            assert.ok(handedOver);
            const after = new DataView(data.buffer, data.byteOffset + LOOK - DATA);
            for (const one of /** @type {const} */ (['HAD', 'MISSED', 'PASSED', 'GAVE_WAY']))
            {
                assert.equal(after.getUint32(AT[one], true), Number(one === counted),
                    `${one}, ${[ticks, credit, ready, queued]}`);
            }
            const [least, last] = [CREDIT_LOOKS, CREDIT_LOOKS - 1];
            const left = counted === 'MISSED' ? credit === least ? 0 : credit - 1
                : counted === 'PASSED' ? credit === last ? least + 3 : credit + 1 : credit;
            assert.equal(after.getUint32(CREDIT, true), left);
        }
    }
});

test('a look ends as the object is signalled, or at its time, and pays by whether it had it', ()=>{
    /** @param {number} signalledAt  A look. @param {number} credit */
    const look = (signalledAt, credit)=>{
        const words = new Map([[LOOK + AT.TICKS, 300], [LOOK + CREDIT, credit]]);
        let clock = 0xffffff00;
        let looks = 0;
        const guest = /** @type {any} */ ({
            u32: (/** @type {number} */ at)=>{
                looks += Number(at === WORDS);
                return at === WORDS ? Number(looks > signalledAt) : words.get(at) ?? 0;
            },
            setU32: (/** @type {number} */ at, /** @type {number} */ value)=>words.set(at, value),
            // The low dword wraps on the way.
            tscLow: ()=>(clock = clock + 100 >>> 0),
        });
        const state = sources.lookAgain(guest, WORDS, 0, 0);
        return [state, looks, words.get(LOOK + CREDIT)];
    };
    assert.deepEqual(look(70, CREDIT_LOOKS), [1, 71, CREDIT_LOOKS + 8], 'had it');
    assert.deepEqual(look(0, 95), [1, 1, 96], 'no further than the most');
    assert.deepEqual(look(100_000, CREDIT_LOOKS + 1), [0, 128, CREDIT_LOOKS], 'its time over');
    assert.deepEqual(look(0, 0), [0, 0, 1], 'an object that seldom pays is not looked at');
});

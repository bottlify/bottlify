/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the run's sharing in shared memory (`shared-sharing.js`) beside
 * the one kept on a thread (`handles.js`'s `createSharing`): seeded programs of
 * opens, closes and questions down both, every answer compared; and threads
 * racing for one file on terms that share nothing, which only one may hold.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createSharing, removal } from './handles.js';
import { SLOTS, createSharingMemory, openSharedSharing } from './shared-sharing.js';
import { createMemory } from '@bottlify/cellar';

/** The run's memory the sharing tables are placed in. */
const testRun = await createMemory({ memory: { hot: 32 << 20 } });

test('the sharing is a range of the run\'s memory, empty though the range held something',
    ()=>{
        const words = createSharingMemory(testRun);
        const at = words.byteOffset;
        openSharedSharing(words, testRun.identity).admit({ key: 'c::a', path: 'a',
            access: { read: true, write: true }, share: { read: false, write: false } });
        testRun.give(at);
        const again = createSharingMemory(testRun);
        assert.equal(again.byteOffset, at, 'the same range, placed again');
        assert.ok(again.byteLength < 65536, `${again.byteLength} bytes, whatever is open`);
        assert.equal(openSharedSharing(again, testRun.identity).isOpen('c::a'), false);
        testRun.give(at);
    });

/** @param {number} seed */
const random = seed=>{
    let state = seed >>> 0 || 1;
    return ()=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) / 0x100000000;
    };
};

/** Keys as the filesystem makes them, and two past what a slot holds whole. */
const KEYS = ['c::data\\pak0.pk4', 'c::data\\pak1.pk4', 'c:', 'c:a', 'd::save\\game.sav',
    `c::${'deep\\'.repeat(70)}one.txt`, `c::${'deep\\'.repeat(70)}two.txt`, 'c::Ā中.txt',
    // One unit apart at every place, and by its high byte alone.
    ...Array.from({ length: 24 }, (_, i)=>`c::${'a'.repeat(i)}b${'a'.repeat(23 - i)}`),
    'c::š.txt', 'c::a.txt', 'c::ša', 'c::aš'];

/** @param {() => any} run */
const outcome = run=>{
    try
    {
        return ['ok', run()];
    }
    catch (e){
        return ['refused', /** @type {any} */ (e).code];
    }
};

for (const seed of [1, 2, 3, 4, 5, 6, 7, 8])
{
    test(`seed ${seed}: the shared sharing answers every open, close and question as the`
        + ' sharing kept on a thread does', ()=>{
        const next = random(seed);
        const pick = (/** @type {any[]} */ from)=>from[Math.floor(next() * from.length)];
        const kept = createSharing();
        const shared = openSharedSharing(createSharingMemory(testRun), testRun.identity);
        /** Each open held: its token in each. @type {{ kept: number, shared: number }[]} */
        const held = [];
        let refused = 0;
        for (let step = 0; step < 4000; step++)
        {
            const roll = next();
            if (roll < 0.5 || held.length === 0)
            {
                const key = pick(KEYS);
                const terms = { key, path: key,
                    access: { read: next() < 0.7, write: next() < 0.4, delete: next() < 0.25,
                        image: next() < 0.1 },
                    share: { read: next() < 0.7, write: next() < 0.4, delete: next() < 0.5 },
                    inherited: next() < 0.05 };
                const one = outcome(()=>kept.admit(terms));
                const two = outcome(()=>shared.admit(terms));
                assert.equal(two[0], one[0], `step ${step}: admit ${JSON.stringify(terms)}`);
                assert.equal(two[0] === 'ok' ? null : two[1], one[0] === 'ok' ? null : one[1]);
                if (one[0] === 'ok')
                {
                    held.push({ kept: one[1], shared: two[1] });
                }
                else
                {
                    refused++;
                }
            }
            else if (roll < 0.85)
            {
                const open = held.splice(Math.floor(next() * held.length), 1)[0];
                kept.release(open.kept);
                shared.release(open.shared);
                if (next() < 0.1)
                {
                    // A close said twice: the slot may be another open's by now.
                    shared.release(open.shared);
                }
            }
            else if (roll < 0.93)
            {
                // What a rename or a deletion asks: settled, and let go at once.
                const key = pick(KEYS);
                const one = outcome(()=>kept.release(kept.admit(removal(key, key))));
                const two = outcome(()=>shared.release(shared.admit(removal(key, key))));
                assert.equal(two[0], one[0], `step ${step}: removal of ${key}`);
            }
            else
            {
                const key = pick(KEYS);
                assert.equal(shared.isOpen(key), kept.isOpen(key), `step ${step}: isOpen ${key}`);
            }
        }
        assert.ok(refused > 100, `the programs were refused ${refused} times`);
    });
}

test('hash collisions wrap around without losing an open behind a released or reused slot', ()=>{
    const words = createSharingMemory(testRun);
    const sharing = openSharedSharing(words, testRun.identity);
    const other = openSharedSharing(words, testRun.identity);
    /** @param {string} key */
    const open = key=>sharing.admit({ key, path: key, access: { read: true, write: true },
        share: { read: false, write: false } });
    // The first two keys hash to the final slot, the other two to the first.
    const a = open('c::1624');
    const b = open('c::3239');
    const c = open('c::3256');
    assert.deepEqual([a, b, c].map(token=>(token - 1) % SLOTS), [SLOTS - 1, 0, 1]);
    other.release(a);
    assert.throws(()=>open('c::3239'), { code: 'SHARING_VIOLATION' });
    other.release(b);
    assert.equal(other.isOpen('c::3256'), true, 'the empty slot still indexes its own bucket');
    const d = open('c::6026');
    assert.equal((d - 1) % SLOTS, 0);
    other.release(b);
    assert.equal(other.isOpen('c::6026'), true);
    assert.throws(()=>open('c::3256'), { code: 'SHARING_VIOLATION' });
    other.release(c);
    assert.equal(other.isOpen('c::3256'), false);
    assert.equal(other.isOpen('c::6026'), true);
    other.release(d);
    testRun.give(words.byteOffset);
});

test('a writer with the old slot layout can clear a bucket word without hiding another key', ()=>{
    const words = createSharingMemory(testRun);
    const sharing = openSharedSharing(words, testRun.identity);
    const terms = { key: 'c::1624', path: 'a', access: { read: true, write: true },
        share: { read: false, write: false } };
    const first = sharing.admit(terms);
    const second = sharing.admit({ ...terms, key: 'c::3239' });
    sharing.release(first);
    // The preceding layout increments the admission sequence, then writes
    // the whole terms word. Its slot can remain unpublished on interruption.
    const header = 4;
    const stride = (words.length - header) / SLOTS;
    words[1] = (words[1] + 1) & 0x7ffff;
    words[header + (SLOTS - 1) * stride + 1] = 1;
    assert.equal(sharing.isOpen('c::3239'), true);
    assert.throws(()=>sharing.admit({ ...terms, key: 'c::3239' }),
        { code: 'SHARING_VIOLATION' });
    sharing.release(second);
    testRun.give(words.byteOffset);
});

test('a run holds as many opens at once as it has slots, and says so past that', ()=>{
    const shared = openSharedSharing(createSharingMemory(testRun), testRun.identity);
    const terms = { key: 'c::a', path: 'a', access: { read: true, write: false },
        share: { read: true, write: true } };
    const tokens = Array.from({ length: SLOTS }, ()=>shared.admit(terms));
    assert.equal(new Set(tokens).size, SLOTS);
    assert.throws(()=>shared.admit(terms), { code: 'ACCESS_DENIED' });
    shared.release(tokens[17]);
    const again = shared.admit(terms);
    assert.notEqual(again, tokens[17], 'a slot used again is a new token');
    shared.release(tokens[17]);
    assert.equal(shared.isOpen('c::a'), true);
});

test('threads racing for a file on terms that share nothing: one holds it at a time',
    { timeout: 60000 }, async()=>{
        const memory = createSharingMemory(testRun);
        const holders = new Int32Array(new SharedArrayBuffer(8));
        const url = new URL('./shared-sharing.js', import.meta.url).href;
        const results = await Promise.all([0, 1, 2, 3].map(()=>new Promise((resolve, reject)=>{
            const worker = new Worker(`
                const { workerData, parentPort } = require('node:worker_threads');
                Promise.all([import(workerData.url), import(workerData.cellar)]).then(
                    ([{ openSharedSharing }, { openMemory }])=>{
                    const here = openMemory(workerData.run);
                    const sharing = openSharedSharing(workerData.memory, here.identity);
                    const holders = new Int32Array(workerData.holders);
                    const terms = { key: 'c::save.sav', path: 'save.sav',
                        access: { read: true, write: true }, share: { read: false, write: false } };
                    let held = 0;
                    let overlaps = 0;
                    for (let tries = 0; tries < 20000; tries++)
                    {
                        let token;
                        try { token = sharing.admit(terms); } catch { continue; }
                        if (Atomics.add(holders, 0, 1) !== 0) overlaps++;
                        held++;
                        Atomics.sub(holders, 0, 1);
                        sharing.release(token);
                    }
                    here.close();
                    parentPort.postMessage({ held, overlaps });
                }).catch(e=>parentPort.postMessage({ error: String(e && e.stack || e) }));`,
            { eval: true, workerData: { url, memory, holders: holders.buffer, run: testRun.memory,
                cellar: import.meta.resolve('@bottlify/cellar') } });
            worker.once('message', message=>{
                worker.terminate();
                if (message.error)
                {
                    reject(new Error(message.error));
                }
                else
                {
                    resolve(message);
                }
            });
            worker.once('error', reject);
        })));
        for (const { held, overlaps } of /** @type {any[]} */ (results))
        {
            assert.equal(overlaps, 0);
            assert.ok(held > 0);
        }
        assert.equal(openSharedSharing(memory, testRun.identity).isOpen('c::save.sav'), false);
    });

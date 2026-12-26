/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the maps in the run's cache (`code-maps.js`): one is made once whoever asks and
 * not again at the next start, is read whole or not at all as another thread writes it, and
 * is its file's wherever another image lay before.
 */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { cacheSpace } from '../../../core/src/layers/cache/module.js';
import { fakeOpfs } from '../../../core/src/layers/filesystem/internal/opfs.fixture.js';
import { openRunCache } from '../../../core/src/process/run-cache.js';
import { finish, imageFile, little, readerOf } from '../testing/images.js';
import { functionAt, isBlockIn } from './code-map.js';
import { codeMapSteps } from './code-map-made.js';
import { codeMapKey, fileIn, isFiles, keepCodeMap, withCodeMap } from './code-maps.js';

const RET = 0xc3, BLOCK = 0x300;

/** An image of functions a step apart, each called by the first. @param {number} functions */
const imageOf = functions=>{
    const code = new Array(0x1000 + 0x40 * functions).fill(0xcc);
    for (let i = 0; i < functions; i++)
    {
        const at = 0x1000 + 0x40 * i;
        code.splice(i * 5, 5, 0xe8, ...little(at - i * 5 - 5));
        code[at] = RET;
    }
    code[functions * 5] = RET;
    return imageFile({ bits: 32, base: 0x400000, entry: 0x1000,
        sections: [{ at: 0x1000, bytes: code, code: true }] });
};

/** The maps' names in a run's cache, as a host opens them. @param {any} run */
const mapsOf = run=>cacheSpace(run.reader, 'code-maps', { disk: 'kept' });

/** An image's word, as a process has it once the image is mapped. */
const turn = ()=>new Int32Array(new SharedArrayBuffer(4));

/** The file's blocks put into a run's cache. @param {any} run @param {Uint8Array} file
 * @param {number} firstBlock */
const placed = (run, file, firstBlock)=>{
    const place = { space: 'files', prefix: 'game/', firstBlock, blockSize: BLOCK,
        size: file.length };
    for (let at = 0; at < file.length; at += BLOCK)
    {
        assert.ok(run.reader.put(`files/game/${firstBlock + at / BLOCK}`,
            file.subarray(at, at + BLOCK)));
    }
    return place;
};

/** Makes a map of the file's blocks, counted. @param {any} run */
const maker = run=>{
    const made = { count: 0, make: async(/** @type {any} */ place)=>{
        made.count++;
        // As a translator's answer comes: some turns later.
        await new Promise(resolve=>setTimeout(resolve, 5));
        return finish(codeMapSteps(fileIn(run.reader, place, name=>assert.fail(name))));
    } };
    return made;
};

test('an image is scanned once for all who ask, a later process and the next start too',
    async()=>{
        const disk = fakeOpfs().root;
        const file = imageOf(20);
        const whole = finish(codeMapSteps(readerOf(file)));
        for (const [start, scans] of [['first', 1], ['second', 0]])
        {
            const run = await openRunCache({ budget: 16 << 20, store: disk });
            try
            {
                const place = placed(run, file, 7);
                const made = maker(run);
                const turns = turn();
                const kept = await Promise.all([turns, turns, turns].map(of=>
                    keepCodeMap(mapsOf(run), place, made.make, of, 0)));
                assert.equal(await keepCodeMap(mapsOf(run), place, made.make, turn(), 0), false,
                    'another process finds it made');
                assert.equal(made.count, scans, `${start} start`);
                assert.equal(kept.filter(Boolean).length, scans);
                const map = mapsOf(run).with(codeMapKey(place), body=>body.slice(), { wait: true });
                assert.deepEqual(map, whole);
            }
            finally
            {
                await run.close();
            }
        }
    });

test('a scan that failed is asked for again, and an image with no code is not', async()=>{
    const run = await openRunCache({ budget: 16 << 20 });
    try
    {
        const place = placed(run, imageOf(3), 0);
        const turns = turn();
        await assert.rejects(keepCodeMap(mapsOf(run), place, ()=>Promise.reject(
            new Error('the worker went')), turns, 0), /the worker went/);
        assert.equal(withCodeMap(run.reader, place, ()=>true), undefined);
        const made = maker(run);
        assert.ok(await keepCodeMap(mapsOf(run), place, made.make, turns, 0));
        const text = placed(run, new Uint8Array(0x500).fill(0x20), 100);
        assert.ok(await keepCodeMap(mapsOf(run), text, made.make, turn(), 0));
        assert.equal(await keepCodeMap(mapsOf(run), text, made.make, turn(), 0), false);
        assert.equal(made.count, 2);
        assert.equal(withCodeMap(run.reader, text, map=>functionAt(map, 0)), -1);
    }
    finally
    {
        await run.close();
    }
});

test('what is changed is told by 64 KiB, at any address of a space', ()=>{
    const changed = new Int32Array(1 << 12);
    changed[0x7ff3 >>> 5] = 1 << (0x7ff3 & 31);
    changed[0x14000 >>> 5] = 1;
    for (const [address, files] of /** @type {[number, boolean][]} */ ([[0x7ff30000, false],
        [0x7ff3ffff, false], [0x7ff2ffff, true], [0x7ff40000, true], [0x140000000, false],
        [0x140010000, true]]))
    {
        assert.equal(isFiles(changed, address), files, address.toString(16));
    }
});

test('a block of the file not in memory is named, and the scan goes on once it is', async()=>{
    const run = await openRunCache({ budget: 16 << 20 });
    try
    {
        const file = imageOf(20);
        const place = placed(run, file, 0);
        run.reader.drop('files/game/1');
        /** @type {string[]} */
        const missing = [];
        const steps = codeMapSteps(fileIn(run.reader, place, name=>missing.push(name)));
        assert.equal(steps.next().value, 'later');
        assert.deepEqual(missing, ['game/1']);
        run.reader.put('files/game/1', file.subarray(BLOCK, 2 * BLOCK));
        assert.deepEqual(finish(steps), finish(codeMapSteps(readerOf(file))));
    }
    finally
    {
        await run.close();
    }
});

test('two threads read maps whole while a third writes them, each its own image\'s', async()=>{
    const run = await openRunCache({ budget: 16 << 20 });
    const files = [imageOf(12), imageOf(700)];
    const places = files.map((file, i)=>placed(run, file, i * 1000));
    const expected = files.map(file=>
        /** @type {Uint8Array} */ (finish(codeMapSteps(readerOf(file)))));
    // The second image where the first lay: what one has at an offset the other has not.
    assert.ok(!isBlockIn(expected[0], 0x2000 + 0x40 * 600));
    assert.ok(isBlockIn(expected[1], 0x2000 + 0x40 * 600));
    const stop = new SharedArrayBuffer(4);
    const workers = [0, 1].map(()=>new Worker(new URL('../testing/code-map-reader.fixture.js',
        import.meta.url), { workerData: { shared: run.join().shared, places, expected, stop } }));
    try
    {
        await Promise.all(workers.map(one=>once(one, 'message')));
        const answers = workers.map(one=>once(one, 'message'));
        for (let round = 0; round < 60; round++)
        {
            for (const [i, place] of places.entries())
            {
                assert.ok(await keepCodeMap(mapsOf(run), place, async()=>expected[i],
                    turn(), 0));
                await new Promise(resolve=>setTimeout(resolve, 2));
                mapsOf(run).drop(codeMapKey(place));
            }
        }
        Atomics.store(new Int32Array(stop), 0, 1);
        for (const [seen] of await Promise.all(answers))
        {
            assert.equal(seen.wrong, 0);
            assert.ok(seen.read[0] > 0 && seen.read[1] > 0 && seen.none > 0,
                JSON.stringify(seen));
        }
    }
    finally
    {
        Atomics.store(new Int32Array(stop), 0, 1);
        await Promise.all(workers.map(one=>one.terminate()));
        await run.close();
    }
});

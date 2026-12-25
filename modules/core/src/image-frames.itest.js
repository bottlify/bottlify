/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An image mapped from its file where it lies in the run's cache (`mapFile`), across a
 * process's executors: the process maps it, another executor reads it as the image laid
 * out whole with no word from the process but the description in its range, a frame
 * read only when touched; unmapped, the other executor forgets it. At 32 and 64 bits,
 * moved from its base.
 */

import { createMemory } from '@bottlify/cellar';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import * as engine from '../../cork/src/index.js';
import { BLOCK, RAM, blocksOf, host as hostOf } from './image-frames.fixture.js';
import { testAccount } from './layers/cpu/testing.fixture.js';
import { parsePe } from './layers/loader/internal/pe.js';
import { imageLayout } from './layers/loader/internal/image.js';
import { layOutWhole } from './layers/loader/internal/lay-out-whole.fixture.js';
import { syntheticImage } from './layers/loader/internal/synthetic-image.fixture.js';

/** @param {Record<string, any>} config */
const host = config=>hostOf(engine, config);

for (const seed of [2, 3])
{
    const { name, file } = syntheticImage(seed);
    test(`an image mapped from its file is read on another executor as it is laid out: ${name}`,
        async()=>{
            const image = parsePe(file, { wide: true });
            const base = 0x40000000;
            assert.notEqual(base, image.imageBase, 'moved');
            const whole = layOutWhole(file, base);
            const run = await createMemory({ memory: { hot: RAM } });
            const { reads, cacheSpace } = blocksOf(file);
            const first = host({ run, cacheSpace });
            const other = host({ run, cacheSpace, executor: 1, ...first.makeRoomFor(1) });
            const place = { space: 'blocks', prefix: 'f/', firstBlock: 0, blockSize: BLOCK,
                size: file.length };
            assert.equal(first.mapFile(base, base + whole.length,
                { layout: imageLayout(image, base, file.length), place }), true);
            const mapped = reads.length;
            const frames = Math.ceil(whole.length / 0x10000);
            const last = base + (frames - 1) * 0x10000;
            assert.deepEqual([...other.readPhysical(last, 0x10000)],
                [...whole.subarray((frames - 1) * 0x10000), ...new Uint8Array(
                    frames * 0x10000 - whole.length)], 'the last frame, laid out and moved');
            // What the frame may read: its own runs of the file (a fixup at its edge 8
            // bytes past), the relocation directory and the header's word at 0x3c.
            const { runs, relocations } = imageLayout(image, base, file.length);
            /** @type {Set<number>} */
            const allowed = new Set([0]);
            /** @param {number} rva @param {number} length */
            const allow = (rva, length)=>{
                for (const [at, offset, count] of runs)
                {
                    const from = Math.max(rva, at);
                    const to = Math.min(rva + length, at + count);
                    for (let k = from; k < to; k += BLOCK)
                    {
                        allowed.add(Math.floor((offset + k - at) / BLOCK));
                    }
                    if (from < to)
                    {
                        allowed.add(Math.floor((offset + to - 1 - at) / BLOCK));
                    }
                }
            };
            allow((frames - 1) * 0x10000 - 8, 0x10000 + 16);
            if (relocations)
            {
                allow(relocations.address, relocations.size);
            }
            const read = new Set(reads.slice(mapped).map(key=>Number(key.slice(2))));
            assert.deepEqual([...read].filter(block=>!allowed.has(block)), [],
                `${name}: the last frame read only its own blocks`);
            assert.ok(read.size < Math.ceil(file.length / BLOCK), 'not the whole file');
            for (let frame = 0; frame < frames; frame++)
            {
                const at = frame * 0x10000;
                const length = Math.min(0x10000, whole.length - at);
                assert.deepEqual(other.readPhysical(base + at, length), whole.subarray(at,
                    at + length), `${name}, frame ${frame} on the other executor`);
                assert.deepEqual(first.readPhysical(base + at, length), whole.subarray(at,
                    at + length), `${name}, frame ${frame} on the process's`);
            }
            first.unback(base, base + frames * 0x10000);
            assert.throws(()=>other.writePhysical(base, Uint8Array.of(1)), /no region holds/);
        });
}

test('each executor tells its runtime of an image by one word, gone with the image', async()=>{
    const { file } = syntheticImage(2);
    const image = parsePe(file, { wide: true });
    const base = 0x40000000;
    const { length } = layOutWhole(file, base);
    const run = await createMemory({ memory: { hot: RAM } });
    /** @type {Set<string>} */
    const cold = new Set();
    const { cacheSpace: blocks, commit } = blocksOf(file, cold);
    /** @type {any[]} */
    const opened = [];
    const cacheSpace = (/** @type {string} */ name, /** @type {any} */ options)=>{
        opened.push([name, options]);
        return { ...blocks(), look: ()=>null, put: ()=>true };
    };
    const first = host({ run, cacheSpace, warmBody: ()=>false,
        cacheIndex: ()=>({ memory: run.memory, root: 64 }) });
    const other = host({ run, cacheSpace, executor: 1, ...first.makeRoomFor(1),
        cacheIndex: ()=>({ memory: run.memory, root: 64 }) });
    /** @type {any[]} */
    const [here, there] = [[], []];
    first.cork().imageMapped = (/** @type {any} */ told)=>here.push(told);
    other.cork().imageMapped = (/** @type {any} */ told)=>there.push(told);
    const place = { space: 'blocks', prefix: 'f/', firstBlock: 0, blockSize: BLOCK,
        size: file.length };
    const layout = imageLayout(image, base, file.length);
    const map = (/** @type {boolean} */ whole)=>{
        assert.equal(first.mapFile(base, base + length, { layout, place }, whole), true);
        other.readPhysical(base, 16);
    };
    map(true);
    const [one, seen] = [here[0], there[0]];
    assert.deepEqual([one.from, one.end, one.place], [base, base + layout.size, place]);
    assert.deepEqual([seen.from, seen.end, seen.place, seen.bring],
        [base, base + layout.size, place, undefined], 'only the process\'s has it scanned');
    assert.ok(opened.some(([name, options])=>name === 'code-maps' && options.disk === 'kept'));
    Atomics.store(seen.words, seen.at, 1);
    assert.equal(Atomics.load(one.words, one.at), 1, 'one word for both');
    cold.add('f/1');
    const came = one.bring('f/1');
    commit('f/1');
    assert.equal(await came, true, 'a block another thread fetches is waited for');
    // The last frame of it, its word still held: what the image left is no other's.
    const frames = Math.ceil(length / 0x10000);
    first.unback(base, base + frames * 0x10000);
    assert.deepEqual([one.live(), seen.live()], [false, false]);
    map(true);
    assert.equal(Atomics.load(here[1].words, here[1].at), 0, 'nothing known of the next');
    assert.deepEqual([one.live(), here[1].live(), there[1].live()], [false, true, true]);
    first.unback(base, base + frames * 0x10000);
    map(false);
    assert.equal(here.length, 2, 'a view of a file is no image that runs');
});

test('a frame of an image is told apart as it is made the program\'s, by any executor', async()=>{
    const { file } = syntheticImage(2);
    const image = parsePe(file, { wide: true });
    const base = 0x40000000;
    const run = await createMemory({ memory: { hot: RAM } });
    const { cacheSpace } = blocksOf(file);
    const first = host({ run, cacheSpace });
    const other = host({ run, cacheSpace, executor: 1, ...first.makeRoomFor(1) });
    /** @type {any} */
    let told;
    first.cork().imageMapped = (/** @type {any} */ one)=>{
        told = one;
    };
    // Six frames of the file, the last of them writable from the start.
    const size = 0x60000;
    const layout = { ...imageLayout(image, base, file.length), size, delta: 0,
        relocations: null, imageBaseAt: -1, runs: /** @type {[number, number, number][]} */ (
            [[0, 0, Math.min(size, file.length)]]),
        writable: /** @type {[number, number][]} */ ([[0x50000, 0x60000]]) };
    const map = ()=>assert.equal(first.mapFile(base, base + size, { layout,
        place: { space: 'blocks', prefix: 'f/', firstBlock: 0, blockSize: BLOCK,
            size: file.length } }, true), true);
    const changed = ()=>Array.from({ length: 6 }, (_, frame)=>{
        const at = base / 0x10000 + frame;
        return Number(Atomics.load(told.changed, at >>> 5)) >>> (at & 31) & 1;
    });
    map();
    first.readPhysical(base, size);
    other.readPhysical(base, size);
    assert.deepEqual(changed(), [0, 0, 0, 0, 0, 1], 'read, it is the file\'s still');
    first.own(base + 0x11000, base + 0x12000);
    assert.deepEqual(changed(), [0, 1, 0, 0, 0, 1], 'made writable, before any write');
    other.writePhysical(base + 0x30010, Uint8Array.of(1));
    assert.deepEqual(changed(), [0, 1, 0, 1, 0, 1], 'written by the other executor\'s host');
    first.unback(base, base + size);
    map();
    assert.deepEqual(changed(), [0, 0, 0, 0, 0, 1], 'another image there begins anew');
});

// The image's relocations gone cold in the run's cache when another executor first
// faults a frame of it: brought back through the process (`warmBody`), as any cold
// block of the image is. The executor threw "the relocations of the image are not here
// yet", and its worker failed.
test('an image whose relocations are cold when another executor first faults it is read there'
    + ' as it is laid out, its relocations brought back', async()=>{
    const { name, file } = syntheticImage(2);
    const image = parsePe(file, { wide: true });
    const base = 0x40000000;
    const layout = imageLayout(image, base, file.length);
    const relocations = layout.relocations ?? assert.fail(`${name}: no relocations`);
    const whole = layOutWhole(file, base);
    const run = await createMemory({ memory: { hot: RAM } });
    /** @type {Set<string>} */
    const cold = new Set();
    const { cacheSpace, warm, warmed } = blocksOf(file, cold);
    const first = host({ run, cacheSpace });
    const other = host({ run, cacheSpace, executor: 1, ...first.makeRoomFor(1), warmBody: warm });
    const place = { space: 'blocks', prefix: 'f/', firstBlock: 0, blockSize: BLOCK,
        size: file.length };
    assert.equal(first.mapFile(base, base + whole.length, { layout, place }), true);
    // The relocation directory's blocks, as file offsets: cold from here on.
    const [at, offset] = layout.runs.find(([from, , count])=>relocations.address >= from
        && relocations.address < from + count) ?? assert.fail('the directory lies in no run');
    const fileAt = offset + relocations.address - at;
    for (let block = Math.floor(fileAt / BLOCK); block * BLOCK < fileAt + relocations.size;
        block++)
    {
        cold.add(`f/${block}`);
    }
    const frames = Math.ceil(whole.length / 0x10000);
    for (let frame = 0; frame < frames; frame++)
    {
        const from = frame * 0x10000;
        const length = Math.min(0x10000, whole.length - from);
        assert.deepEqual(other.readPhysical(base + from, length), whole.subarray(from,
            from + length), `${name}, frame ${frame} on the other executor`);
    }
    assert.ok(warmed.length > 0, 'the relocations were asked back');
    assert.equal(cold.size, 0, 'and came');
});

// A block of the image gone from the run's cache, faulted on another executor: the process
// is asked to fetch it again (`warmBody`), and the executor's thread waits for it by name
// (`waitForBodies`, Cellar's `reader.waitFor`), the access made again at once.
test('an image whose blocks left the run\'s cache is read on another executor once the process'
    + ' fetched them again, waited for there by name', async()=>{
    const { file } = syntheticImage(2);
    const image = parsePe(file, { wide: true });
    const base = 0x40000000;
    const layout = imageLayout(image, base, file.length);
    const whole = layOutWhole(file, base);
    const run = await createMemory({ memory: { hot: RAM } });
    /** @type {Set<string>} */
    const gone = new Set();
    const { cacheSpace, waited } = blocksOf(file, gone);
    /** @type {string[]} */
    const asked = [];
    const first = host({ run, cacheSpace });
    const other = host({ run, cacheSpace, executor: 1, ...first.makeRoomFor(1),
        warmBody: (/** @type {string} */ _space, /** @type {string} */ key)=>{
            asked.push(key);
            return false;
        }, waitForBodies: true });
    const place = { space: 'blocks', prefix: 'f/', firstBlock: 0, blockSize: BLOCK,
        size: file.length };
    assert.equal(first.mapFile(base, base + whole.length, { layout, place }), true);
    for (let block = 0; block * BLOCK < file.length; block++)
    {
        gone.add(`f/${block}`);
    }
    assert.deepEqual(other.readPhysical(base, 0x1000), whole.subarray(0, 0x1000));
    assert.ok(asked.length > 0, 'the process asked to fetch it again');
    assert.deepEqual(waited, asked, 'each waited for by name, as it was asked');
});

// A block of the image no longer in the run's cache comes back only through the process's
// own event loop (a bundle's block fetched again there, `cache.bring`): the program's
// access on the process's executor asks for it once, ends its slice and hands its thread
// the block's commit to park on (`frameComing`), never held in a wait nothing on it can
// end, nor given a slice per look. At both widths.
for (const seed of [2, 3])
{
    const { name, file } = syntheticImage(seed);
    test(`an image whose blocks left the run's cache is read by the program on the process's`
        + ` executor once they are fetched again, its thread parked on their commit: ${name}`,
    async()=>{
        const image = parsePe(file, { wide: true });
        const long = image.bits === 64;
        const base = 0x40000000;
        const layout = imageLayout(image, base, file.length);
        const whole = layOutWhole(file, base);
        const run = await createMemory({ memory: { hot: RAM } });
        /** @type {Set<string>} */
        const gone = new Set(Array.from({ length: Math.ceil(file.length / BLOCK) },
            (_, block)=>`f/${block}`));
        const { cacheSpace, commit } = blocksOf(file, gone);
        /** @type {string[]} */
        const asked = [];
        /** @param {string} _space @param {string} key */
        const warmBody = (_space, key)=>{
            asked.push(key);
            setImmediate(()=>commit(key));
            return false;
        };
        const first = host({ run, cacheSpace, warmBody,
            ...long ? { bits: 64, space: 2 ** 34 } : {} });
        const place = { space: 'blocks', prefix: 'f/', firstBlock: 0, blockSize: BLOCK,
            size: file.length };
        assert.equal(first.mapFile(base, base + whole.length, { layout, place }), true);
        assert.equal(first.back(0x20000, 0x30000), true, 'the code frame');
        // mov eax, [base + 0x40]; hlt
        first.writePhysical(0x20000, Uint8Array.of(...long ? [0x8b, 0x04, 0x25] : [0xa1],
            0x40, 0, 0, 0x40, 0xf4));
        if (long)
        {
            first.writeReg64('rip', 0x20000n);
        }
        else
        {
            first.writeReg32('eip', 0x20000);
        }
        let slices = 0;
        let parked = 0;
        while (slices < 200 && !first.halted())
        {
            first.runSlice(1000);
            slices++;
            const coming = first.frameComing();
            if (coming !== null)
            {
                parked++;
                assert.equal(await coming, true, 'parked until the block was committed');
            }
        }
        assert.equal(first.fault(), null, 'no fault reached the program');
        assert.equal(first.halted(), true, 'it went on to its end');
        assert.equal(first.readReg32('eax'), new DataView(whole.buffer, whole.byteOffset)
            .getUint32(0x40, true), 'having read the image as it is laid out');
        assert.ok(parked > 0, 'its thread parked');
        assert.equal(slices, parked + 1, 'a slice for each block it waited for, no more');
        assert.deepEqual(asked, [...new Set(asked)], 'each block asked for once');
    });
}

// A frame a program's own access touches while every page of the run is taken: the slice ends and
// its thread waits, others running meanwhile; it goes on once a page came. One that never comes is
// a loss said and the access's fault, not a wait for ever.
// A program that handles the fault, by its own code or by none, has the page if one came since.
for (const { comes, executor, handled = null } of [{ comes: true, executor: 0 },
    { comes: false, executor: 0 }, { comes: false, executor: 1 },
    ...[0, 1].flatMap(on=>[0x20000n, 0x20100n].map(to=>
        ({ comes: false, executor: on, handled: to })))])
{
    test(`a program's access that finds no page for its frame waits for one${comes ? ''
        : ', not for ever'}, executor ${executor}${handled === null ? ''
        : `, the fault handled at 0x${handled.toString(16)}`}`, async()=>{
        const { file } = syntheticImage(3);
        const base = 0x40000000;
        const layout = imageLayout(parsePe(file, { wide: true }), base, file.length);
        const run = await createMemory({ memory: { hot: RAM } });
        /** @type {string[]} */
        const losses = [];
        /** Each wait of a second or more says once that the run stands. @type {string[]} */
        const stands = [];
        const first = host({ run, cacheSpace: blocksOf(file, new Set()).cacheSpace, bits: 64,
            space: 2 ** 34, onLoss: (/** @type {string} */ detail)=>losses.push(detail),
            onStands: (/** @type {string} */ detail)=>stands.push(detail) });
        const end = base + Math.ceil(layout.size / 0x10000) * 0x10000;
        assert.equal(first.mapFile(base, end, { layout, place: { space: 'blocks', prefix: 'f/',
            firstBlock: 0, blockSize: BLOCK, size: file.length } }, true), true);
        assert.equal(first.back(0x20000, 0x30000), true, 'the code frame');
        // mov eax, [base + 0x40]; hlt
        first.writePhysical(0x20000, Uint8Array.of(0x8b, 0x04, 0x25, 0x40, 0, 0, 0x40, 0xf4));
        // Three nops, and the access again.
        first.writePhysical(0x20100, Uint8Array.of(0x90, 0x90, 0x90, 0xe9, 0xf8, 0xfe, 0xff,
            0xff)); // jmp 0x20000
        first.writeReg64('rip', 0x20000n);
        // Its own tables are had before the pages are taken.
        const room = executor === 0 ? null : first.makeRoomFor(executor);
        /** @type {number[]} */
        const taken = [];
        for (let bytes = RAM; bytes >= 0x10000;)
        {
            try
            {
                taken.push(run.place(bytes));
            }
            catch {
                bytes /= 2;
            }
        }
        const from = performance.now();
        // An executor of its own thread has nothing else to run: it stands and waits.
        const runs = executor === 0 ? first : host({ run, bits: 64, space: 2 ** 34,
            cacheSpace: blocksOf(file, new Set()).cacheSpace, executor, ...room,
            onLoss: (/** @type {string} */ detail)=>losses.push(detail),
            onStands: (/** @type {string} */ detail)=>stands.push(detail) });
        runs.writeReg64('rip', 0x20000n);
        if (handled !== null)
        {
            runs.onFault(()=>{
                taken.splice(0).forEach(at=>run.give(at));
                runs.writeReg64('rip', handled);
                return true;
            });
        }
        let parked = 0;
        while (!runs.halted() && runs.fault() === null && performance.now() - from < 60_000)
        {
            runs.runSlice(1000);
            const coming = runs.frameComing();
            if (coming !== null)
            {
                parked++;
                if (comes && parked === 2)
                {
                    taken.forEach(at=>run.give(at));
                }
                await coming;
            }
        }
        assert.ok(comes || performance.now() - from >= 9000, 'it waited');
        assert.equal(stands.length, comes ? 0 : 1, `one wait: ${stands.join('; ')}`);
        assert.ok(executor === 1 || parked >= 2, `parked ${parked} times`);
        const had = comes || handled !== null;
        assert.equal(runs.fault() === null, had);
        assert.equal(losses.length, comes ? 0 : 1, losses.join('; '));
        if (had)
        {
            assert.equal(runs.readReg32('eax'), new DataView(layOutWhole(file, base).buffer)
                .getUint32(0x40, true), 'the image as it is laid out');
        }
        if (!comes)
        {
            assert.match(losses[0], /no page|brought back/);
        }
    });
}

// The same on an executor of its own thread, which sleeps on the run's bell for pages: another
// thread gives them back while it sleeps, after its wait began and for its first look alike.
for (const after of [0, 300, 1500])
{
    test(`an executor that sleeps for a page is woken as another thread gives one, ${after} ms on`,
        { timeout: 40_000 }, async()=>{
            const { file } = syntheticImage(3);
            const base = 0x40000000;
            const layout = imageLayout(parsePe(file, { wide: true }), base, file.length);
            const run = await createMemory({ memory: { hot: RAM } });
            const shared = { bits: 64, space: 2 ** 34 };
            const first = host({ ...shared, run,
                cacheSpace: blocksOf(file, new Set()).cacheSpace });
            const end = base + Math.ceil(layout.size / 0x10000) * 0x10000;
            assert.equal(first.mapFile(base, end, { layout, place: { space: 'blocks', prefix: 'f/',
                firstBlock: 0, blockSize: BLOCK, size: file.length } }, true), true);
            assert.equal(first.back(0x20000, 0x30000), true, 'the code frame');
            first.writePhysical(0x20000, Uint8Array.of(0x8b, 0x04, 0x25, 0x40, 0, 0, 0x40, 0xf4));
            const said = new Int32Array(new SharedArrayBuffer(8));
            const worker = new Worker(new URL('./image-short.worker.fixture.js', import.meta.url));
            const threw = new Promise((_, reject)=>worker.once('error', reject));
            threw.catch(()=>{});
            // Its own tables are had before the pages are taken.
            const room = first.makeRoomFor(1);
            assert.notEqual(room, null);
            /** @type {number[]} */
            const taken = [];
            try
            {
                await run.attach(worker, { extra: { said: said.buffer, file: file.slice().buffer,
                    engineUrl: new URL('../../cork/src/index.js', import.meta.url).href,
                    memory: first.wasmMemory(), config: { ...shared, executor: 1, ...room } } });
                const word = (/** @type {number} */ held)=>Promise.race([threw,
                    /** @type {any} */ (Atomics).waitAsync(said, 0, held).value]);
                for (let bytes = RAM; bytes >= 0x10000;)
                {
                    try
                    {
                        taken.push(run.place(bytes));
                    }
                    catch {
                        bytes /= 2;
                    }
                }
                await word(0);
                await new Promise(resolve=>setTimeout(resolve, after));
                assert.equal(Atomics.load(said, 0), 1, 'it waits');
                taken.splice(0).forEach(at=>run.give(at));
                await word(1);
                assert.equal(Atomics.load(said, 0), 2, 'it went on');
                assert.equal(Atomics.load(said, 1), new DataView(layOutWhole(file, base).buffer)
                    .getInt32(0x40, true));
            }
            finally
            {
                await worker.terminate();
            }
        });
}

/**
 * `hostReadOfGoneBlocks(seed)` run on a thread of its own: its answer, or a failure where
 * it gave none in `ms` (the worker ended then).
 *
 * @param {number} seed @param {number} ms
 * @returns {Promise<{ threw: string, code: unknown, losses: string[], asked: string[] }>}
 */
const hostReadOnItsOwnThread = (seed, ms)=>new Promise((resolve, reject)=>{
    const url = (/** @type {string} */ path)=>JSON.stringify(new URL(path, import.meta.url).href);
    const worker = new Worker(`Promise.all([import(${url('./image-frames.fixture.js')}),
        import(${url('../../cork/src/index.js')})])
        .then(([fixture, engine])=>fixture.hostReadOfGoneBlocks(${seed}, engine))
        .then(answer=>require('node:worker_threads').parentPort.postMessage(answer))`,
    { eval: true });
    const timer = setTimeout(()=>{
        void worker.terminate();
        reject(new Error(`no answer in ${ms} ms: the read waits for ever`));
    }, ms);
    worker.once('message', answer=>{
        clearTimeout(timer);
        void worker.terminate();
        resolve(answer);
    });
    worker.once('error', error=>{
        clearTimeout(timer);
        reject(error);
    });
});

// A block of the image gone from the run's cache, read by a host call on the process's own
// executor, where only that thread's event loop fetches it again: the call holds the loop,
// so the read is a loss said and the access's fault - the memory layer's refused access, which
// a host call's program is handed as an access violation, not the end of the run - the block
// asked for so a later access finds it. It waited for room again and again, for ever. At both
// widths.
for (const seed of [2, 3])
{
    test(`a host call reading an image block only its own thread's event loop fetches again is`
        + ` a loss, not a wait for ever: seed ${seed}`, async()=>{
        const { threw, code, losses, asked } = await hostReadOnItsOwnThread(seed, 20000);
        assert.match(threw, /no page at 0x40000000/, 'the access faults');
        assert.equal(code, 'GUEST_ACCESS', 'as a refused access the program is handed');
        assert.equal(losses.length, 1, 'said once');
        assert.match(losses[0],
            /could not be filled: block f\/\d+ is fetched again through this thread's event loop/);
        assert.ok(asked.length > 0, 'the block was asked for again');
    });
}

// A block of the image gone from the run's cache, read by a host call on the process's own
// executor where another thread fetches it (a process in a worker, its bundle the run's
// thread's): the call waits for it where it stands (`bringBody`) and reads the image as it
// is laid out, nothing lost, each block asked once and not also asked to come later.
for (const seed of [2, 3])
{
    const { name, file } = syntheticImage(seed);
    test(`a host call reading an image block another thread fetches again waits for it there:`
        + ` ${name}`, async()=>{
        const image = parsePe(file, { wide: true });
        const base = 0x40000000;
        const layout = imageLayout(image, base, file.length);
        const whole = layOutWhole(file, base);
        const run = await createMemory({ memory: { hot: RAM } });
        /** @type {Set<string>} */
        const gone = new Set();
        const { cacheSpace, commit } = blocksOf(file, gone);
        /** @type {string[]} */
        const brought = [];
        /** @type {string[]} */
        const warmed = [];
        /** @type {string[]} */
        const losses = [];
        const first = host({ run, cacheSpace, onLoss: (/** @type {string} */ detail)=>
            losses.push(detail),
        warmBody: (/** @type {string} */ _space, /** @type {string} */ key)=>{
            warmed.push(key);
            return false;
        },
        bringBody: (/** @type {string} */ _space, /** @type {string} */ key)=>{
            brought.push(key);
            commit(key);
            return true;
        }, ...image.bits === 64 ? { bits: 64, space: 2 ** 34 } : {} });
        const place = { space: 'blocks', prefix: 'f/', firstBlock: 0, blockSize: BLOCK,
            size: file.length };
        assert.equal(first.mapFile(base, base + whole.length, { layout, place }), true);
        for (let block = 0; block * BLOCK < file.length; block++)
        {
            gone.add(`f/${block}`);
        }
        assert.deepEqual(first.readPhysical(base, 0x1000), whole.subarray(0, 0x1000));
        assert.deepEqual(losses, [], 'nothing lost');
        assert.ok(brought.length > 0, 'waited for');
        assert.deepEqual(brought, [...new Set(brought)], 'each block once');
        assert.deepEqual(warmed, [], 'not also asked to come later');
    });
}

// An image's bodies are needed as long as a frame may be filled from one: from its mapping to its
// unmapping, or to the end of its space.
for (const ends of ['unmapped', 'its space ended'])
{
    test(`an image's blocks are needed until it is ${ends}`, async()=>{
        const { file } = syntheticImage(2);
        const base = 0x40000000;
        const layout = imageLayout(parsePe(file, { wide: true }), base, file.length);
        const { cacheSpace } = blocksOf(file, new Set());
        /** @type {Map<string, number>} */
        const needed = new Map();
        const first = host({ run: await createMemory({ memory: { hot: RAM } }), cacheSpace,
            needBodies: (/** @type {string} */ space, /** @type {string[]} */ names)=>{
                names.forEach(name=>needed.set(`${space}/${name}`, 1));
                return ()=>names.forEach(name=>needed.delete(`${space}/${name}`));
            } });
        const place = { space: 'blocks', prefix: 'f/', firstBlock: 3, blockSize: BLOCK,
            size: file.length };
        const end = base + Math.ceil(layout.size / 0x10000) * 0x10000;
        assert.equal(first.mapFile(base, end, { layout, place }, true), true);
        const blocks = new Set(layout.runs.flatMap(([, offset, length])=>
            Array.from({ length: Math.ceil((offset + length) / BLOCK) }, (_, block)=>block)
                .filter(block=>(block + 1) * BLOCK > offset)));
        assert.deepEqual([...needed.keys()].sort(),
            [...blocks].map(block=>`blocks/f/${3 + block}`).sort());
        if (ends === 'unmapped')
        {
            first.unback(base, end);
        }
        else
        {
            first.endSpace();
        }
        assert.equal(needed.size, 0, 'none held after');
    });
}

// A host call reads a view's clean frame where it lies while memory is short: the frame is let
// go of under it, and its page is not given to another before the call has ended.
for (const bits of [32, 64])
{
    test(`a clean frame let go of while a host call reads it keeps its bytes (${bits}-bit)`,
        async()=>{
            const size = 72 << 20;
            const file = new Uint8Array(size);
            const words = new Uint32Array(file.buffer);
            for (let k = 0; k < words.length; k++)
            {
                words[k] = Math.imul(k, 0x9e3779b1);
            }
            const base = 0x20000000;
            const run = await createMemory({ memory: { hot: RAM } });
            const { cacheSpace } = blocksOf(file);
            const first = host({ run, cacheSpace, memorySize: 2 * size,
                ...bits === 64 ? { bits, space: 2 ** 34 } : {} });
            assert.equal(first.mapFile(base, base + size, { place: { space: 'blocks',
                prefix: 'f/', firstBlock: 0, blockSize: BLOCK, size },
            layout: { base, size, runs: [[0, 0, size]], delta: 0, relocations: null,
                imageBaseAt: -1, width: 4, writable: [] } }), true);
            assert.equal(first.back(0x20000, 0x30000), true, 'the code frame');
            // mov dx, 0x1234; out dx, eax; hlt
            first.writePhysical(0x20000, Uint8Array.of(0x66, 0xba, 0x34, 0x12, 0xef, 0xf4));
            const frames = first.frames();
            let taken = 0;
            let whole = false;
            /** @param {any} _ @param {number} _offset @param {Uint8Array} bytes */
            const reading = (_, _offset, bytes)=>{
                assert.equal(frames.evictNow(base, 0x10000), 1, 'let go of');
                while (frames.fault((base >>> 16) + 1 + taken) === 'ok')
                {
                    taken++;
                }
                whole = Buffer.compare(bytes, file.subarray(0, 0x10000)) === 0;
            };
            first.onTrap(()=>first.foldPhysical(base, 0x10000, reading, undefined));
            if (bits === 64)
            {
                first.writeReg64('rip', 0x20000n);
            }
            else
            {
                first.writeReg32('eip', 0x20000);
            }
            first.runSlice(100);
            assert.ok(taken > 100, `${taken} frames took every page that was free`);
            assert.equal(whole, true, 'the bytes it reads are still the file\'s');
        });
}

// What the process is charged of its RAM is the frames that hold bytes of its own: a file's
// clean frames are the file's, and one the program or a host call writes is charged from then
// on, on whichever executor. Compared after each step with Cellar's count of the frames.
for (const bits of [32, 64])
{
    const views = [0x20000000, 0x28000000, 0x30000000];
    const FRAMES = 12;
    const size = FRAMES * 0x10000;
    /** @param {Record<string, any>} [config] */
    const setUp = async(config = {})=>{
        const run = await createMemory({ memory: { hot: RAM } });
        const file = new Uint8Array(size).fill(7);
        const { cacheSpace } = blocksOf(file);
        const memoryBudget = testAccount();
        const shared = { run, cacheSpace, memoryBudget,
            ...bits === 64 ? { bits, space: 2 ** 34 } : {}, ...config };
        const first = host(shared);
        const rooms = Array.from({ length: (config.executors ?? 2) - 1 },
            (_, k)=>first.makeRoomFor(k + 1));
        const other = host({ ...shared, executor: 1, ...rooms[0] });
        const machine = first.machineMemory().used;
        /** @param {number} at @param {[number, number][]} [writable] */
        const map = (at, writable = [])=>first.mapFile(at, at + size, { place: { space: 'blocks',
            prefix: 'f/', firstBlock: 0, blockSize: BLOCK, size },
        layout: { base: at, size, runs: [[0, 0, size]], delta: 0, relocations: null,
            imageBaseAt: -1, width: 4, writable } });
        /** @param {string} step */
        const agree = step=>{
            const { backed, uncharged } = first.frames().figures();
            const held = (backed - uncharged) * 0x10000;
            assert.equal(first.ramGiven().given, held, `${step}: charged as the frames held`);
            assert.equal(other.ramGiven().given, held, `${step}: on the other executor too`);
            assert.equal(first.machineMemory().used - machine, held, `${step}: of the machine`);
            return held / 0x10000;
        };
        return { rooms, first, other, map, agree, run, shared };
    };

    test(`a view mapped, unmapped and mapped again, and two views over one frame of a file, are`
        + ` charged as the frames held (${bits}-bit)`, async()=>{
        const { first, other, map, agree } = await setUp();
        const [one, two] = views;
        for (const round of ['first', 'again'])
        {
            assert.equal(map(one), true);
            assert.equal(agree(`${round}: mapped`), 0);
            assert.equal(map(two), true);
            assert.equal(first.readPhysical(one, 1)[0], 7);
            assert.equal(other.readPhysical(two, 1)[0], 7);
            assert.equal(agree(`${round}: one frame of the file in two views`), 0);
            first.writePhysical(one + 5, Uint8Array.of(1));
            assert.equal(agree(`${round}: written in one`), 1);
            other.writePhysical(two + 5, Uint8Array.of(2));
            other.writePhysical(two + 9, Uint8Array.of(2));
            assert.equal(agree(`${round}: and in the other, on another executor`), 2);
            first.own(one + 0x1f000, one + 0x31000);
            assert.equal(agree(`${round}: made writable`), 5);
            first.frames().evictNow(one, size);
            first.frames().settle();
            assert.equal(agree(`${round}: let go of`), 5);
            first.unback(one, one + size);
            assert.equal(agree(`${round}: one unmapped`), 1);
            first.unback(two, two + size);
            assert.equal(agree(`${round}: both unmapped`), 0);
        }
    });

    test(`a view larger than the RAM left is mapped where it is the file's, and refused where`
        + ` its frames are the program's (${bits}-bit)`, async()=>{
        const { first, map, agree } = await setUp({ commitLimit: 4 * 0x10000 });
        assert.equal(map(views[0]), true);
        assert.equal(map(views[1], [[0, size]]), false);
        assert.equal(agree('refused'), 0);
        assert.equal(map(views[1], [[0x18000, 0x38000]]), true, 'three frames of its own');
        assert.equal(agree('some writable'), 3);
        assert.equal(first.back(views[2], views[2] + 0x20000), false);
        assert.equal(first.back(views[2], views[2] + 0x10000), true);
        // A write into a clean frame cannot be refused: it is counted past the limit.
        first.writePhysical(views[0], Uint8Array.of(1));
        assert.equal(agree('past the limit'), 5);
    });

    test(`views unmapped and mapped again while another thread makes their frames its own are`
        + ` charged as the frames held (${bits}-bit)`, { timeout: 60_000 }, async()=>{
        const { first, map, agree, run, shared, rooms } = await setUp({ executors: 3 });
        const said = new Int32Array(new SharedArrayBuffer(8));
        const worker = new Worker(new URL('./image-owning.worker.fixture.js', import.meta.url));
        // One that throws ends the waits below, which nothing else would.
        const threw = new Promise((_, reject)=>worker.once('error', reject));
        threw.catch(()=>{});
        await run.attach(worker, { extra: { views, frames: FRAMES, said: said.buffer,
            engineUrl: new URL('../../cork/src/index.js', import.meta.url).href,
            memory: first.wasmMemory(),
            config: { ...shared, run: undefined, cacheSpace: undefined, executor: 2,
                ...rooms[1] } } });
        try
        {
            const up = /** @type {any} */ (Atomics).waitAsync(said, 0, 0).value;
            await Promise.race([up, threw]);
            let least = 0;
            const until = performance.now() + 3000;
            for (let turn = 0; performance.now() < until; turn++)
            {
                const at = views[turn % views.length];
                assert.equal(map(at), true);
                const before = Atomics.load(said, 1);
                while (Atomics.load(said, 1) - before < turn % 40);
                first.unback(at, at + size);
                least = Math.min(least, first.ramGiven().given);
            }
            assert.equal(least, 0, 'never charged less than nothing');
            for (const at of views)
            {
                map(at);
            }
            Atomics.store(said, 0, 2);
            await /** @type {any} */ (Atomics).waitAsync(said, 0, 2).value;
            assert.ok(Atomics.load(said, 1) > 1000, `${said[1]} ranges made its own`);
            // A frame made its own as its view went may be counted in the one mapped there next.
            const { backed, uncharged } = first.frames().figures();
            assert.ok(first.ramGiven().given >= (backed - uncharged) * 0x10000, 'none missed');
            for (const at of views)
            {
                first.unback(at, at + size);
            }
            assert.equal(agree('all unmapped'), 0);
        }
        finally
        {
            await worker.terminate();
        }
    });

    test(`random maps, writes and unmaps are charged as the frames held (${bits}-bit)`, async()=>{
        for (let seed = 1; seed <= 12; seed++)
        {
            const { first, other, map, agree } = await setUp({ commitLimit: 40 * 0x10000 });
            let state = seed;
            const pick = (/** @type {number} */ n)=>{
                state = Math.imul(state, 0x41c64e6d) + 12345 & 0x7fffffff;
                return (state >>> 8) % n;
            };
            /** What stands at each address: a view, frames of the program's, or nothing. */
            const stands = views.map(()=>false);
            for (let step = 0; step < 150; step++)
            {
                const k = pick(views.length);
                const at = views[k];
                const from = at + pick(FRAMES - 1) * 0x10000;
                const on = pick(2) ? first : other;
                const what = stands[k] ? pick(8) : 8 + pick(3);
                if (what < 3)
                {
                    on.writePhysical(from + pick(0x8000), new Uint8Array(1 + pick(0x7000)));
                }
                else if (what === 3)
                {
                    on.own(from, Math.min(at + size, from + pick(4 * 0x10000)));
                }
                else if (what === 4)
                {
                    first.frames().evictNow(at, size);
                    first.frames().settle();
                }
                else if (what === 5)
                {
                    on.readPhysical(from, 0x100);
                }
                else if (what === 6 && pick(3) === 0)
                {
                    // Part of it, as a program lets go of pages it committed: then the rest.
                    first.unback(from, from + 0x20000);
                    agree(`seed ${seed}, step ${step}: part of a view let go of`);
                    first.unback(at, at + size);
                    stands[k] = false;
                }
                else if (what < 8)
                {
                    first.unback(at, at + size);
                    stands[k] = false;
                }
                else if (what === 8)
                {
                    stands[k] = first.back(at, at + size);
                }
                else
                {
                    stands[k] = map(at, what === 9 ? [] : [[from - at, from - at + 0x10000]]);
                }
                agree(`seed ${seed}, step ${step}: ${what}`);
            }
        }
    });
}

// A file's clean frame costs no commit; the write that makes it the program's needs one. A write
// is not refused for want of it, and what it wrote is not lost: it goes past the limit, said.
for (const bits of [32, 64])
{
    for (const by of ['a host call', 'a host call on another executor'])
    {
        test(`a clean frame written by ${by} with no commit left keeps what was written, and is`
            + ` not made writable (${bits}-bit)`, async()=>{
            const size = 0x20000;
            const base = 0x20000000;
            const hot = 64 << 20;
            // No page file: what may be committed is the RAM.
            const run = await createMemory({ memory: { hot, limit: hot } });
            const { cacheSpace } = blocksOf(new Uint8Array(size).fill(7));
            /** @type {string[]} */
            const losses = [];
            const shared = { run, cacheSpace, memorySize: RAM, onLoss: (/** @type {string} */ detail)=>
                losses.push(detail), ...bits === 64 ? { bits, space: 2 ** 34 } : {} };
            const first = host(shared);
            const other = host({ ...shared, executor: 1, ...first.makeRoomFor(1) });
            assert.equal(first.mapFile(base, base + size, { place: { space: 'blocks', prefix: 'f/',
                firstBlock: 0, blockSize: BLOCK, size }, layout: { base, size,
                runs: [[0, 0, size]], delta: 0, relocations: null, imageBaseAt: -1, width: 4,
                writable: [] } }), true);
            assert.equal(first.readPhysical(base, 1)[0], 7, 'here and clean');
            // Promised and not touched, so the RAM has pages and only the commit is out.
            let full = 0x30000000;
            while (first.frames().map(full, 0x10000, { deferred: true }) === 'ok')
            {
                full += 0x10000;
            }
            // What can be refused is: VirtualProtect's, before the page is opened.
            assert.equal(first.own(base + 0x10000, base + 0x11000), false);
            (by === 'a host call' ? first : other).writePhysical(base + 5, Uint8Array.of(0x5a));
            assert.equal(first.readPhysical(base + 5, 1)[0], 0x5a, 'written');
            first.frames().evictNow(base, 0x10000);
            first.frames().settle();
            assert.equal(first.readPhysical(base + 5, 1)[0], 0x5a, 'still there once let go of');
            assert.equal(first.readPhysical(base + 6, 1)[0], 7);
            assert.equal(first.frames().unmap(0x30000000, full - 0x30000000), true);
            assert.equal(first.own(base + 0x10000, base + 0x11000), true, 'with commit again');
            assert.deepEqual(losses, []);
        });
    }
}

// The answer is this call's own: another executor's write that goes past the limit meanwhile
// says nothing of a page there was commit for.
for (const bits of [32, 64])
{
    test(`a page there is commit for is made writable while another executor's write goes past the`
        + ` limit (${bits}-bit)`, async()=>{
        const size = 0x30000;
        const base = 0x20000000;
        const run = await createMemory({ memory: { hot: RAM, limit: RAM } });
        const { cacheSpace } = blocksOf(new Uint8Array(size).fill(7));
        const shared = { run, cacheSpace, memorySize: RAM,
            ...bits === 64 ? { bits, space: 2 ** 34 } : {} };
        const first = host(shared);
        const other = host({ ...shared, executor: 1, ...first.makeRoomFor(1) });
        assert.equal(first.mapFile(base, base + size, { place: { space: 'blocks', prefix: 'f/',
            firstBlock: 0, blockSize: BLOCK, size }, layout: { base, size, runs: [[0, 0, size]],
            delta: 0, relocations: null, imageBaseAt: -1, width: 4, writable: [] } }), true);
        const frames = first.frames();
        let full = 0x30000000;
        while (frames.map(full, 0x10000, { deferred: true }) === 'ok')
        {
            full += 0x10000;
        }
        // Commit for one frame, which VirtualProtect's page takes; the other's write is then past.
        assert.equal(frames.unmap(full - 0x10000, 0x10000), true);
        const own = frames.own;
        const over = frames.figures().overCommit;
        frames.own = (/** @type {any[]} */ ...args)=>{
            const owned = own(...args);
            frames.own = own;
            other.writePhysical(base + 0x20000, Uint8Array.of(1));
            return owned;
        };
        assert.equal(first.own(base, base + 0x1000), true);
        assert.ok(frames.figures().overCommit > over, 'the other write did go past the limit');
        assert.equal(first.own(base + 0x10000, base + 0x11000), false, 'and now there is none');
    });
}

// In a space's one run a short range is filled as it is mapped: what its program may write is
// its own by then, and that is no refusal.
test('a range the program may write is mapped where its bytes are here at once', async()=>{
    const size = 0x40000;
    const base = 0x1000000;
    const run = await createMemory({ memory: { hot: 2 ** 28, window: 2 ** 31 } });
    const file = new Uint8Array(size).map((_, at)=>at >>> 8);
    const { cacheSpace } = blocksOf(file);
    const first = host({ run, cacheSpace, executors: 1, memorySize: 2 ** 28 });
    assert.ok(base + size < (first.frames().window?.bytes ?? 0), 'inside the run');
    assert.equal(first.mapFile(base, base + size, { place: { space: 'blocks', prefix: 'f/',
        firstBlock: 0, blockSize: BLOCK, size }, layout: { base, size, runs: [[0, 0, size]],
        delta: 0, relocations: null, imageBaseAt: -1, width: 4,
        writable: [[0x10000, 0x30000]] } }), true);
    assert.equal(first.ramGiven().given, 0x20000, 'charged for what it may write');
    first.writePhysical(base + 0x10005, Uint8Array.of(9));
    assert.deepEqual([...first.readPhysical(base + 0x10004, 2)], [0, 9]);
    first.unback(base, base + size);
    assert.equal(first.ramGiven().given, 0);
});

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
import { createCorkHost } from './layers/cpu/internal/cork-host.js';
import * as engine from '../../cork/src/index.js';
import { testAccount } from './layers/cpu/testing.fixture.js';
import { parsePe } from './layers/loader/internal/pe.js';
import { imageLayout } from './layers/loader/internal/image.js';
import { layOutWhole } from './layers/loader/internal/lay-out-whole.fixture.js';
import { syntheticImage } from './layers/loader/internal/synthetic-image.fixture.js';

const RAM = 64 << 20;
const BLOCK = 0x4000;

/**
 * The run cache's space of blocks for a test: a file's blocks as bodies by key, each
 * read counted; those in `cold` not there until warmed (`warm`).
 *
 * @param {Uint8Array} file @param {Set<string>} [cold]
 */
function blocksOf(file, cold = new Set()){
    /** @type {Map<string, Uint8Array>} */
    const bodies = new Map();
    for (let at = 0; at < file.length; at += BLOCK)
    {
        bodies.set(`f/${at / BLOCK}`, file.slice(at, at + BLOCK));
    }
    /** @type {string[]} */
    const reads = [];
    const space = {
        /**
         * @template T @param {string} key @param {(body: Uint8Array) => T} read
         * @returns {T | undefined}
         */
        with: (key, read)=>{
            reads.push(key);
            const body = cold.has(key) ? undefined : bodies.get(key);
            return body === undefined ? undefined : read(body);
        },
        /**
         * The wait for a body another thread commits (Cellar's `reader.waitFor`): here
         * that thread commits it as the wait begins.
         *
         * @param {string} key
         */
        waitFor: key=>{
            waited.push(key);
            cold.delete(key);
            return true;
        },
        /**
         * The same on the event loop (`waitForAsync`): settled as `commit` makes the body.
         *
         * @param {string} key @returns {Promise<boolean>}
         */
        waitForAsync: key=>(cold.has(key) ? new Promise(resolve=>{
            commits.set(key, [...commits.get(key) ?? [], resolve]);
        }) : Promise.resolve(true)),
    };
    /** The waits for each body on the event loop. @type {Map<string, ((here: boolean) => void)[]>} */
    const commits = new Map();
    /** Another thread's commit of a body: here now, its waits settled. @param {string} key */
    const commit = key=>{
        cold.delete(key);
        for (const settle of commits.get(key) ?? [])
        {
            settle(true);
        }
        commits.delete(key);
    };
    /** @type {string[]} */
    const waited = [];
    /** @type {string[]} */
    const warmed = [];
    /** @param {string} _space @param {string} key */
    const warm = (_space, key)=>{
        warmed.push(key);
        return cold.delete(key);
    };
    return { reads, cacheSpace: ()=>space, warm, warmed, waited, commit };
}

/** @param {Record<string, any>} config */
const host = config=>createCorkHost({ memoryBudget: testAccount(), engine, memorySize: RAM,
    trapPort: 0x1234, entryVector: 0x7000, initialStack: 0x300000, space: 2 ** 31,
    executors: 2, cork: { hashSlots: 1 << 16, sliceMs: Infinity }, ...config });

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
            const other = host({ run, cacheSpace, executor: 1, slotAt: first.slotAt() });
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
    const other = host({ run, cacheSpace, executor: 1, slotAt: first.slotAt(), warmBody: warm });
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
    const other = host({ run, cacheSpace, executor: 1, slotAt: first.slotAt(),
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

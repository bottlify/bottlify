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
    };
    /** @type {string[]} */
    const warmed = [];
    /** @param {string} _space @param {string} key */
    const warm = (_space, key)=>{
        warmed.push(key);
        return cold.delete(key);
    };
    return { reads, cacheSpace: ()=>space, warm, warmed };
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

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * `guest.copy` is memmove: whatever the overlap, the alignment and the frames
 * the bytes lie in, the memory after is what a plain array's `copyWithin`
 * leaves. Seeded moves through the port, the region checks and the cpu host's
 * own memory, as a handler's copy goes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../cork/src/index.js';
import { scrambleFrames } from '../../../../cork/src/testing/frames.js';
import { createPort } from '../../system/port.js';
import { createCorkHost } from '../cpu/internal/cork-host.js';
import { backDisjoint } from '../cpu/disjoint-frames.fixture.js';
import { testAccount, testRun } from '../cpu/testing.fixture.js';
import { createAccessors } from './internal/accessors.js';
import { Access, RegionKind, createRegionMap } from './internal/regions.js';

const FRAME = 0x10000;
const LENGTH = 4 * FRAME;
const SPACE_RAM = 64 << 20;

/** @param {Record<string, any>} config */
const hostOf = config=>createCorkHost({ memoryBudget: testAccount(), run: testRun, engine,
    memorySize: 4 << 20, trapPort: 0x1234, entryVector: 0x7000, initialStack: 0x300000, ...config,
    cork: { sliceMs: Infinity, hashSlots: 1 << 16, ...config.cork } });

/**
 * The machines a move runs in, each with where its four frames of data begin:
 * frames in a seeded order, and a space's of either width with two apart.
 *
 * @type {Record<string, (t: import('node:test').TestContext) => Promise<{ h: any, at: number }>>}
 */
const MACHINES = {
    'a flat machine, its frames in another order': async()=>{
        const h = hostOf({});
        scrambleFrames(h.wasmMemory(), h.stateLayout(), 4242);
        return { h, at: 0x100000 };
    },
    'a 32-bit space': async t=>{
        const run = await createMemory({ memory: { hot: SPACE_RAM } });
        t.after(()=>run.close());
        const h = hostOf({ run, space: 2 ** 31, memorySize: SPACE_RAM });
        assert.ok(h.back(0x40000000, 0x40000000 + LENGTH));
        backDisjoint(h, 0x40020000);
        return { h, at: 0x40000000 };
    },
    'a 64-bit space, past 4 GiB': async t=>{
        const run = await createMemory({ memory: { hot: SPACE_RAM } });
        t.after(()=>run.close());
        const h = hostOf({ run, bits: 64, space: 2 ** 34, memorySize: SPACE_RAM });
        const at = 0x140000000;
        assert.ok(h.back(at, at + LENGTH));
        backDisjoint(h, at + 2 * FRAME);
        return { h, at };
    },
};

/** @param {any} h @param {number} at @param {number} size */
const portOver = (h, at, size)=>{
    const regions = createRegionMap();
    regions.register({ name: 'data', base: at, size, kind: RegionKind.THUNK_DATA,
        access: Access.READ_WRITE });
    const accessors = createAccessors({ raw: h, regions });
    return createPort(/** @type {any} */ (accessors));
};

/** Numbers below `n`, the same each run. @param {number} seed */
const seeded = seed=>(/** @type {number} */ n)=>{
    seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
};

/** @param {number} length @param {number} salt */
const pattern = (length, salt)=>Uint8Array.from({ length },
    (_, i)=>Math.imul(i + salt, 2654435761) >>> 24);

for (const [name, make] of Object.entries(MACHINES))
{
    test(`a copy inside guest memory is memmove whatever overlaps: ${name}`, async t=>{
        const { h, at } = await make(t);
        const guest = portOver(h, at, LENGTH);
        let model = pattern(LENGTH, 1);
        guest.setBytes(at, model);
        /** @param {number} to @param {number} from @param {number} length */
        const move = (to, from, length)=>{
            guest.copy(at + to, at + from, length);
            model.copyWithin(to, from, from + length);
        };
        /** Compares all the data: a stray byte anywhere counts. @param {string} what */
        const same = what=>{
            const now = h.readPhysical(at, LENGTH, true);
            const wrong = model.findIndex((byte, i)=>byte !== now[i]);
            assert.equal(wrong, -1, `${what}: the byte at 0x${wrong.toString(16)}`);
        };
        // Every short distance, both ways, at every alignment, inside a frame and
        // across the ends of one with its next beside it and of one with its next apart.
        for (const around of [0x8000, FRAME, 2 * FRAME])
        {
            for (let distance = -9; distance <= 9; distance++)
            {
                for (let shift = 0; shift < 8; shift++)
                {
                    for (const length of [0, 1, 3, 4, 7, 12, 33, 255, 256, 257, 300])
                    {
                        const from = around - (length >> 1) + shift;
                        move(from + distance, from, length);
                    }
                }
                same(`${distance} bytes around 0x${around.toString(16)}`);
                // Bytes moved over themselves run together: new ones to tell apart.
                model = pattern(LENGTH, distance + around);
                guest.setBytes(at, model);
            }
        }
        const random = seeded(0x5eed);
        for (let round = 0; round < 40; round++)
        {
            for (let i = 0; i < 50; i++)
            {
                const length = i < 47 ? random(301) : FRAME + random(FRAME);
                const from = random(LENGTH - length);
                const near = from + random(2 * length + 1) - length;
                move(Math.max(0, Math.min(LENGTH - length, near)), from, length);
            }
            same(`round ${round}`);
            model = pattern(LENGTH, round);
            guest.setBytes(at, model);
        }
    });
}

test('a copy up over the engine\'s own pages leaves them, and memmove\'s bytes on both sides', ()=>{
    const h = hostOf({});
    const held = h.stateLayout().regs;
    const at = held - 0x100;
    const size = 0x100 + 0x8000;
    const before = h.readPhysical(at, size, true);
    const guest = portOver(h, at, size);
    // Where the engine's pages end is where a fill first takes again.
    guest.setBytes(at, new Uint8Array(size).fill(0x5a));
    const filled = h.readPhysical(at, size, true);
    const kept = Uint8Array.from(filled, (byte, i)=>(byte === 0x5a && before[i] !== 0x5a ? 0 : 1));
    const from = kept.indexOf(1);
    const to = kept.lastIndexOf(1) + 1;
    assert.ok(from === 0x100 && to < size, 'the engine\'s pages lie inside');
    guest.setBytes(at, pattern(size, 3));
    const model = h.readPhysical(at, size, true);
    const own = model.slice(from, to);
    model.copyWithin(8, 0, size - 8);
    model.set(own, from);
    guest.copy(at + 8, at, size - 8);
    assert.deepEqual(h.readPhysical(at, size, true), model);
});

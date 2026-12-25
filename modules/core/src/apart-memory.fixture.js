/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program's memory as graphics is given it in the product, for a test: the memory layer over the
 * cpu layer's own host, the process in a space whose frames lie apart in the run's memory, as they
 * do once a program has run a while. A stand-in of one flat run of bytes answers a read over a
 * frame's edge right whatever the host does there.
 */

import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { testCache } from './layers/cache/testing.fixture.js';
import { createCorkHost } from './layers/cpu/internal/cork-host.js';
import { createWriteClock } from './layers/cpu/internal/write-clock.js';
import { backDisjoint } from './layers/cpu/disjoint-frames.fixture.js';
import { testAccount } from './layers/cpu/testing.fixture.js';
import { testLog } from './layers/log/testing.fixture.js';
import { cpuForMemory } from './layers/memory/cpu.fixture.js';
import { memoryModule } from './layers/memory/module.js';
import { spaceLending } from './layers/graphics/remote/lending.fixture.js';

/** A frame of a space. */
export const FRAME = 0x10000;

/**
 * @param {{ engine: any, bits?: 32 | 64, base?: number, frames?: number, executors?: number }}
 *     options  the translator, and the program's memory: `frames` of them from `base`
 */
export async function apartMemory({ engine, bits = 32, base = 0x40000000, frames = 64,
    executors = 1 })
{
    const long = bits === 64;
    const run = await createMemory({ memory: { hot: 192 << 20 } });
    // The run's cache lies in the same memory, as what graphics keeps of an upload does: a read
    // into it is a copy within the memory, which is another road than one out of it. Opened
    // and used before the process, as a run's is: the host copies by dwords as far as the memory
    // reached when it began.
    const cache = await testCache({ memory: run.arena, budget: 48 << 20, segmentBytes: 16 << 20 });
    cache.api.hold('in use before the process', 4096);
    const host = createCorkHost({ memoryBudget: testAccount(), memorySize: 64 << 20,
        trapPort: 0xb077, entryVector: 0x7000, initialStack: 0x300000, engine, run,
        space: long ? 2 ** 33 : 2 ** 31, executors, ...long ? { bits: /** @type {64} */ (64) } : {},
        // One run of pages lays every frame beside the next: the frames table does not.
        cork: { sliceMs: Infinity, hashSlots: 1 << 16, flatSpace: false } });
    // Backed in any order they would lie side by side, each at a place of its own: every one is
    // moved from beside the one before it, as frames lie in rows where the memory is short.
    for (let frame = 1; frame < frames; frame++)
    {
        backDisjoint(host, base + frame * FRAME);
    }
    for (let frame = 1; frame < frames; frame++)
    {
        assert.notEqual(host.placed(base + frame * FRAME),
            host.placed(base + (frame - 1) * FRAME) + FRAME, 'the frames lie apart');
    }
    const log = await testLog();
    /** @type {number[]} */
    const asked = [];
    /** @param {number} at @param {number} length @param {any[]} more */
    const readPhysical = (at, length, ...more)=>{
        asked.push(length);
        return host.readPhysical(at, length, ...more);
    };
    const memory = await memoryModule.create({ run }, /** @type {any} */ ({
        requireApi: (/** @type {string} */ name)=>(name === 'cpu'
            ? cpuForMemory({ ...host, readPhysical }) : log) }));
    memory.register({ name: 'program', base, size: frames * FRAME, kind: 'heap', access: 'rw' });
    let next = base + frames * FRAME / 2;
    return {
        run, host, memory, base,
        /** The lengths asked of it as one view, which is a copy of frames apart. */
        asked,
        /** The program's memory as graphics reads and writes it. */
        guest: memory.port(long ? 8 : 4),
        /** Room for what the engine keeps of it, in its later half. @param {number} bytes */
        allocate(bytes){
            const at = next;
            next += Math.ceil(bytes / 16) * 16;
            assert.ok(next <= base + frames * FRAME, 'the memory holds what a test asks');
            return at;
        },
        /** What a device that draws keeps its texels, scratches and holds in. */
        rooms: { texelCache: cache.api.owner('texels'), scratches: cache.api.scratch,
            holds: cache.api.hold },
        /** The engine's write watch over it. */
        watchWrites: createWriteClock({ take: host.takeWrites, epochs: ()=>[] }, run).watch,
        /** What a recording lends through, its reader finding each frame by the table. */
        lent: spaceLending(run, host.framesAt(), (at, bytes)=>host.writePhysical(at, bytes)),
        close: ()=>run.close(),
    };
}

/** Lengths and places a copy may have: from 0 to 3 past a dword, whole and odd, over no frame's
 * edge, one and two. @param {(below: number) => number} random @param {number} base */
export function placesOver(random, base){
    const length = [16, 61, 256, 1021, 4096, 9001, FRAME + 40, FRAME + 1023][random(8)];
    const past = random(4);
    const before = 4 * (1 + random(Math.ceil(Math.min(length, 4096) / 8)));
    return { at: base + FRAME * (2 + random(8)) - before + past, length };
}

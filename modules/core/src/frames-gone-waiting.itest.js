/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Nothing of ours holds on to a place of the program's memory over a wait for the graphics worker:
 * any frame may go then, and come back elsewhere (`outsideFrames`). Whole programs of each drawing
 * API, their rings so short that every few calls wait, are run with every frame not pinned put out
 * at each such wait, and the pages they lay in filled with a mark and kept for many more. A view
 * held over the wait and read hands the mark to the GPU; one written leaves its bytes in the page.
 * An ask for room in the run's cache is one of the waits, made or not (`whileAsked`): where the
 * device draws itself, on the program's own thread, each API asks for its uniforms, textures and
 * staging in the middle of its calls.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { d3d11FramesProgram } from '../../../tools/fixtures/d3d11-frames-program.mjs';
import { d3d7FramesProgram } from '../../../tools/fixtures/ddraw-frames-program.mjs';
import { d3d8FramesProgram } from '../../../tools/fixtures/d3d8-frames-program.mjs';
import { framesProgram } from '../../../tools/fixtures/d3d9-frames-program.mjs';
import { glFramesProgram } from '../../../tools/fixtures/gl-frames-program.mjs';
import { createApp } from './app.js';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';
import { placeOf } from './layers/graphics/remote/lending.js';

const FRAME = 0x10000;
const RAM = 128 << 20;
/** Pages kept with the mark: a call may wait more than once before it uses what it held. */
const KEPT = 400;
const GONE = 0xdb;
const GONE_WORD = 0xdbdbdbdb | 0;
const SHAPE = { frames: 4, draws: 12 };

/** @type {Record<string, () => Uint8Array>} */
const PROGRAMS = {
    'Direct3D 7': ()=>d3d7FramesProgram({ frames: 12 }),
    'Direct3D 8': ()=>d3d8FramesProgram(SHAPE),
    'Direct3D 9': ()=>framesProgram({ ...SHAPE, queries: 0, immediate: true }),
    'Direct3D 11, 32 bits': ()=>d3d11FramesProgram({ ...SHAPE, queries: 0 }),
    'Direct3D 11, 64 bits': ()=>d3d11FramesProgram({ ...SHAPE, queries: 0, bits: 64 }),
    'Direct3D 11, a geometry shader': ()=>d3d11FramesProgram({ ...SHAPE, queries: 0,
        geometry: true }),
    OpenGL: ()=>glFramesProgram({ ...SHAPE, stream: true }),
    'OpenGL\'s lists': ()=>glFramesProgram({ ...SHAPE, buffered: true, lists: true }),
};

/** Puts out every frame that may go, at each wait, and says what was written where one lay. */
function evictor(){
    const seen = { waits: 0, went: 0, written: 0 };
    /** The pages they left, the oldest first.
     * @type {{ pages: any, words: Int32Array, page: number }[]} */
    const kept = [];
    /** Looks at and gives back all but the last `most`. @param {number} [most] */
    const giveBack = (most = 0)=>{
        for (const { pages, words, page } of kept.splice(0, Math.max(0, kept.length - most)))
        {
            seen.written += words.every(word=>word === GONE_WORD) ? 0 : 1;
            pages.give(page);
        }
    };
    /** @param {{ host: any, frames: any, pages: any, memory: WebAssembly.Memory }} space */
    const whileOutside = ({ host, frames, pages, memory })=>{
        seen.waits++;
        giveBack(KEPT);
        const ram = new Uint8Array(memory.buffer);
        const [table, base, count] = [host.framesAt(), host.ramStart(), host.frameCount()];
        const placesOf = ()=>{
            const places = new Set();
            for (let frame = 1; frame < count; frame++)
            {
                const place = placeOf(ram, table, base, frame * FRAME, FRAME, 4, count);
                place >= 0 && places.add(place / FRAME);
            }
            return places;
        };
        const before = placesOf();
        frames.evictNow(0, count * FRAME);
        for (let look = 0; look < 50 && frames.figures().evicting > 0; look++)
        {
            frames.settle();
        }
        frames.settle();
        const after = placesOf();
        const gone = new Set([...before].filter(page=>!after.has(page)));
        /** @type {number[]} */
        const others = [];
        for (let taken = pages.take(); taken !== null; taken = gone.size > 0 ? pages.take() : null)
        {
            const { page } = taken;
            if (!gone.delete(page))
            {
                others.push(page);
                continue;
            }
            const words = new Int32Array(memory.buffer, page * FRAME, FRAME / 4);
            words.fill(GONE_WORD);
            kept.push({ pages, words, page });
            seen.went++;
        }
        others.forEach(page=>pages.give(page));
    };
    return { seen, whileOutside, giveBack };
}

for (const [name, program] of Object.entries(PROGRAMS))
{
    test(`${name}: every frame that may go gone at each wait for the graphics worker, the program`
        + ' and the GPU see its memory as it was', { timeout: 300_000 }, async t=>{
        const { seen, whileOutside, giveBack } = evictor();
        const quota = 4 * RAM;
        const disk = fakeOpfs({ quota });
        // The quota says how large the page file is; node has no storage manager of its own.
        Object.defineProperty(navigator, 'storage', { configurable: true,
            value: { estimate: async()=>({ quota, usage: disk.used() }) } });
        t.after(()=>Reflect.deleteProperty(navigator, 'storage'));
        const mark = new Uint8Array(32).fill(GONE);
        const { code, divergences, draws, given, text } = await runInGraphicsThread(
            program(), [], SHAPE.draws, { memorySize: RAM, machineMemory: 2 * RAM,
                cpu: { cores: 1, whileOutside }, pageFile: { root: disk.root },
                graphics: { ringBytes: 512 } },
            [mark]);
        assert.equal(code, 0, text);
        // Drawn from a texture it never wrote: read where nobody holds it, and of no bytes.
        assert.deepEqual(divergences.filter(detail=>
            !/^16384 bytes at \S+ a call reads lie in no memory/.test(detail)), []);
        assert.ok(draws >= SHAPE.draws, `${draws} draws`);
        assert.deepEqual(given, [false], 'the GPU was given what lay in a frame gone');
        giveBack();
        assert.equal(seen.written, 0, 'pages written after their frames went');
        // Or nobody told the graphics layer how to wait. How often it waits is the machine's: a
        // busy one lets the worker read meanwhile.
        assert.ok(seen.waits > 2 && seen.went > 20, JSON.stringify(seen));
    });
}

/** A disk the page file has room on. @param {import('node:test').TestContext} t */
const diskFor = t=>{
    const quota = 4 * RAM;
    const disk = fakeOpfs({ quota });
    Object.defineProperty(navigator, 'storage', { configurable: true,
        value: { estimate: async()=>({ quota, usage: disk.used() }) } });
    t.after(()=>Reflect.deleteProperty(navigator, 'storage'));
    return disk;
};

/** Direct3D 8 and 9 with textures, buffers and constants made and filled again as they draw. */
const LOADING = {
    'Direct3D 8, many draws': ()=>d3d8FramesProgram({ frames: 8, draws: 200 }),
    'Direct3D 9, loading': ()=>framesProgram({ frames: 8, draws: 60, queries: 1, loading: 6,
        textures: 8, locked: 4, shaders: 4 }),
};
for (const [name, program] of Object.entries({ ...PROGRAMS, ...LOADING }))
{
    test(`${name}: every frame that may go gone at each ask for room of a device that draws itself,`
        + ' the program and the GPU see its memory as it was', { timeout: 300_000 }, async t=>{
        const disk = diskFor(t);
        const { seen, whileOutside, giveBack } = evictor();
        const gpu = createFakeDevice();
        const device = /** @type {any} */ (gpu.device);
        device.features = new Set();
        device.createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor });
        const app = await createApp({ executable: program(), memorySize: RAM,
            machineMemory: 2 * RAM, cpu: { cores: 1, whileOutside }, pageFile: { root: disk.root },
            device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
                adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 200_000 }), 0);
        const marked = gpu.calls.filter((/** @type {any} */ call)=>(call.bytes
            ?? call.createBuffer?.bytes)?.some?.((/** @type {number} */ byte,
            /** @type {number} */ at, /** @type {Uint8Array} */ bytes)=>byte === GONE
            && bytes[at + 1] === GONE && bytes[at + 2] === GONE && bytes[at + 3] === GONE
            && bytes[at + 15] === GONE));
        assert.deepEqual(marked.map((/** @type {any} */ call)=>call.op), [],
            'the GPU was given what lay in a frame gone');
        giveBack();
        assert.equal(seen.written, 0, 'pages written after their frames went');
        assert.ok(gpu.calls.some((/** @type {any} */ call)=>/^draw/.test(call.op)), 'it draws');
        assert.ok(seen.waits > 2 && seen.went > 20, JSON.stringify(seen));
    });
}

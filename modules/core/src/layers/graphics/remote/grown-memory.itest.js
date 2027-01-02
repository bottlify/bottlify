/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The program's memory grown among a root's batches (`KIND.GREW`): seeded programs of a
 * Direct3D 9 device that make buffers and occlusion counts in what the memory just gained, for
 * frame tables of both widths. Every buffer reaches the GPU as it was written, and every count
 * lands in its query's block. The reader is the graphics worker on a thread of its own, which
 * sees the memory grown by another; and on this one, its handle of the memory left ending where
 * it did before each growth (`seenAsNow`), so that no run depends on what the browser refreshes.
 */

import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { bufferReaching, openMemory } from '@bottlify/cellar';
import { graphicsThread } from '../../../host/graphics-thread.fixture.js';
import { openRunCache } from '../../../process/run-cache.js';
import { freshSpace } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { withPointers } from '../../memory/pointers.fixture.js';
import { seenAsNow } from '../../../system/memory-reach.fixture.js';
import { bringDrawingApis } from '../api-code.fixture.js';
import { D3DCLEAR, D3DFMT, D3DPOOL, D3DPT, D3DSWAPEFFECT, D3D_OK } from '../d3d8/constants.js';
import { D3DISSUE, D3DQUERYTYPE, createDirect3D9 } from '../d3d9/device.js';
import { COUNT_STATE, QUERY } from '../seam/block.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { createSender } from './channel.js';
import { OWNS_NAMES, attachGraphicsWorker, lendBackend } from './connect.js';
import { recordedDirect3D } from './direct3d.js';
import { lendingOver } from './lending.fixture.js';
import { placeRings } from './ring.js';
import { linkedGraphics } from './worker.fixture.js';
import { serveGraphics } from './worker.js';

await bringDrawingApis();

const SEEDS = 12;
const STEPS = 60;
const PAGE = 65536;
/** What is taken of the run's memory at a time, until that makes it grow. */
const TAKEN = 256 << 10;
/** The frames the table names: more than the memory comes to. */
const FRAMES = 8192;
/** Room for all a program takes: the run's memory begins small and grows as it does. */
const ROOM = 256 << 20;
const DEADLINE_MS = 20_000;
const VERTICES = 3;
const STRIDE = 20;
const FVF = 0x004 | 0x040;

/** @param {number} seed */
const numbers = seed=>{
    let state = seed * 7919;
    return (/** @type {number} */ n)=>{
        state = Math.imul(state, 1664525) + 1013904223 >>> 0;
        return Math.floor(state / 2 ** 32 * n);
    };
};

/** What the program's buffers hold, one after another. @param {number} seed */
const contents = seed=>{
    const below = numbers(seed + 1000);
    return Array.from({ length: STEPS }, ()=>new Uint8Array(
        new Float32Array(VERTICES * STRIDE / 4).map(()=>1 + below(1 << 20)).buffer));
};

/**
 * The graphics thread's side: the link its root is told on; what is done as the memory is about
 * to grow; a pause it catches up in, and which of the contents its GPU was given.
 *
 * @typedef {{ link: import('@bottlify/cellar').Link, cache?: object, beforeGrowth: () => void,
 *     settle: () => Promise<unknown>, given: () => Promise<boolean[]>,
 *     end: () => Promise<void> }} Reader
 */

/** @type {Record<string, (over: any, look: Uint8Array[]) => Promise<Reader>>} */
const READERS = {
    'on this thread, its buffer short': async(over, look)=>{
        const gpu = createFakeDevice();
        Object.assign(gpu.device, { queue: gpu.queue });
        const theirs = structuredClone(over.run.memory);
        const linking = linkedGraphics({ ...over, borrowing: openMemory(theirs) });
        const served = serveGraphics({ postMessage: ()=>{} }, { hold: freshSpace('grown').hold,
            run: linking.run, handlers: linking.handlers,
            gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
                requestDevice: async()=>gpu.device }) } });
        linking.shows.tell('graphics', 'open', [{ frames: 'none' }]);
        const settle = async()=>{
            for (let turn = 0; turn < 20; turn++)
            {
                await new Promise(resolve=>setImmediate(resolve));
            }
        };
        return {
            link: linking.shows,
            beforeGrowth: ()=>void seenAsNow(theirs),
            settle,
            given: async()=>{
                assert.deepEqual(gpu.errors, []);
                const sent = gpu.of('writeBuffer').map(({ bytes })=>Buffer.from(bytes));
                return look.map(bytes=>sent.some(one=>one.includes(Buffer.from(bytes))));
            },
            async end(){
                await settle();
                served.close();
                await linking.close();
            },
        };
    },
    'on a thread of its own': async(over, look)=>{
        const { thread, saw, worker } = graphicsThread({ frames: 'none' }, look);
        const attached = await attachGraphicsWorker(over.run, worker);
        attached.link.tell('graphics', 'open', [{ frames: 'none' }]);
        const cache = await openRunCache({ memory: over.run.arena, sweepMs: Infinity });
        await lendBackend(attached, cache, 'a bottle');
        const { channel, prefix } = /** @type {any} */ (cache.serve(OWNS_NAMES.d3d9));
        return {
            link: attached.link,
            cache: { root: /** @type {any} */ (cache.join()).shared.root, prefix,
                at: channel.byteOffset, length: channel.byteLength },
            beforeGrowth: ()=>{},
            settle: ()=>sleep(2),
            given: async()=>(await saw()).seen,
            async end(){
                attached.over = true;
                await thread.terminate();
                cache.close();
            },
        };
    },
};

/** @param {number} seed @param {4 | 8} entryBytes @param {typeof READERS[string]} readerOf */
async function play(seed, entryBytes, readerOf){
    const below = numbers(seed);
    const over = await lendingOver(PAGE, -1, 1, ROOM);
    const { run } = over;
    const look = contents(seed);
    const reader = await readerOf(over, look);

    /** The memory as the program has it: a guest address is its place. */
    let length = run.memory.buffer.byteLength;
    /** What the program took of it last and has not used yet. */
    let next = 0;
    let end = 0;
    /** @param {number} address @param {number} bytes */
    const bytesAt = (address, bytes)=>new Uint8Array(
        bufferReaching(run.memory, address + bytes), address, bytes);
    const guest = withPointers({ readMemory: bytesAt,
        writeMemory: (/** @type {number} */ address, /** @type {Uint8Array} */ bytes)=>
            bytesAt(address, bytes.length).set(bytes) }, entryBytes);
    // Every frame where its address says: a delta of none.
    const frames = run.place(FRAMES * entryBytes);
    bytesAt(frames, FRAMES * entryBytes).fill(0);
    const table = { frames, entryBytes, frameCount: FRAMES };

    const { places, ...rings } = placeRings(run, { calls: 1 << 18, replies: 1 << 16 });
    const { at, slots, stash } = over.lending;
    reader.link.tell('graphics', 'root', [{ api: 'd3d9', options: { pointerSize: entryBytes },
        places, memory: { at: 0, length }, lending: { at, slots, stash, ...table, base: 0 },
        cache: reader.cache ?? null }]);
    /** @type {string[]} */
    const said = [];
    const sender = createSender({ rings, run, framesAhead: 100,
        on: { divergence: (api, detail)=>said.push(`${api}: ${detail}`),
            failed: message=>said.push(message) },
        lending: { lending: over.lending, identity: run.identity, ...table } });
    /** @type {any[]} */
    const counts = [];
    sender.hearCounts(heard=>counts.push(heard));

    let growths = 0;
    const grow = ()=>{
        reader.beforeGrowth();
        for (next = run.place(TAKEN); run.memory.buffer.byteLength === length;)
        {
            next = run.place(TAKEN);
        }
        end = next + TAKEN;
        length = run.memory.buffer.byteLength;
        growths++;
        sender.grew(0, length);
    };
    /** Room in what was taken last; none left, the memory grows, in the middle of a record. */
    const allocate = (/** @type {number} */ bytes)=>{
        const whole = bytes + 0xff & ~0xff;
        if (next + whole > end)
        {
            grow();
        }
        next += whole;
        return next - whole;
    };
    /** @type {any} */
    const made = {};
    assert.equal(recordedDirect3D(createDirect3D9, { ...deviceRooms(), guest: guest.guest,
        holdPages: ()=>({ lend: -1 }), watchWrites: null, countsInGuest: true, allocate },
    sender).CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, made),
    D3D_OK);
    const { device } = made;
    /** The next thing made lies in the last bytes of it. */
    const toTheEnd = (/** @type {number} */ bytes)=>{
        next = Math.max(next, end - (bytes + 0xff & ~0xff));
    };

    let buffers = 0;
    /** @type {number[]} */
    const blocks = [];
    /** @type {Record<string, () => unknown>} */
    const steps = {
        grow,
        buffer(){
            const size = VERTICES * STRIDE;
            below(2) === 0 && toTheEnd(size);
            assert.equal(device.CreateVertexBuffer(size, 0, FVF, D3DPOOL.MANAGED, made), D3D_OK);
            const { buffer } = made;
            assert.equal(buffer.Lock(0, 0, made, 0), D3D_OK);
            guest.guest.setBytes(made.pBits, look[buffers++]);
            assert.equal(buffer.Unlock(), D3D_OK);
            device.BeginScene();
            device.SetFVF(FVF);
            device.SetStreamSource(0, buffer, 0, STRIDE);
            assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK);
            device.EndScene();
        },
        count(){
            below(2) === 0 && toTheEnd(QUERY.SIZE);
            const block = allocate(QUERY.SIZE);
            // As the seam numbers a measurement whose count the played side writes.
            guest.guest.set32(block + QUERY.STATE, 1 << COUNT_STATE.SHIFT | COUNT_STATE.WRITTEN);
            assert.equal(device.CreateQuery(D3DQUERYTYPE.OCCLUSION, made), D3D_OK);
            const { query } = made;
            query.countInto(block, 1);
            device.BeginScene();
            query.Issue(D3DISSUE.BEGIN);
            device.Clear(0, null, D3DCLEAR.TARGET, 0xff000000, 1, 0);
            query.Issue(D3DISSUE.END);
            device.EndScene();
            blocks.push(block);
        },
        present: ()=>void device.Present(),
        // The played side catches up with all of it; between these it is growths behind.
        settle: ()=>reader.settle(),
    };
    const often = ['grow', 'grow', 'buffer', 'buffer', 'buffer', 'count', 'count', 'present',
        'present', 'settle'];
    try
    {
        for (let step = 0; step < STEPS; step++)
        {
            assert.deepEqual(said, [], `seed ${seed}`);
            await steps[often[below(often.length)]]();
        }
        device.Present();
        const limit = performance.now() + DEADLINE_MS;
        const late = ()=>`seed ${seed}: ${blocks.map(block=>
            guest.guest.u32(block + QUERY.STATE))}; ${said}`;
        const back = 1 << COUNT_STATE.SHIFT | COUNT_STATE.BACK;
        // Counted from here: a reading that stands never answers, and fails by its deadline.
        for (let missing = true; missing;)
        {
            assert.ok(performance.now() < limit, `not all of it was read: ${late()}`);
            await reader.settle();
            const given = await reader.given();
            missing = given.slice(0, buffers).includes(false)
                || blocks.some(block=>guest.guest.u32(block + QUERY.STATE) !== back);
        }
        assert.deepEqual(said, []);
        assert.deepEqual(counts, [], 'no count sent beside its block');
        return { growths, blocks: blocks.length, buffers };
    }
    finally
    {
        sender.close();
        await reader.end();
        run.close();
    }
}

for (const [where, readerOf] of Object.entries(READERS))
{
    for (const entryBytes of /** @type {(4 | 8)[]} */ ([4, 8]))
    {
        test(`memory grown among a root's batches is read as each was sent, ${entryBytes * 8}-bit,`
            + ` the reader ${where}`, { timeout: 300_000 }, async()=>{
            const met = { growths: 0, blocks: 0, buffers: 0 };
            for (let seed = 1; seed <= SEEDS; seed++)
            {
                const one = await play(seed, entryBytes, readerOf);
                met.growths += one.growths;
                met.blocks += one.blocks;
                met.buffers += one.buffers;
            }
            assert.ok(met.growths > SEEDS * 5 && met.blocks > SEEDS * 5
                && met.buffers > SEEDS * 5, JSON.stringify(met));
        });
    }
}

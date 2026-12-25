/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The program's memory grown among a root's batches (`KIND.GREW`): seeded programs of a
 * Direct3D 9 device that make buffers and occlusion counts in what the memory just gained, for
 * frame tables of both widths. The graphics thread's handle of the memory ends where it did
 * before each growth, as after another thread's, and it is told of none but in the ring: every
 * buffer reaches the GPU as it was written, and every count lands in its query's block.
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { bufferReaching, openMemory } from '@bottlify/cellar';
import { deviceRooms, freshSpace } from '../../cache/testing.fixture.js';
import { withPointers } from '../../memory/pointers.fixture.js';
import { seenAsNow } from '../../../system/memory-reach.fixture.js';
import { bringDrawingApis } from '../api-code.fixture.js';
import { D3DCLEAR, D3DFMT, D3DPOOL, D3DPT, D3DSWAPEFFECT, D3D_OK } from '../d3d8/constants.js';
import { D3DISSUE, D3DQUERYTYPE, createDirect3D9 } from '../d3d9/device.js';
import { COUNT_STATE, QUERY } from '../seam/block.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { createSender } from './channel.js';
import { recordedDirect3D } from './direct3d.js';
import { lendingOver } from './lending.fixture.js';
import { placeRings } from './ring.js';
import { linkedGraphics } from './worker.fixture.js';
import { serveGraphics } from './worker.js';

await bringDrawingApis();

const SEEDS = 12;
const STEPS = 60;
const PAGE = 65536;
/** The frames the table names: more than the memory comes to. */
const FRAMES = 2048;
/** Room for all a program takes: the run's memory begins small and grows as it does. */
const ROOM = 96 << 20;
const VERTICES = 3;
const STRIDE = 20;
const FVF = 0x004 | 0x040;

/** @type {(() => unknown)[]} */
const closing = [];
after(()=>Promise.all(closing.map(close=>close())));

const settle = async(turns = 20)=>{
    for (let turn = 0; turn < turns; turn++)
    {
        await new Promise(resolve=>setImmediate(resolve));
    }
};

/** @param {number} seed @param {4 | 8} entryBytes */
async function play(seed, entryBytes){
    let state = seed * 7919;
    const below = (/** @type {number} */ n)=>{
        state = Math.imul(state, 1664525) + 1013904223 >>> 0;
        return Math.floor(state / 2 ** 32 * n);
    };
    const gpu = createFakeDevice({ occlusionSamples: index=>17 + index });
    Object.assign(gpu.device, { queue: gpu.queue });
    const over = await lendingOver(PAGE, -1, 1, ROOM);
    const { run } = over;
    const theirs = structuredClone(run.memory);
    const linking = linkedGraphics({ ...over, borrowing: openMemory(theirs) });
    closing.push(()=>linking.close());
    const served = serveGraphics({ postMessage: ()=>{} }, { hold: freshSpace('grown').hold,
        run: linking.run, handlers: linking.handlers,
        gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
            requestDevice: async()=>gpu.device }) } });
    linking.shows.tell('graphics', 'open', [{ frames: 'none' }]);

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
    linking.shows.tell('graphics', 'root', [{ api: 'd3d9', options: { pointerSize: entryBytes },
        places, memory: { at: 0, length }, lending: { at, slots, stash, ...table, base: 0 } }]);
    /** @type {string[]} */
    const said = [];
    const sender = createSender({ rings, framesAhead: 100,
        on: { divergence: (api, detail)=>said.push(`${api}: ${detail}`),
            failed: message=>said.push(message) },
        lending: { lending: over.lending, identity: run.identity, ...table } });
    closing.push(()=>sender.close());
    /** @type {any[]} */
    const counts = [];
    sender.hearCounts(heard=>counts.push(heard));

    let growths = 0;
    const grow = ()=>{
        seenAsNow(theirs);
        const bytes = (1 + below(3)) * PAGE;
        next = run.place(bytes);
        end = next + bytes;
        const now = run.memory.buffer.byteLength;
        if (now > length)
        {
            length = now;
            growths++;
            sender.grew(0, length);
        }
    };
    /** Room in what was taken last; none left, the memory grows, in the middle of a record. */
    const allocate = (/** @type {number} */ bytes)=>{
        const whole = bytes + 0xff & ~0xff;
        if (next + whole > end)
        {
            grow();
        }
        assert.ok(next + whole <= end);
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

    /** @type {Uint8Array[]} */
    const written = [];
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
            const bytes = new Uint8Array(new Float32Array(size / 4)
                .map(()=>1 + below(1 << 20)).buffer);
            guest.guest.setBytes(made.pBits, bytes);
            written.push(bytes);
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
        settle: ()=>settle(),
    };
    const often = ['grow', 'grow', 'buffer', 'buffer', 'buffer', 'count', 'count', 'present',
        'present', 'settle'];
    for (let step = 0; step < STEPS; step++)
    {
        assert.deepEqual(said, [], `seed ${seed}`);
        await steps[often[below(often.length)]]();
    }
    device.Present();
    await device.idle();
    await settle(60);
    assert.deepEqual(said, [], `seed ${seed}`);
    const landed = blocks.map(block=>guest.guest.u32(block + QUERY.STATE));
    assert.deepEqual(landed, blocks.map(()=>1 << COUNT_STATE.SHIFT | COUNT_STATE.BACK),
        'every count in its block');
    assert.deepEqual(counts, [], 'and none sent beside it');
    const sent = gpu.of('writeBuffer').map(({ bytes })=>Buffer.from(bytes));
    written.forEach((bytes, number)=>assert.ok(sent.some(one=>one.includes(Buffer.from(bytes))),
        `buffer ${number} of ${written.length} as it was written`));
    assert.deepEqual(gpu.errors, []);
    sender.close();
    await settle();
    served.close();
    await linking.close();
    return { growths, blocks: blocks.length, buffers: written.length };
}

for (const entryBytes of /** @type {(4 | 8)[]} */ ([4, 8]))
{
    test(`memory grown among a root's batches is read as each was sent, ${entryBytes * 8}-bit`,
        { timeout: 120_000 }, async()=>{
            const met = { growths: 0, blocks: 0, buffers: 0 };
            for (let seed = 1; seed <= SEEDS; seed++)
            {
                const one = await play(seed, entryBytes);
                met.growths += one.growths;
                met.blocks += one.blocks;
                met.buffers += one.buffers;
            }
            assert.ok(met.growths > SEEDS * 5 && met.blocks > SEEDS * 5
                && met.buffers > SEEDS * 5, JSON.stringify(met));
        });
}

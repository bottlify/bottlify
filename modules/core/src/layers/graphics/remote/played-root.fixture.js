/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Roots of a graphics worker served on this thread over the fake GPU, their program's memory in a
 * run of their own: what `worker.test.js` and `asks-by-command.test.js` play.
 */

import { after } from 'node:test';
import assert from 'node:assert/strict';
import { roomy } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { serveGraphics as serve } from './worker.js';
import { createSender } from './channel.js';
import { linkedGraphics } from './worker.fixture.js';
import { bringDrawingApis } from '../api-code.fixture.js';
import { CALLS_BYTES, REPLIES_BYTES, createRingMemory } from './ring.js';
import { recordedDirect3D } from './direct3d.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { D3DCLEAR, D3DFMT, D3DSWAPEFFECT, D3D_OK } from '../d3d8/constants.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { lendingOver } from './lending.fixture.js';
import { createLendingMemory, lendingBytes } from '@bottlify/cellar';
import { portOver } from '../../memory/pointers.fixture.js';

await bringDrawingApis();

/** Where a root served here holds its memory: a real cache of this thread's. */
export const roomyHold = roomy.api.space('worker-rooms').hold;

/** Room asked for and not waited for: -1 where there is none. */
export const NO_WAIT = Object.freeze({ wait: false });

/**
 * The run's memory the roots here lend from, the program's RAM in it: a guest
 * address is a place of the run's memory, as through a frame table of no moves.
 */
export const lent = await lendingOver(1 << 20, -1, 3);
/**
 * Standalone test roots use the replay entry points. The real worker
 * tests in process-worker.itest.js run the full attach and open sequence.
 * @param {any} scope @param {Parameters<typeof serve>[1]} deps
 */
export function serveGraphics(scope, deps){
    const served = serve(scope, deps);
    scope.onmessage = (/** @type {{ data: any }} */ { data })=>data.type === 'open'
        ? served.open(data) : served.root(data);
    return served;
}

/** The run's memory as a root is handed it, from its first byte. */
export const runBytes = new Uint8Array(lent.run.memory.buffer);
/** The program's memory, a guest address the place of the run's memory it names. */
export const programMemory = ()=>portOver(runBytes);
let heap = lent.ram.byteOffset;
/** The program's memory as new, once no root has any of it. */
export const emptied = ()=>{
    runBytes.fill(0, lent.ram.byteOffset, heap);
    heap = lent.ram.byteOffset;
};
/** What a recorded root is given: the rooms, the program's memory in the run and its holds. */
export const recording = ()=>({ ...deviceRooms(), guest: programMemory(),
    holdPages: ()=>({ lend: -1 }),
    watchWrites: null,
    allocate: (/** @type {number} */ bytes)=>{
        const at = heap;
        heap += (bytes + 0xff) & ~0xff;
        return at;
    } });
/** The run's part this thread joined, for the worker's borrowers. */
export const joined = Promise.resolve(lent.borrowing);
/** A small lending of a root's own in the run (`placeLending`'s, with less stash). */
export const rootLending = ()=>createLendingMemory({ memory: lent.run.memory,
    at: lent.run.place(lendingBytes({ slots: 256, stash: 1 << 20 })), slots: 256,
    stash: 1 << 20 });

/**
 * Every link `linked` made and every root `rootOn` made: closed when the file's tests end,
 * whatever a test that failed left open, as a link's serve and a ring's wait keep the
 * process alive.
 *
 * @type {Set<{ close: () => void | Promise<void> }>}
 */
export const open = new Set();
after(()=>Promise.all([...open].map(async one=>{
    try
    {
        await one.close();
    }
    catch (e){
        // A root whose thread a test said gone is its repair's, not its own, to close.
        if (/** @type {any} */ (e)?.name !== 'Fenced')
        {
            throw e;
        }
    }
})));

export const linked = (over = lent)=>{
    const linking = linkedGraphics(over);
    open.add(linking);
    return linking;
};

let rootsMade = 0;
/** The next root's number, as the program's thread numbers them. */
export const nextRoot = ()=>++rootsMade;

/**
 * A root made through a way in -- the worker's own messages, or a client's
 * port -- over rings of its own, and the sender that records for it.
 *
 * @param {(data: any) => void} send @param {Record<string, any>} data
 * @param {import('./channel.js').SenderEvents} [on]
 */
export function rootOn(send, data, on = {}){
    const rings = { calls: createRingMemory({ capacity: CALLS_BYTES, align: 8 }),
        replies: createRingMemory({ capacity: REPLIES_BYTES, align: 8 }) };
    // Every root lends what it hands over: from the run here, unless the test names its own.
    const lending = data.lending ?? { lending: rootLending(), frames: -1 };
    const memory = data.memory ?? runBytes;
    send({ ...data, type: 'root', id: nextRoot(), rings, memory, lending });
    const sender = createSender({ rings, on, framesAhead: 100,
        lending: { lending: lending.lending, identity: lent.run.identity,
            ramAt: data.lending ? memory.byteOffset : 0, ramBytes: memory.length,
            frames: lending.frames } });
    open.add(sender);
    return sender;
}

/**
 * A worker over the fake GPU, opened, counting its frames: every message it posted kept,
 * and every frame it told on the run's link (`told`).
 *
 * @param {ReturnType<typeof createFakeDevice>} [gpu]
 * @param {import('../../cache/scratch.js').Hold} [hold]
 * @param {typeof lent} [over]  the run it serves
 */
export async function openedWorker(gpu = createFakeDevice(), hold = roomyHold, over = lent,
    frames = 'count', rustParts = undefined)
{
    Object.assign(gpu.device, { queue: gpu.queue });
    /** @type {any[]} */
    const posted = [];
    /** @type {any} */
    const scope = { postMessage: (/** @type {any} */ message)=>posted.push(message),
        onmessage: null };
    const linking = linked(over);
    const served = serveGraphics(scope, { hold, run: linking.run, rustParts,
        handlers: linking.handlers,
        gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
            requestDevice: async()=>gpu.device }) },
        canvas: (width, height)=>Object.assign(gpu.canvas, { width, height,
            transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
    });
    scope.onmessage({ data: { type: 'open', frames } });
    await settle();
    return { gpu, scope, posted, told: linking.told, served, linking };
}

/**
 * A device of a recorded root, and a frame of it: cleared and presented.
 *
 * @param {ReturnType<typeof createSender>} sender @param {any} [services]
 * @param {number} [flags]  the behaviour CreateDevice is asked for
 * @param {object} [asked]  of its parameters, those to have otherwise
 */
export const deviceOn = (sender, services = {}, flags = 0, asked = {})=>{
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(recordedDirect3D(createDirect3D9, { ...recording(), ...services },
        sender).CreateDevice({
        swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: 8,
        backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8, ...asked }, out, flags), D3D_OK);
    const device = out.device;
    return {
        device,
        frame(){
            device.BeginScene();
            device.Clear(0, null, D3DCLEAR.TARGET, 0xff000000, 1, 0);
            device.EndScene();
            return device.Present();
        },
    };
};

/** Turns of the event loop, for what crosses ports and settles in promises. */
export const settle = async(turns = 20)=>{
    for (let turn = 0; turn < turns; turn++)
    {
        await new Promise(resolve=>setImmediate(resolve));
    }
};

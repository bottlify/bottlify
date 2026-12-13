/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceRooms, roomy } from '../../cache/testing.fixture.js';

/** Where a root served here holds its memory: a real cache of this thread's. */
const roomyHold = roomy.api.space('worker-rooms').hold;
import { GRAPHICS_LINK, serveGraphics } from './worker.js';
import { createSender, sharedNow } from './channel.js';
import { SHOWN_BYTES, openShown } from './shown.js';
import { CALLS_BYTES, REPLIES_BYTES, createRingMemory, placeRing } from './ring.js';
import { recordedDirect3D } from './direct3d.js';
import { D3DISSUE, D3DQUERYTYPE, createDirect3D9 } from '../d3d9/device.js';
import { COUNT_STATE, QUERY } from '../seam/block.js';
import { D3DCLEAR, D3DFMT, D3DPT, D3DSWAPEFFECT, D3D_OK } from '../d3d8/constants.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.js';
import { lendingOver } from './lending.fixture.js';
import { placeLending } from './lending.js';
import { createLendingMemory, createLinkMemory, lendingBytes, linkBytes, openLink }
    from '@bottlify/cellar';
import { portOver } from '../../memory/pointers.fixture.js';

/**
 * The run's memory the roots here lend from, the program's RAM in it: a guest
 * address is a place of the run's memory, as through a frame table of no moves.
 */
const lent = await lendingOver(1 << 20, -1, 3);
/** The run's memory as a root is handed it, from its first byte. */
const runBytes = new Uint8Array(lent.run.memory.buffer);
/** The program's memory, a guest address the place of the run's memory it names. */
const programMemory = ()=>portOver(runBytes);
let heap = lent.ram.byteOffset;
/** What a recorded root is given: the rooms, the program's memory in the run and its holds. */
const recording = ()=>({ ...deviceRooms(), guest: programMemory(), holdPages: ()=>({ lend: -1 }),
    allocate: (/** @type {number} */ bytes)=>{
        const at = heap;
        heap += (bytes + 0xff) & ~0xff;
        return at;
    } });
/** The run's part this thread joined, for the worker's borrowers. */
const joined = Promise.resolve(lent.borrowing);
/** A small lending of a root's own in the run (`placeLending`'s, with less stash). */
const rootLending = ()=>createLendingMemory({ memory: lent.run.memory,
    at: lent.run.place(lendingBytes({ slots: 256, stash: 1 << 20 })), slots: 256,
    stash: 1 << 20 });

/**
 * Every link `linked` made and every root `rootOn` made: closed when the file's tests end,
 * whatever a test that failed left open, as a link's serve and a ring's wait keep the
 * process alive.
 *
 * @type {Set<{ close: () => void }>}
 */
const open = new Set();
after(()=>open.forEach(one=>{
    try
    {
        one.close();
    }
    catch (e){
        // A root whose thread a test said gone is its repair's, not its own, to close.
        if (/** @type {any} */ (e)?.name !== 'Fenced')
        {
            throw e;
        }
    }
}));

/** The link's shape here: small, as a test's frames are. */
const LINK_SHAPE = { capacity: 64 << 10, stash: 4 << 10 };

/**
 * The run's link between a worker served here and the thread that shows its frames, both
 * sides on this thread, in the run's memory: `run` is the worker's part of the run with its
 * side (`parent`) and `handlers` what the worker fills; `told` keeps every frame and loss the
 * worker told, as a message would have carried it; `showing` tells the worker where frames are said
 * taken (`shown.js`) and answers the call that says one taken.
 */
const linked = ()=>{
    const at = lent.run.place(linkBytes(LINK_SHAPE));
    const ends = createLinkMemory({ ...LINK_SHAPE, memory: lent.run.memory, at });
    /** @type {any[]} */
    const told = [];
    let format = '';
    const display = {
        /** @param {string} name */
        format: name=>{
            format = name;
        },
        /** @param {number[]} args */
        frame: (...args)=>{
            const [frameIndex, source, place, bytesPerRow, width, height, dropped, serial,
                sentAt, waitedMs, count, ms, maxMs, early] = args;
            const whose = source < 0 ? undefined : source;
            told.push(place < 0 ? { type: 'frame', frameIndex, source: whose } : { type: 'frame',
                pixels: new Uint8Array(lent.run.memory.buffer, place, bytesPerRow * height),
                bytesPerRow, width, height, frameIndex, format, dropped, source: whose, serial,
                sentAt, waitedMs, back: { count, ms, maxMs, early } });
        },
        /** @param {string} reason @param {string} message @param {string[]} recent */
        lost: (reason, message, recent)=>told.push({ type: 'lost', reason, message, recent }),
        /** @param {string} message @param {number} seen */
        refused: (message, seen)=>told.push({ type: 'refused', message, seen }),
        /** @param {string} message */
        unshown: message=>told.push({ type: 'unshown', message }),
    };
    const shows = openLink(ends.a, { display });
    shows.serve().catch(()=>{});
    open.add(shows);
    /** @type {Record<string, any>} */
    const handlers = {};
    const parent = openLink(ends.b, handlers, GRAPHICS_LINK);
    return {
        told,
        handlers,
        shows,
        run: Promise.resolve(Object.assign(Object.create(lent.borrowing), { parent })),
        showing(){
            const place = lent.run.place(SHOWN_BYTES);
            const shown = openShown(/** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (
                lent.run.memory.buffer)), place, true);
            shows.tell('graphics', 'showing', [place]);
            return (/** @type {number} */ serial, when = sharedNow())=>shown.show(serial, when);
        },
        close(){
            shows.close();
        },
    };
};

/** The roots made here, numbered as the program's thread numbers them. */
let rootsMade = 0;

/**
 * A root made through a way in -- the worker's own messages, or a client's
 * port -- over rings of its own, and the sender that records for it.
 *
 * @param {(data: any) => void} send @param {Record<string, any>} data
 */
function rootOn(send, data){
    const rings = { calls: createRingMemory({ capacity: CALLS_BYTES }),
        replies: createRingMemory({ capacity: REPLIES_BYTES }) };
    const id = ++rootsMade;
    // Every root lends what it hands over: from the run here, unless the test names its own.
    const lending = data.lending ?? { lending: rootLending(), frames: -1 };
    const memory = data.memory ?? runBytes;
    send({ ...data, type: 'root', id, rings, memory, lending });
    const sender = Object.assign(createSender({ rings, framesAhead: 100,
        lending: { lending: lending.lending, identity: lent.run.identity,
            ramAt: data.lending ? memory.byteOffset : 0, ramBytes: memory.length,
            frames: lending.frames } }), { id });
    open.add(sender);
    return sender;
}

/**
 * A worker over the fake GPU, opened, counting its frames: every message it posted kept,
 * and every frame it told on the run's link (`told`).
 */
async function openedWorker(){
    const gpu = createFakeDevice();
    Object.assign(gpu.device, { queue: gpu.queue });
    /** @type {any[]} */
    const posted = [];
    /** @type {any} */
    const scope = { postMessage: (/** @type {any} */ message)=>posted.push(message),
        onmessage: null };
    const linking = linked();
    const served = serveGraphics(scope, { hold: roomyHold, run: linking.run,
        handlers: linking.handlers,
        gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
            requestDevice: async()=>gpu.device }) },
        canvas: (width, height)=>Object.assign(gpu.canvas, { width, height,
            transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
    });
    scope.onmessage({ data: { type: 'open', frames: 'count' } });
    await settle();
    return { gpu, scope, posted, told: linking.told, served, linking };
}

/**
 * A device of a recorded root, and a frame of it: cleared and presented.
 *
 * @param {ReturnType<typeof createSender>} sender @param {any} [services]
 */
const deviceOn = (sender, services = {})=>{
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(recordedDirect3D(createDirect3D9, { ...recording(), ...services },
        sender).CreateDevice({
        swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: 8,
        backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out), D3D_OK);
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
const settle = async(turns = 20)=>{
    for (let turn = 0; turn < turns; turn++)
    {
        await new Promise(resolve=>setImmediate(resolve));
    }
};


test('a root whose rings were placed in the run\'s memory gives them back when it ends', async()=>{
    const { run, borrowing } = await lendingOver();
    /** @type {any} */
    const scope = { postMessage: ()=>{}, onmessage: null };
    serveGraphics(scope, { hold: roomyHold, run: Promise.resolve(borrowing),
        gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
            requestDevice: async()=>createFakeDevice().device }) } });
    scope.onmessage({ data: { type: 'open', frames: 'none' } });
    await settle();
    const used = ()=>run.figures().places.small.used + run.figures().places.runBytes;
    const before = used();
    const rings = { calls: placeRing(run, CALLS_BYTES), replies: placeRing(run, REPLIES_BYTES) };
    scope.onmessage({ data: { type: 'root', id: ++rootsMade, api: 'd3d9', options: {}, rings,
        places: [rings.calls.control.byteOffset, rings.replies.control.byteOffset],
        memory: new Uint8Array(run.memory.buffer),
        lending: { lending: placeLending(run), frames: -1 } } });
    await settle();
    assert.ok(used() > before);
    createSender({ rings }).close();
    await settle();
    assert.equal(used(), before, 'both ranges are the run\'s again');
});

test('the worker sends one frame at a time, the newest, and counts those replaced unsent',
    async()=>{
        const gpu = createFakeDevice();
        // As a device a browser hands out carries its queue.
        Object.assign(gpu.device, { queue: gpu.queue });
        /** @type {any[]} */
        const posted = [];
        /** @type {any} */
        const scope = { postMessage: (/** @type {any} */ message)=>posted.push(message),
            onmessage: null };
        const linking = linked();
        const served = serveGraphics(scope, { hold: roomyHold, run: linking.run,
            handlers: linking.handlers,
            gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
                requestDevice: async()=>gpu.device }) },
            canvas: (width, height)=>Object.assign(gpu.canvas, { width, height,
                transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
        });
        scope.onmessage({ data: { type: 'open', frames: 'bitmap' } });
        await settle();
        const take = linking.showing();
        const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
        const d3d = recordedDirect3D(createDirect3D9, recording(), sender);
        /** @type {{ device?: any }} */
        const out = {};
        assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
        D3D_OK);
        const frames = ()=>posted.filter(message=>message.type === 'frame');
        try
        {
            for (let frame = 0; frame < 3; frame++)
            {
                out.device.BeginScene();
                out.device.Clear(0, null, D3DCLEAR.TARGET, 0xff000000 + frame, 1, 0);
                out.device.EndScene();
                await out.device.Present();
                await out.device.idle();
                await settle();
            }
            assert.equal(frames().length, 1, 'one sent while it is not yet shown');
            const [first] = frames();
            assert.equal(first.serial, 1, 'numbered, for its answer to name');
            assert.equal(typeof first.sentAt, 'number', 'it says when it went');
            assert.ok(first.waitedMs >= 0 && first.waitedMs <= sharedNow() - first.sentAt + 1e3);
            assert.deepEqual(first.back, { count: 0, ms: 0, maxMs: 0, early: 0 }, 'none taken yet');
            take(first.serial, sharedNow() - 5);
            await settle();
            assert.equal(frames().length, 2, 'the next once it was');
            assert.equal(frames()[1].frameIndex > frames()[0].frameIndex + 1, true,
                'the newest of those presented meanwhile');
            assert.equal(frames()[1].dropped, 1, 'the one it replaced counted');
            assert.equal(frames()[1].back.count, 1, 'the taking timed on its way back');
            assert.ok(frames()[1].back.ms >= 5 && frames()[1].back.maxMs === frames()[1].back.ms);
            take(frames()[1].serial);
            await settle();
            assert.equal(frames().length, 2, 'and nothing more until another is presented');
        }
        finally
        {
            sender.close();
            served.close();
            linking.close();
        }
    });

/**
 * A worker sending its frames as pictures, and a Direct3D 9 device that
 * presents to it: `present` draws one frame, presents it and lets it play.
 */
async function presentingWorker(){
    const gpu = createFakeDevice();
    Object.assign(gpu.device, { queue: gpu.queue });
    /** @type {any[]} */
    const posted = [];
    /** @type {any} */
    const scope = { postMessage: (/** @type {any} */ message)=>posted.push(message),
        onmessage: null };
    const linking = linked();
    const served = serveGraphics(scope, { hold: roomyHold, run: linking.run,
        handlers: linking.handlers,
        gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
            requestDevice: async()=>gpu.device }) },
        canvas: (width, height)=>Object.assign(gpu.canvas, { width, height,
            transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
    });
    scope.onmessage({ data: { type: 'open', frames: 'bitmap' } });
    await settle();
    const take = linking.showing();
    const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
    const d3d = recordedDirect3D(createDirect3D9, recording(), sender);
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
    D3D_OK);
    let drawn = 0;
    return {
        scope,
        take,
        frames: ()=>posted.filter(message=>message.type === 'frame'),
        present: async()=>{
            out.device.BeginScene();
            out.device.Clear(0, null, D3DCLEAR.TARGET, 0xff000000 + drawn++, 1, 0);
            out.device.EndScene();
            await out.device.Present();
            await out.device.idle();
            await settle();
        },
        close: ()=>{
            sender.close();
            served.close();
            linking.close();
        },
    };
}

test('a frame said taken lets the newest presented meanwhile go, at once and with no present',
    async()=>{
        const worker = await presentingWorker();
        try
        {
            await worker.present();
            await worker.present();
            assert.equal(worker.frames().length, 1, 'none while the one sent is not taken');
            worker.take(1);
            await settle();
            assert.equal(worker.frames().length, 2, 'the bell lets the next go');
            const second = worker.frames()[1];
            assert.equal(second.serial, 2);
            assert.equal(second.dropped, 0, 'the one presented meanwhile');
            assert.equal(second.back.count, 1, 'its taking timed');
            await worker.present();
            assert.equal(worker.frames().length, 2, 'none while the second is not taken');
            worker.take(2);
            await worker.present();
            assert.equal(worker.frames().length, 3, 'a present after the taking sends its own');
        }
        finally
        {
            worker.close();
        }
    });

test('frames go one at a time, each as soon as the one before was taken', async()=>{
    // Seeded schedules of presents and of the showing thread taking the frame
    // in flight: no frame goes while the one before is untaken, and a frame
    // presented meanwhile goes once it is.
    /** @param {number} seed */
    const seeded = seed=>{
        let state = seed;
        /** @param {number} n */
        return n=>{
            state ^= state << 13;
            state ^= state >>> 17;
            state ^= state << 5;
            return (state >>> 0) % n;
        };
    };
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8])
    {
        const below = seeded(seed);
        const worker = await presentingWorker();
        /** The serial of the last frame the showing thread took. */
        let taken = 0;
        /** Whether a frame was presented since the last one sent. */
        let fresh = false;
        try
        {
            for (let step = 0; step < 40; step++)
            {
                const sentBefore = worker.frames().length;
                if (below(2) === 0)
                {
                    await worker.present();
                    fresh = worker.frames().length === sentBefore;
                    if (taken === sentBefore)
                    {
                        assert.equal(worker.frames().length, sentBefore + 1,
                            `seed ${seed}, step ${step}: a present with every frame taken sends`);
                    }
                }
                else if (taken < sentBefore)
                {
                    taken = worker.frames()[taken].serial;
                    worker.take(taken);
                    await settle();
                    assert.equal(worker.frames().length, sentBefore + (fresh ? 1 : 0),
                        `seed ${seed}, step ${step}: the frame waiting goes once it is taken`);
                    fresh = false;
                }
                const sent = worker.frames();
                assert.ok(sent.length <= taken + 1,
                    `seed ${seed}, step ${step}: a frame went before the last was taken`);
                sent.forEach((frame, index)=>assert.equal(frame.serial, index + 1));
            }
        }
        finally
        {
            worker.close();
        }
    }
});

test('counting, the worker says every frame presented, without its picture', async()=>{
    // A run on a device that draws nothing measures the engine alone; its
    // frame rate is the program's presents, which a kept picture would hide.
    const gpu = createFakeDevice();
    Object.assign(gpu.device, { queue: gpu.queue });
    /** @type {any[]} */
    const posted = [];
    /** @type {any} */
    const scope = { postMessage: (/** @type {any} */ message)=>posted.push(message),
        onmessage: null };
    const linking = linked();
    serveGraphics(scope, { hold: roomyHold, run: linking.run, handlers: linking.handlers,
        gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
            requestDevice: async()=>gpu.device }) },
        canvas: ()=>{
            throw new Error('a counted frame needs no canvas');
        },
    });
    scope.onmessage({ data: { type: 'open', frames: 'count' } });
    await settle();
    const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {},
        source: 7 });
    const d3d = recordedDirect3D(createDirect3D9, recording(), sender);
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
    D3D_OK);
    try
    {
        for (let frame = 0; frame < 3; frame++)
        {
            out.device.BeginScene();
            out.device.Clear(0, null, D3DCLEAR.TARGET, 0xff000000 + frame, 1, 0);
            out.device.EndScene();
            await out.device.Present();
            await out.device.idle();
            await settle();
        }
        assert.deepEqual(posted.filter(message=>message.type === 'frame'), [],
            'none crosses by message');
        const frames = linking.told;
        assert.equal(frames.length, 3, 'every frame told on the run\'s link, none waiting');
        assert.deepEqual(frames.map(message=>Object.keys(message).sort()),
            Array(3).fill(['frameIndex', 'source', 'type']), 'and no picture with any');
        assert.equal(frames[2].frameIndex > frames[0].frameIndex, true);
        assert.equal(frames[0].source, 7, 'whose it is');
    }
    finally
    {
        sender.close();
        linking.close();
    }
});

/**
 * The run's cache on a keeper's thread (`KEEPER`) lending the worker behind
 * `scope` its backend's names, as the run's thread does: a frame read back
 * is held under them. `under` answers what is held there now.
 *
 * @param {any} scope
 */
async function lentKeeper(scope){
    const { Worker } = await import('node:worker_threads');
    const keeper = new Worker(KEEPER, { eval: true, workerData: {
        runCache: new URL('../../../process/run-cache.js', import.meta.url).href,
        connect: new URL('./connect.js', import.meta.url).href, memory: lent.run.memory } });
    /** @type {((data: any) => void) | null} */
    let answered = null;
    await new Promise(resolve=>{
        keeper.on('message', data=>{
            if (data.type === 'under')
            {
                answered?.(data.under);
                return;
            }
            scope.onmessage({ data });
            if (data.type === 'backend')
            {
                resolve(undefined);
            }
        });
    });
    return {
        under: ()=>/** @type {Promise<{ bodies: number }>} */ (new Promise(resolve=>{
            answered = resolve;
            keeper.postMessage('under');
        })),
        close: ()=>keeper.terminate(),
    };
}

test('on SwiftShader the worker sends its frames as bytes, asked for pictures or not',
    async()=>{
        const gpu = createFakeDevice();
        Object.assign(gpu.device, { queue: gpu.queue });
        /** @type {any[]} */
        const posted = [];
        /** @type {any} */
        const scope = { postMessage: (/** @type {any} */ message)=>posted.push(message),
            onmessage: null };
        let canvases = 0;
        const linking = linked();
        serveGraphics(scope, { hold: roomyHold, run: linking.run, handlers: linking.handlers,
            gpu: { requestAdapter: async()=>({ features: new Set(),
                info: { vendor: 'google', architecture: 'swiftshader',
                    description: 'SwiftShader Device (Subzero)' },
                requestDevice: async()=>gpu.device }) },
            canvas: (width, height)=>{
                canvases++;
                return Object.assign(gpu.canvas, { width, height,
                    transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) });
            },
        });
        scope.onmessage({ data: { type: 'open', frames: 'bitmap' } });
        await settle();
        const keeper = await lentKeeper(scope);
        const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
        const d3d = recordedDirect3D(createDirect3D9, recording(), sender);
        /** @type {{ device?: any }} */
        const out = {};
        d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out);
        try
        {
            out.device.BeginScene();
            out.device.Clear(0, null, D3DCLEAR.TARGET, 0xff000001, 1, 0);
            out.device.EndScene();
            await out.device.Present();
            await out.device.idle();
            await settle();
            assert.equal(posted.find(message=>message.type === 'frame'), undefined,
                'none posted');
            const [frame] = linking.told;
            assert.ok(frame?.pixels instanceof Uint8Array, 'bytes, told on the run\'s link');
            assert.equal(frame.pixels[0], 1, 'held in the run\'s cache, read there in place');
            assert.equal(canvases, 0, 'no WebGPU canvas made in the worker');
        }
        finally
        {
            sender.close();
            linking.close();
            await keeper.close();
        }
    });

test('told to, the worker sends its frames as bytes from then on', async()=>{
    const gpu = createFakeDevice();
    Object.assign(gpu.device, { queue: gpu.queue });
    /** @type {any[]} */
    const posted = [];
    /** @type {any} */
    const scope = { postMessage: (/** @type {any} */ message)=>posted.push(message),
        onmessage: null };
    const linking = linked();
    const served = serveGraphics(scope, { hold: roomyHold, run: linking.run,
        handlers: linking.handlers,
        gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
            requestDevice: async()=>gpu.device }) },
        canvas: (width, height)=>Object.assign(gpu.canvas, { width, height,
            transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
    });
    scope.onmessage({ data: { type: 'open', frames: 'bitmap' } });
    await settle();
    const take = linking.showing();
    const keeper = await lentKeeper(scope);
    const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
    const d3d = recordedDirect3D(createDirect3D9, recording(), sender);
    /** @type {{ device?: any }} */
    const out = {};
    d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out);
    // A picture is posted, bytes told on the run's link: in the order they went.
    const frames = ()=>[...posted.filter(message=>message.type === 'frame'), ...linking.told];
    const draw = async(/** @type {number} */ colour)=>{
        out.device.BeginScene();
        out.device.Clear(0, null, D3DCLEAR.TARGET, colour, 1, 0);
        out.device.EndScene();
        await out.device.Present();
        await out.device.idle();
        await settle();
    };
    try
    {
        await draw(0xff000001);
        assert.ok(frames()[0].bitmap, 'a picture first');
        linking.shows.tell('graphics', 'frames', ['pixels']);
        await settle();
        take(frames()[0].serial);
        await draw(0xff000002);
        assert.equal(frames().length, 2);
        assert.equal(frames()[1].bitmap, undefined);
        assert.ok(frames()[1].pixels instanceof Uint8Array, 'then bytes');
        assert.equal(frames()[1].width, 8);
        // Read before it is said taken: taken, its memory is the next frame's.
        const second = frames()[1].pixels[0];
        take(frames()[1].serial);
        await draw(0xff000003);
        assert.equal(frames().length, 3);
        assert.deepEqual([second, frames()[2].pixels[0]], [2, 3], 'each frame its own picture');
        assert.equal((await keeper.under()).bodies, 1, 'the frame in flight held');
        take(frames()[2].serial);
        await settle();
        assert.equal((await keeper.under()).bodies, 0, 'taken, their memory let go of');
        const readBacks = gpu.of('createBuffer').filter((/** @type {any} */ call)=>
            (call.descriptor.usage & 1) !== 0);
        assert.equal(readBacks.length, 1, 'frames of one size read back through one buffer');
        assert.equal(posted.filter(message=>message.type === 'frame').length, 1,
            'only the picture posted');
    }
    finally
    {
        sender.close();
        served.close();
        linking.close();
        await keeper.close();
    }
});

test('asked for its diagnostics, the played device answers, and the asker can wait for it',
    async()=>{
        const gpu = createFakeDevice();
        Object.assign(gpu.device, { queue: gpu.queue });
        /** @type {any} */
        const scope = { postMessage: ()=>{}, onmessage: null };
        serveGraphics(scope, { hold: roomyHold, run: joined,
            gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
                requestDevice: async()=>gpu.device }) },
            canvas: (width, height)=>Object.assign(gpu.canvas, { width, height,
                transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
        });
        scope.onmessage({ data: { type: 'open', frames: 'bitmap' } });
        await settle();
        const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
        const d3d = recordedDirect3D(createDirect3D9, recording(), sender);
        /** @type {{ device?: any }} */
        const out = {};
        d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out);
        try
        {
            for (let frame = 0; frame < 2; frame++)
            {
                out.device.BeginScene();
                out.device.Clear(0, null, D3DCLEAR.TARGET, 0xff000000 + frame, 1, 0);
                out.device.EndScene();
                await out.device.Present();
            }
            assert.equal(out.device.diagnostics(), null, 'the first ask has nothing to say yet');
            await sender.answered();
            assert.equal(out.device.diagnostics()?.frames, 2, 'once answered, the frames played');
        }
        finally
        {
            sender.close();
        }
    });

/**
 * A Direct3D 9 root on a worker whose GPU finishes nothing until told, made
 * with the frame bound given (absent, none is sent), and four frames presented
 * on it: what the worker then says of its bound, how many presents the
 * program's side still waits to hear played, and the GPU to finish them.
 *
 * @param {number} [frameLatency]
 */
async function presentedPastTheGpu(frameLatency){
    const gpu = createFakeDevice({ workDone: true });
    Object.assign(gpu.device, { queue: gpu.queue });
    /** @type {any} */
    const scope = { postMessage: ()=>{}, onmessage: null };
    serveGraphics(scope, { hold: roomyHold, run: joined,
        gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
            requestDevice: async()=>gpu.device }) },
        canvas: (width, height)=>Object.assign(gpu.canvas, { width, height,
            transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
    });
    scope.onmessage({ data: { type: 'open', frames: 'bitmap' } });
    await settle();
    const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {},
        ...frameLatency === undefined ? {} : { frameLatency } });
    const d3d = recordedDirect3D(createDirect3D9, recording(), sender);
    /** @type {{ device?: any }} */
    const out = {};
    d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out);
    try
    {
        const before = sender.latency();
        for (let frame = 0; frame < 4; frame++)
        {
            out.device.BeginScene();
            out.device.Clear(0, null, D3DCLEAR.TARGET, 0xff000000 + frame, 1, 0);
            out.device.EndScene();
            await out.device.Present();
        }
        await settle();
        out.device.diagnostics();
        await sender.answered();
        const said = { before, latency: sender.latency(), behind: sender.behind() };
        gpu.finish();
        await settle();
        return { ...said, behindOnceFinished: sender.behind() };
    }
    finally
    {
        sender.close();
    }
}

test('a present the worker held for its GPU is in what the worker says with its diagnostics',
    async()=>{
        // The fourth frame is one past Direct3D's bound of three, and its
        // present waits. The program's side sees that as a wait on the worker;
        // the bound's own count says it was the GPU.
        const { before, latency, behind, behindOnceFinished } = await presentedPastTheGpu();
        assert.equal(before, null, 'nothing said yet: not measured, never zero');
        assert.equal(latency?.limit, 3);
        assert.equal(latency?.frames, 4, 'every present counted');
        assert.equal(latency?.held, 1, 'the one past the bound waited for the GPU');
        assert.equal(latency?.waiting, 1, 'and still does');
        assert.equal(behind, 1, 'its frame not played, as far as the program knows');
        assert.equal(behindOnceFinished, 0, 'played once the GPU has finished the oldest');
    });

test('a root\'s presents are held to the frame bound it was made with', async()=>{
    // The run's `maxFrameLatency` reaches the worker with each root: one
    // frame lets the second present wait already, none never holds one.
    const one = await presentedPastTheGpu(1);
    assert.equal(one.latency?.limit, 1);
    assert.equal(one.latency?.held, 3, 'every present after the first');
    assert.equal(one.behind, 3);
    assert.equal(one.behindOnceFinished, 0);

    const none = await presentedPastTheGpu(0);
    assert.equal(none.latency?.limit, 0);
    assert.equal(none.latency?.frames, 4, 'still counted, so how far behind is there to read');
    assert.equal(none.latency?.held, 0, 'no bound, nothing held');
    assert.equal(none.latency?.peak, 4);
    assert.equal(none.behind, 0);
});

test('a client port takes roots as the worker does, and is told when the GPU goes away',
    async()=>{
        const gpu = createFakeDevice();
        Object.assign(gpu.device, { queue: gpu.queue });
        /** @type {(info: { reason: string, message?: string }) => void} */
        let loseDevice = ()=>{};
        Object.assign(gpu.device, { lost: new Promise(resolve=>{
            loseDevice = resolve;
        }) });
        /** @type {any[]} */
        const posted = [];
        /** @type {any} */
        const scope = { postMessage: (/** @type {any} */ message)=>posted.push(message),
            onmessage: null };
        const linking = linked();
        serveGraphics(scope, { hold: roomyHold, run: linking.run, handlers: linking.handlers,
            gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
                requestDevice: async()=>gpu.device }) },
            canvas: (width, height)=>Object.assign(gpu.canvas, { width, height,
                transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
        });
        scope.onmessage({ data: { type: 'open', frames: 'bitmap' } });
        await settle();
        // A process in another worker: its own way in, over which it makes roots.
        const client = new MessageChannel();
        scope.onmessage({ data: { type: 'client', port: client.port2 } });
        /** @type {any[]} */
        const told = [];
        client.port1.onmessage = event=>told.push(event.data);
        const sender = rootOn(data=>client.port1.postMessage(data), { api: 'd3d9', options: {} });
        const d3d = recordedDirect3D(createDirect3D9, recording(), sender);
        /** @type {{ device?: any }} */
        const out = {};
        try
        {
            assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD,
                backBufferCount: 1, backBufferWidth: 8, backBufferHeight: 8,
                backBufferFormat: D3DFMT.X8R8G8B8 }, out), D3D_OK);
            out.device.BeginScene();
            out.device.Clear(0, null, D3DCLEAR.TARGET, 0xff000000, 1, 0);
            out.device.EndScene();
            await out.device.Present();
            await out.device.idle();
            await settle();
            assert.equal(posted.filter(message=>message.type === 'frame').length, 1,
                'its frames come back to the thread that shows them, as every root\'s do');
            loseDevice({ reason: 'unknown', message: 'the adapter went away' });
            await settle();
            assert.deepEqual(told.map(({ type, reason, message })=>({ type, reason, message })),
                [{ type: 'lost', reason: 'unknown', message: 'the adapter went away' }],
                'and its devices are lost with the GPU');
            assert.ok(told[0].recent.some((/** @type {string} */ made)=>/^buffer /.test(made)),
                `with the last large things the device made: ${told[0].recent.join('; ')}`);
            assert.ok(linking.told.some(message=>message.type === 'lost'),
                'the run\'s thread told on its link');
            assert.ok(!posted.some(message=>message.type === 'lost'), 'not by message');
        }
        finally
        {
            sender.close();
            client.port1.close();
            linking.close();
        }
    });

test('each process\'s frames keep a slot of their own, say whose they are, and are sent in turn',
    async()=>{
        const gpu = createFakeDevice();
        Object.assign(gpu.device, { queue: gpu.queue });
        /** @type {any[]} */
        const posted = [];
        /** @type {any} */
        const scope = { postMessage: (/** @type {any} */ message)=>posted.push(message),
            onmessage: null };
        const linking = linked();
        const served = serveGraphics(scope, { hold: roomyHold, run: linking.run,
            handlers: linking.handlers,
            gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
                requestDevice: async()=>gpu.device }) },
            canvas: (width, height)=>Object.assign(gpu.canvas, { width, height,
                transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
        });
        scope.onmessage({ data: { type: 'open', frames: 'bitmap' } });
        await settle();
        const take = linking.showing();
        /** @type {ReturnType<typeof createSender>[]} */
        const senders = [];
        /** @param {number} source @param {number} size */
        const deviceOf = (source, size)=>{
            const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {},
                source });
            senders.push(sender);
            /** @type {{ device?: any }} */
            const out = {};
            recordedDirect3D(createDirect3D9, recording(), sender).CreateDevice({
                swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: size,
                backBufferHeight: size, backBufferFormat: D3DFMT.X8R8G8B8 }, out);
            return out.device;
        };
        /** @param {any} device */
        const draw = async device=>{
            device.BeginScene();
            device.Clear(0, null, D3DCLEAR.TARGET, 0xff000000, 1, 0);
            device.EndScene();
            await device.Present();
            await device.idle();
            await settle();
        };
        const frames = ()=>posted.filter(message=>message.type === 'frame');
        try
        {
            const first = deviceOf(0x100, 8);
            const second = deviceOf(0x200, 16);
            await draw(first);
            await draw(second);
            await draw(first);
            await draw(first);
            assert.deepEqual(frames().map(frame=>frame.source), [0x100],
                'one in flight, whoever presents');
            take(frames()[0].serial);
            await settle();
            assert.equal(frames()[1].source, 0x200,
                'the other process\'s next, though the first presented since');
            assert.equal(frames()[1].bitmap.width, 16, 'from its own slot');
            take(frames()[1].serial);
            await settle();
            assert.equal(frames()[2].source, 0x100, 'then the first\'s newest');
            assert.equal(frames()[2].dropped, 1, 'the one of its own it replaced counted');
        }
        finally
        {
            for (const sender of senders)
            {
                sender.close();
            }
            served.close();
            linking.close();
        }
    });

test('a validation error of the worker\'s GPU is sent on, once and then every 256th', async()=>{
    const gpu = createFakeDevice();
    Object.assign(gpu.device, { queue: gpu.queue });
    /** @type {((event: any) => void)[]} */
    const listeners = [];
    const listen = gpu.device.addEventListener;
    gpu.device.addEventListener = (type, listener)=>{
        listeners.push(listener);
        listen(type, listener);
    };
    /** @type {any[]} */
    const posted = [];
    /** @type {any} */
    const scope = { postMessage: (/** @type {any} */ message)=>posted.push(message),
        onmessage: null };
    const linking = linked();
    serveGraphics(scope, { hold: roomyHold, run: linking.run, handlers: linking.handlers,
        gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
            requestDevice: async()=>gpu.device }) },
        canvas: ()=>gpu.canvas,
    });
    scope.onmessage({ data: { type: 'open', frames: 'none' } });
    await settle();
    try
    {
        assert.equal(listeners.length, 1, 'the worker listens');
        for (let time = 0; time < 300; time++)
        {
            listeners[0]({ error: {
                message: `Invalid  CommandBuffer "frame#${time}"\n is invalid.` } });
        }
        await settle();
        assert.deepEqual(linking.told, [
            { type: 'refused', message: 'Invalid CommandBuffer "frame#0" is invalid.', seen: 1 },
            { type: 'refused', message: 'Invalid CommandBuffer "frame#255" is invalid.',
                seen: 256 },
        ], 'told on the run\'s link, counted alike whichever frame it names');
        assert.deepEqual(posted.filter(message=>message.type === 'refused'), [],
            'and none posted');
    }
    finally
    {
        linking.close();
    }
});

test('frozen on a shown frame, the worker sends what a message can carry', async()=>{
    const gpu = createFakeDevice();
    Object.assign(gpu.device, { queue: gpu.queue });
    /** @type {any[]} */
    const posted = [];
    // As a worker's postMessage: what cannot be cloned -- a GPU texture -- is refused.
    /** @type {any} */
    const scope = { postMessage: (/** @type {any} */ message)=>posted.push(structuredClone(message)),
        onmessage: null };
    serveGraphics(scope, { hold: roomyHold, run: joined,
        gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
            requestDevice: async()=>gpu.device }) },
        canvas: (width, height)=>Object.assign(gpu.canvas, { width, height,
            transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
    });
    scope.onmessage({ data: { type: 'open', frames: 'pixels' } });
    await settle();
    const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
    const d3d = recordedDirect3D(createDirect3D9, recording(), sender);
    /** @type {{ device?: any }} */
    const out = {};
    d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out);
    try
    {
        out.device.BeginScene();
        out.device.Clear(0, null, D3DCLEAR.TARGET, 0xff000001, 1, 0);
        out.device.EndScene();
        await out.device.Present();
        await out.device.idle();
        await settle();
        scope.onmessage({ data: { type: 'debug', freeze: true } });
        const frozen = posted.find(message=>message.type === 'frozen');
        assert.ok(frozen, 'the frozen frame answered');
        assert.deepEqual(Object.keys(frozen).sort(), ['lines', 'sceneDraws', 'type']);
    }
    finally
    {
        // The replay's timer stops whatever the answer did.
        scope.onmessage({ data: { type: 'debug', freeze: false } });
        sender.close();
    }
});

test('a client\'s process gone however it went takes every root made through it with it',
    async()=>{
        const gpu = createFakeDevice();
        Object.assign(gpu.device, { queue: gpu.queue });
        /** @type {any[]} */
        const posted = [];
        /** @type {any} */
        const scope = { postMessage: (/** @type {any} */ message)=>posted.push(message),
            onmessage: null };
        const served = serveGraphics(scope, { hold: roomyHold, run: joined,
            gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
                requestDevice: async()=>gpu.device }) },
            canvas: (width, height)=>Object.assign(gpu.canvas, { width, height,
                transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
        });
        scope.onmessage({ data: { type: 'open', frames: 'bitmap' } });
        await settle();
        const client = new MessageChannel();
        scope.onmessage({ data: { type: 'client', port: client.port2, client: 0x2010 } });
        /** @type {string[]} */
        const gone = [];
        /** @type {any} */ (client.port1).once('close', ()=>gone.push('client'));
        const sender = rootOn(data=>client.port1.postMessage(data), { api: 'd3d9', options: {},
            source: 0x2010 });
        /** @type {{ device?: any }} */
        const out = {};
        recordedDirect3D(createDirect3D9, recording(), sender).CreateDevice({
            swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: 8,
            backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out);
        out.device.BeginScene();
        out.device.Clear(0, null, D3DCLEAR.TARGET, 0xff000000, 1, 0);
        out.device.EndScene();
        await out.device.Present();
        await out.device.idle();
        await settle();
        assert.equal(posted.filter(message=>message.type === 'frame').length, 1);
        assert.equal(served.roots(), 1);
        // Its worker failed: no root of it closed its rings.
        scope.onmessage({ data: { type: 'forget', client: 0x2010 } });
        await settle();
        assert.deepEqual(gone, ['client'], 'its way in is closed here');
        assert.equal(sender.closed(), true, 'and its root\'s rings, both sides\' waits ended');
        assert.equal(served.roots(), 0, 'no root of it left open');
        scope.onmessage({ data: { type: 'forget', client: 0x2010 } });
        scope.onmessage({ data: { type: 'forget', client: 0x3000 } });
        await settle();
        assert.deepEqual(gone, ['client'],
            'and a second word, or one for a client never seen, closes nothing more');
    });

// The block's frame at its own place, and elsewhere in the RAM by the frame table
// (`roadmap/mmu.md`): the count lands where the block lies.
for (const moved of [false, true])
{
    test('an occlusion count that lands in its query\'s block is not sent to the program\'s'
        + ` thread as well; one the program is told is (${moved ? 'its frame moved' : 'in place'})`,
    async()=>{
        const gpu = createFakeDevice({ occlusionSamples: index=>17 + index });
        Object.assign(gpu.device, { queue: gpu.queue });
        const tableAt = moved ? 0x80000 : -1;
        const { ram: memory, lending, frames, borrowing } = await lendingOver(1 << 20, tableAt);
        const words = new Int32Array(memory.buffer, memory.byteOffset, memory.length >> 2);
        if (moved)
        {
        // Frame 0's bytes two frames up.
            words[tableAt >> 2] = 0x20000;
        }
        /** @type {any} */
        const scope = { postMessage: ()=>{}, onmessage: null };
        serveGraphics(scope, { hold: roomyHold, run: Promise.resolve(borrowing),
            gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
                requestDevice: async()=>gpu.device }) },
            canvas: (width, height)=>Object.assign(gpu.canvas, { width, height,
                transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
        });
        scope.onmessage({ data: { type: 'open', frames: 'bitmap' } });
        await settle();
        const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {},
            memory, lending: { lending, frames } });
        /** @type {any[]} */
        const told = [];
        sender.hearCounts(counts=>told.push(counts));
        const placed = moved ? 0x20000 : 0;
        const d3d = recordedDirect3D(createDirect3D9, { ...recording(), countsInGuest: true },
            sender);
        /** @type {{ device?: any }} */
        const out = {};
        assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
        D3D_OK);
        const device = out.device;
        const block = 0x1000;
        /** @param {boolean} inGuest  whether the count goes into the block @returns {Promise<void>} */
        const measure = async inGuest=>{
        /** @type {{ query?: any }} */
            const made = {};
            assert.equal(device.CreateQuery(D3DQUERYTYPE.OCCLUSION, made), D3D_OK);
            if (inGuest)
            {
            // As the seam numbers a measurement whose count the played side writes.
                words[(placed + block + QUERY.STATE) >> 2] = (1 << COUNT_STATE.SHIFT)
                | COUNT_STATE.WRITTEN;
                made.query.countInto(block, 1);
            }
            device.BeginScene();
            made.query.Issue(D3DISSUE.BEGIN);
            device.Clear(0, null, D3DCLEAR.TARGET, 0xff000000, 1, 0);
            made.query.Issue(D3DISSUE.END);
            device.EndScene();
            await device.Present();
            await device.idle();
            await settle(40);
        };
        try
        {
            await measure(true);
            assert.equal(words[(placed + block + QUERY.STATE) >> 2],
                (1 << COUNT_STATE.SHIFT) | COUNT_STATE.BACK, 'the count landed in the block');
            assert.equal(told.length, 0, 'and nothing more was sent for it');
            await measure(false);
            assert.equal(told.length, 1, 'a count the guest does not read goes to the program');
            assert.equal(told[0].length, 2, 'with every count held not sent before');
        }
        finally
        {
            sender.close();
        }
    });
}

test('roots opened and closed every way leave nothing open: every ring closed, both sides\' waits'
    + ' ended, no root left', async t=>{
    const { scope, told, served, linking } = await openedWorker();
    const client = new MessageChannel();
    scope.onmessage({ data: { type: 'client', port: client.port2, client: 0x4000 } });
    const own = [0, 1, 2].map(()=>rootOn(data=>scope.onmessage({ data }),
        { api: 'd3d9', options: {} }));
    const through = [0, 1].map(()=>rootOn(data=>client.port1.postMessage(data),
        { api: 'd3d9', options: {}, source: 0x4000 }));
    const all = [...own, ...through];
    // Open, a ring's waits keep the process alive: closed however the test ends.
    t.after(()=>{
        all.forEach(sender=>sender.close());
        client.port1.close();
        linking.close();
    });
    for (const sender of all)
    {
        await deviceOn(sender).frame();
    }
    await settle();
    assert.equal(served.roots(), 5);
    assert.ok(told.filter(message=>message.type === 'frame').length >= 5);
    // The program's side lets go of two of its roots; the client's process goes
    // without a word for its own; the third root's worker side is closed for it.
    own[0].close();
    own[1].close();
    scope.onmessage({ data: { type: 'forget', client: 0x4000 } });
    await settle();
    assert.equal(served.roots(), 1, 'what was let go and what was forgotten is gone');
    assert.deepEqual(all.map(sender=>sender.closed()), [true, true, false, true, true],
        'and the rings of each, on the program\'s side too');
    own[2].close();
    await settle();
    assert.equal(served.roots(), 0, 'nothing left open');
    const before = told.length;
    own[2].flush();
    await settle();
    assert.equal(told.length, before, 'a closed root sends nothing more');
    client.port1.close();
});

test('a batch sent after the guest\'s memory grew waits for the longer view, told on the run\'s'
    + ' link, and is played once it has come', async()=>{
    const { scope, told, linking } = await openedWorker();
    const memory = new Uint8Array(new SharedArrayBuffer(1 << 16));
    const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {}, memory });
    try
    {
        const on = deviceOn(sender);
        await on.frame();
        await settle();
        const frames = ()=>told.filter(message=>message.type === 'frame').length;
        assert.equal(frames(), 1);
        sender.grew(1);
        const held = on.frame();
        await settle();
        assert.equal(frames(), 1, 'the frame after the mark waits');
        // A view of the run's memory, which a lending root's RAM lies in.
        const grown = new Uint8Array(lent.run.memory.buffer, 0, 1 << 17);
        linking.shows.tell('graphics', 'memory', [sender.id, grown, 1]);
        await held;
        await settle();
        assert.equal(frames(), 2, 'and is played once the view has come');
        // A view that came before its mark lets the mark pass at once.
        linking.shows.tell('graphics', 'memory', [sender.id, grown, 2]);
        await settle();
        sender.grew(2);
        await on.frame();
        await settle();
        assert.equal(frames(), 3);
    }
    finally
    {
        sender.close();
        linking.close();
    }
});

// A memory that grows with the frames it is given (a space) grows while a root is still
// being made: the view sent then is the root's once it is made, not lost.
test('a view of the grown memory sent before its root is ready is given to the root when it is',
    async()=>{
        const { scope, told, linking } = await openedWorker();
        const memory = new Uint8Array(new SharedArrayBuffer(1 << 16));
        const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {},
            memory });
        try
        {
            linking.shows.tell('graphics', 'memory',
                [sender.id, new Uint8Array(lent.run.memory.buffer, 0, 1 << 17), 1]);
            sender.grew(1);
            const on = deviceOn(sender);
            await on.frame();
            await settle();
            assert.equal(told.filter(message=>message.type === 'frame').length, 1,
                'the frame after the mark is played');
        }
        finally
        {
            sender.close();
            linking.close();
        }
    });

// A space's memory grows as a call takes memory (a device's surfaces, a texture's levels),
// in the middle of the call's record: the batch is not sent with half a record, or the
// played side would make the object without the memory the recording side took for it.
test('a texture made while the guest memory grows is played whole, its memory with it',
    async()=>{
        const { scope, posted, told, linking } = await openedWorker();
        const memory = new Uint8Array(new SharedArrayBuffer(1 << 16));
        const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {},
            memory });
        let grown = 0;
        let next = 0x10000;
        try
        {
            const on = deviceOn(sender, { allocate: (/** @type {number} */ bytes)=>{
                const address = next;
                next += Math.ceil(bytes / 0x1000) * 0x1000;
                grown++;
                linking.shows.tell('graphics', 'memory',
                    [sender.id, new Uint8Array(lent.run.memory.buffer, 0, next), grown]);
                sender.grew(grown);
                return address;
            } });
            /** @type {{ texture?: any }} */
            const made = {};
            assert.equal(on.device.CreateTexture(16, 16, 1, 0, D3DFMT.A8R8G8B8, 1, made), D3D_OK);
            await on.frame();
            await settle();
            assert.deepEqual(posted.filter(message=>message.type === 'divergence'
                || message.type === 'failed'), []);
            assert.equal(told.filter(message=>message.type === 'frame').length, 1,
                'the frame after it is played');
        }
        finally
        {
            sender.close();
            linking.close();
        }
    });

/**
 * The run's cache on a thread of its own, as the engine's thread keeps it
 * beside a graphics worker: it serves the backend's names (`lendBackend`)
 * and answers what is held under them. This thread then plays the worker,
 * whose waits for room the keeper's thread answers.
 */
const KEEPER = `
    const { workerData, parentPort } = require('node:worker_threads');
    Promise.all([import(workerData.runCache), import(workerData.connect),
        import('@bottlify/cellar')])
        .then(async([{ openRunCache }, { lendBackend }, { openMemory }])=>{
            // In the run's memory where it is given one, as the run's cache is.
            const run = await openRunCache(workerData.memory
                ? { memory: openMemory(workerData.memory).arena } : {});
            const lent = lendBackend(
                { postMessage: message=>parentPort.postMessage(message) }, run);
            parentPort.on('message', ()=>parentPort.postMessage({ type: 'under',
                under: run.under(lent.prefix), prefix: lent.prefix }));
        });`;

test('the backend\'s scratches are held in the run\'s cache under names the run hands it, '
    + 'counted there, and it draws as with plain ones', { timeout: 60_000 }, async()=>{
    const { Worker } = await import('node:worker_threads');
    const { scope, served, linking } = await openedWorker();
    const keeper = new Worker(KEEPER, { eval: true, workerData: {
        runCache: new URL('../../../process/run-cache.js', import.meta.url).href,
        connect: new URL('./connect.js', import.meta.url).href } });
    /** @type {((data: any) => void) | null} */
    let answered = null;
    const handed = new Promise(resolve=>{
        keeper.on('message', data=>{
            if (data.type === 'under')
            {
                answered?.(data);
                return;
            }
            // What the run's thread posts to the graphics worker, as it would.
            scope.onmessage({ data });
            if (data.type === 'backend')
            {
                resolve(undefined);
            }
        });
    });
    const under = ()=>/** @type {Promise<any>} */ (new Promise(resolve=>{
        answered = resolve;
        keeper.postMessage('under');
    }));
    const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
    try
    {
        await handed;
        assert.deepEqual(served.scratch().held, 0, 'nothing held before the first draw');
        const { device } = deviceOn(sender);
        device.BeginScene();
        assert.equal(device.SetFVF(0x004 | 0x040), D3D_OK);
        assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(20 * 3), 20),
            D3D_OK);
        device.EndScene();
        await device.Present();
        await device.idle();
        await settle();
        const figures = served.scratch();
        assert.equal(figures.held, 2,
            'the uniform ring\'s copy and the drawn vertices\' ring\'s, in the run\'s cache');
        assert.equal(figures.refused, 0);
        const { under: held, prefix } = await under();
        assert.match(prefix, /^scratch\/\d+\/$/, 'an owner of the run\'s, numbered there');
        assert.equal(held.bodies, 2);
        assert.equal(held.hotBytes, figures.heldBytes, 'counted under the backend\'s names');
    }
    finally
    {
        sender.close();
        linking.close();
        await keeper.terminate();
    }
});

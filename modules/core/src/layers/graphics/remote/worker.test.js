/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bytesHeldOf } from '../module.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RESERVE_BYTES } from '../../cache/scratch.js';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { freshSpace, testScratch } from '../../cache/testing.fixture.js';
import { lastingSpanWords } from '../internal/span-words.js';
import { bytesMadeIn } from '../opengl/allocation-by-file.fixture.js';
import { reportedBufferTotals } from '../buffer-totals.js';
import { createBackend } from '../webgpu/backend.js';
import { FVF } from '../webgpu/internal/vertexformat.js';
import { joinGraphicsClient, placeGraphicsClient } from './client-link.js';
import { lendBackend } from './connect.js';
import { placeLeaving, sayLeaving } from '../../../system/leaving.js';
import { createSender, sharedNow } from './channel.js';
import { connectGraphicsWorker } from './connect.js';
import { createDirectDraw } from '../ddraw/table.fixture.js';
import { liveDumpOf } from '../../../process/live-dump.js';
import { placeRings } from './ring.js';
import { recordedDirect3D } from './direct3d.js';
import { D3DISSUE, D3DQUERYTYPE, createDirect3D9 } from '../d3d9/device.js';
import { COUNT_STATE, QUERY } from '../seam/block.js';
import { D3DCLEAR, D3DFMT, D3DPOOL, D3DPT, D3DSWAPEFFECT, D3D_OK } from '../d3d8/constants.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { lendingOver } from './lending.fixture.js';
import { createBorrower, placeLending } from './lending.js';
import { SHOWN_BYTES } from './shown.js';
import { portOver } from '../../memory/pointers.fixture.js';
import {
    NO_WAIT, deviceOn, joined, lent, linked, nextRoot, open, openedWorker, recording, roomyHold,
    rootLending, rootOn, serveGraphics, settle,
} from './played-root.fixture.js';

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
    const { places, ...rings } = placeRings(run);
    scope.onmessage({ data: { type: 'root', id: nextRoot(), api: 'd3d9', options: {},
        places,
        memory: new Uint8Array(run.memory.buffer),
        lending: { lending: placeLending(run), frames: -1 } } });
    await settle();
    assert.ok(used() > before);
    createSender({ rings }).close();
    // It ends once its renderer has come, which it was asked for with.
    for (let turn = 0; turn < 500 && used() !== before; turn++)
    {
        await settle();
    }
    assert.equal(used(), before, 'the rings\' ranges are the run\'s again');
});

test('a run that leaves while a root\'s renderer is still coming ends that root too', async()=>{
    for (const rust of [false, true])
    {
        const { run, borrowing } = await lendingOver();
        const served = serveGraphics({ postMessage: ()=>{}, onmessage: null }, {
            hold: roomyHold, run: Promise.resolve(borrowing),
            gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
                requestDevice: async()=>createFakeDevice().device }) } });
        await served.open({ frames: 'none' });
        const used = ()=>run.figures().places.small.used + run.figures().places.runBytes;
        const before = used();
        const { places, ...rings } = placeRings(run);
        served.root({ id: nextRoot(), api: 'd3d9', options: { rust }, places,
            memory: new Uint8Array(run.memory.buffer),
            lending: { lending: placeLending(run), frames: -1 } });
        // The window is closed at once: the program's side has not ended the root yet.
        await served.leave();
        assert.equal(used(), before, 'the rings\' ranges are the run\'s again');
        createSender({ rings }).close();
    }
});

/**
 * @param {import('@bottlify/cellar').Link} link
 * @param {number} [source]
 */
function linkedSender(link, source){
    const { run } = lent;
    const { places, ...rings } = placeRings(run, { calls: 65536, replies: 65536 });
    const lending = rootLending();
    const { at, slots, stash } = lending;
    link.tell('graphics', 'root', [{ id: nextRoot(), api: 'd3d9',
        options: {}, places, source,
        memory: { at: 0, length: run.memory.buffer.byteLength },
        lending: { at, slots, stash, frames: -1 } }]);
    const sender = createSender({ rings, lending: { lending, identity: run.identity,
        ramAt: 0, ramBytes: run.memory.buffer.byteLength, frames: -1 } });
    open.add(sender);
    return sender;
}

/** @param {ReturnType<typeof linked>} linking @param {number} id */
async function clientOf(linking, id){
    const place = await placeGraphicsClient(lent.run, linking.bridge.link, id);
    const client = joinGraphicsClient(lent.run, place.at, message=>assert.fail(message));
    return {
        client,
        sender: ()=>linkedSender(client.link, id),
        forget: place.forget,
        async close(){
            await client.close();
            await place.forget();
            place.release();
        },
    };
}

test('a device with timestamps opens before the backend has a cache', async()=>{
    const gpu = createFakeDevice();
    const features = new Set(['timestamp-query']);
    Object.assign(gpu.device, { queue: gpu.queue, features, createQuerySet(){} });
    const linking = linked();
    const run = await linking.run;
    let history = -1;
    let released = -1;
    run.place = (/** @type {number} */ bytes)=>history = lent.borrowing.place(bytes);
    run.give = (/** @type {number} */ at)=>{
        released = at;
        lent.borrowing.give(at);
    };
    const served = serveGraphics({ postMessage(){} }, { run: linking.run,
        handlers: linking.handlers, gpu: { requestAdapter: async()=>({ features,
            requestDevice: async()=>gpu.device }) } });
    try
    {
        await served.open({ frames: 'count' });
        assert.ok(history >= 0, 'the timer opened in the run');
        assert.equal(released, -1);
    }
    finally
    {
        served.close();
    }
    await Promise.resolve();
    assert.equal(released, history);
});

test('a Direct3D root its renderer in Rust does not take is an error, and nothing else draws it',
    async t=>{
        const parts = { d3d9: async()=>({ PLAY: { d3d9: ()=>{
            throw new Error('no room for its arena');
        } } }) };
        const { linking, served, posted } = await openedWorker(undefined, undefined, lent,
            'count', /** @type {any} */ (parts));
        t.after(()=>linking.close());
        const sender = linkedSender(linking.bridge.link);
        t.after(()=>sender.close());
        const { device, frame } = deviceOn(sender);
        await settle();
        assert.deepEqual(device.diagnostics(), { stopped: 'no room for its arena' });
        assert.throws(()=>frame(), /the ring to the played side is closed/);
        assert.equal(served.roots(), 0);
        assert.deepEqual(posted, []);
    });

test('a linked root draws and releases its rings and lending in the run', async t=>{
    const { linking, posted, served } = await openedWorker();
    t.after(()=>linking.close());
    const { run } = lent;
    const before = run.figures().places;
    const sender = linkedSender(linking.bridge.link);
    t.after(()=>sender.close());
    const { frame, device } = deviceOn(sender);
    await frame();
    await device.idle();
    await settle();
    assert.equal(served.roots(), 1);
    assert.deepEqual(posted, []);
    sender.close();
    await settle();
    assert.equal(served.roots(), 0);
    assert.deepEqual(run.figures().places, before);
});

test('Direct3D objects made and let go of one after another leave nothing of the run\'s memory'
    + ' taken, and one with a device ends with it', async t=>{
    // A program's RAM with its frame table, as a process in a space has them.
    const over = await lendingOver(0x90000, 0x10000, 3);
    const { linking, served } = await openedWorker(undefined, undefined, over);
    const { run } = over;
    let next = 0x50000;
    const end = connectGraphicsWorker({ worker: /** @type {any} */ (
        new EventTarget()), link: { ...linking.bridge, handlers: {} }, device: /** @type {any} */ (null), presentTo: ()=>{}, run,
    sharedMemory: ()=>over.ram, framesAt: ()=>over.frames, ramInRun: ()=>true,
    holdPages: ()=>({ lend: -1 }) });
    t.after(async()=>{
        await end.dispose();
        await linking.close();
    });
    const used = ()=>run.figures().places.small.used + run.figures().places.runBytes;
    const root = ()=>end.root('d3d9', createDirect3D9, { ...recording(),
        guest: portOver(over.ram), allocate: (/** @type {number} */ bytes)=>{
            const at = next;
            next += (bytes + 0xff) & ~0xff;
            return at;
        } }, null);
    await settle();
    const before = used();
    for (let made = 0; made < 12; made++)
    {
        assert.equal(root().release(), 0);
        await settle();
        assert.equal(used(), before, `after ${made + 1}`);
    }
    // A device keeps its object: both end with the device, what it drew played first.
    const direct3D = root();
    /** @type {{ device?: any }} */
    const out = {};
    direct3D.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out);
    direct3D.release();
    await settle();
    assert.equal(served.roots(), 1);
    out.device.Clear(0, null, D3DCLEAR.TARGET, 0xff112233, 1, 0);
    await out.device.Present();
    assert.equal(out.device.release(), 0);
    await settle();
    assert.equal(served.roots(), 0);
    assert.equal(used(), before);
    assert.equal(end.measurements().length, 1, 'the last one let go of is still reported');
    // What it had of the run's memory, taken by another and written: the report of it stands.
    const said = end.diagnostics().lent;
    assert.ok(said.lent >= 0 && said.lent < 1000);
    /** @type {number[]} */
    const taken = [];
    for (let at = run.place(1 << 16, NO_WAIT); at >= 0; at = run.place(1 << 16, NO_WAIT))
    {
        new Uint32Array(run.memory.buffer, at, (1 << 16) / 4).fill(1);
        taken.push(at);
    }
    assert.ok(taken.length > 100);
    assert.deepEqual(end.diagnostics().lent, said);
    taken.forEach(at=>run.give(at));
    // Each made as the one before leaves, its rings where those were: an answer still wakes
    // this thread.
    for (let made = 0; made < 24; made++)
    {
        const again = root();
        again.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out);
        again.release();
        await settle(8 + made % 6);
        const late = new Promise(resolve=>setTimeout(resolve, 2000, 'late'));
        assert.notEqual(await Promise.race([out.device.idle(), late]), 'late', `root ${made}`);
        out.device.release();
        await settle(8 + made % 4);
    }
    await settle();
    assert.equal(used(), before);
    // Two at once, as a program that makes a second one to look at before it drops the first.
    const both = [root(), root()];
    await settle();
    assert.equal(both[0].release(), 0);
    await settle();
    assert.equal(served.roots(), 1);
    assert.equal(both[1].release(), 0);
    await settle();
    assert.equal(used(), before);
    // DirectDraw's object is what a Direct3D 7 one goes with.
    const ddraw = createDirectDraw({});
    end.root('d3d7', ()=>null, { ddraw, guest: portOver(over.ram) }, null);
    await settle();
    assert.equal(served.roots(), 1);
    assert.equal(ddraw.release('IDirectDraw7'), 0);
    await settle();
    assert.equal(served.roots(), 0);
    assert.equal(used(), before);
    // A call on what is gone, a report's as a rule, is answered and breaks nothing.
    assert.doesNotThrow(()=>out.device.diagnostics());
    assert.doesNotThrow(()=>direct3D.release());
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
            assert.equal('sentAt' in first, false, 'the message carries no timing fields');
            assert.equal('back' in first, false);
            const start = linking.timing(first.serial);
            assert.ok(start);
            assert.ok(start.waitedMs >= 0 && start.waitedMs <= sharedNow() - start.sentAt + 1e3);
            assert.deepEqual(start.back, { count: 0, ms: 0, maxMs: 0, early: 0 });
            take(first.serial, sharedNow() - 5);
            await settle();
            assert.equal(frames().length, 2, 'the next once it was');
            assert.equal(frames()[1].frameIndex > frames()[0].frameIndex + 1, true,
                'the newest of those presented meanwhile');
            assert.equal(frames()[1].dropped, 1, 'the one it replaced counted');
            assert.equal(linking.timing(first.serial), null, 'the first timing has expired');
            const second = linking.timing(frames()[1].serial);
            assert.ok(second);
            assert.equal(second.back.count, 1, 'the taking timed on its way back');
            assert.ok(second.back.ms >= 5 && second.back.maxMs === second.back.ms);
            take(frames()[1].serial);
            await settle();
            assert.equal(frames().length, 2, 'and nothing more until another is presented');
        }
        finally
        {
            sender.close();
            served.close();
            await linking.close();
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
        timing: linking.timing,
        frames: ()=>posted.filter(message=>message.type === 'frame'),
        present: async()=>{
            out.device.BeginScene();
            out.device.Clear(0, null, D3DCLEAR.TARGET, 0xff000000 + drawn++, 1, 0);
            out.device.EndScene();
            await out.device.Present();
            await out.device.idle();
            await settle();
        },
        close: async()=>{
            sender.close();
            served.close();
            await linking.close();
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
            assert.equal(worker.timing(second.serial)?.back.count, 1, 'its taking timed');
            await worker.present();
            assert.equal(worker.frames().length, 2, 'none while the second is not taken');
            worker.take(2);
            await worker.present();
            assert.equal(worker.frames().length, 3, 'a present after the taking sends its own');
        }
        finally
        {
            await worker.close();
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
            await worker.close();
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
        await linking.close();
    }
});

/**
 * The keeper runs separately to answer waits for room. The run passes
 * the channel to the graphics worker over its live link.
 *
 * @param {ReturnType<typeof linked>} linking
 */
async function lentKeeper(linking, given = /** @type {Uint8Array | undefined} */ (undefined)){
    const { Worker } = await import('node:worker_threads');
    const memory = lent.run.memory;
    const keeper = new Worker(KEEPER, { eval: true, workerData: {
        cellar: import.meta.resolve('@bottlify/cellar'),
        runCache: new URL('../../../process/run-cache.js', import.meta.url).href,
        opfs: new URL('../../filesystem/internal/opfs.fixture.js', import.meta.url).href,
        memory } });
    try
    {
        /** The next channel the keeper serves, to the worker of a run.
         * @param {ReturnType<typeof linked>} to */
        const lend = async(to, pipelines = /** @type {Uint8Array | undefined} */ (undefined))=>{
            const { root, prefix, at, length } = await new Promise((resolve, reject)=>{
                keeper.once('message', resolve);
                keeper.once('error', reject);
            });
            await lendBackend(to.bridge, {
                join: ()=>({ shared: { memory, root } }),
                serve: ()=>({ channel: new Uint8Array(memory.buffer, at, length), prefix }),
                persist: ()=>keeper.postMessage('persist'),
            }, pipelines ? null : 'a bottle', pipelines);
            return prefix;
        };
        const prefix = await lend(linking, given);
        return {
            prefix,
            lend: (/** @type {ReturnType<typeof linked>} */ to)=>{
                keeper.postMessage('serve');
                return lend(to);
            },
            under: ()=>/** @type {Promise<{ bodies: number, hotBytes: number }>} */ (
                new Promise(resolve=>{
                    keeper.once('message', resolve);
                    keeper.postMessage('under');
                })),
            /** Its run is over with no end, as of a page closed: the next has what is on its disk,
             * once there is an index there. */
            killed: ()=>new Promise(resolve=>{
                keeper.once('message', resolve);
                keeper.postMessage('killed');
            }),
            /** Its thread answers nothing for a while, as the run's waiting for this one. */
            busy: ()=>keeper.postMessage('busy'),
            async close(){
                const closed = new Promise(resolve=>{
                    keeper.once('message', resolve);
                });
                keeper.postMessage('close');
                await closed;
                await keeper.terminate();
            },
        };
    }
    catch (e){
        await keeper.terminate();
        throw e;
    }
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
        const keeper = await lentKeeper(linking);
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
            await linking.close();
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
    const keeper = await lentKeeper(linking);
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
        // Beside the reserve, which stays.
        assert.equal((await keeper.under()).bodies, 2, 'the frame in flight held');
        take(frames()[2].serial);
        await settle();
        assert.equal((await keeper.under()).bodies, 1, 'taken, their memory let go of');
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
        await linking.close();
        await keeper.close();
    }
});

for (const rust of [false, true])
{
    test(`asked for its diagnostics, the played device answers, and the asker can wait for it, in ${
        rust ? 'Rust' : 'JavaScript'}`, async()=>{
        const gpu = createFakeDevice();
        Object.assign(gpu.device, { queue: gpu.queue });
        /** @type {any} */
        const scope = { postMessage: ()=>{}, onmessage: null };
        /** @type {Record<string, any>} */
        const handlers = {};
        serveGraphics(scope, { hold: roomyHold, run: joined, handlers,
            gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
                requestDevice: async()=>gpu.device }) },
            canvas: (width, height)=>Object.assign(gpu.canvas, { width, height,
                transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
        });
        handlers.graphics.rust(rust);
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
                out.device.SetFVF(FVF.XYZRHW | FVF.DIFFUSE);
                out.device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(3 * 20), 20);
                out.device.EndScene();
                await out.device.Present();
            }
            // Its device's bytes came with the frames, nobody having asked for a thing.
            sender.flush();
            for (let turn = 0; turn < 50 && sender.behind() > 0; turn++)
            {
                await settle();
            }
            const held = sender.deviceBytes();
            assert.ok(Number(held?.buffers.bytes) > 0 && Number(held?.textures.bytes) > 0,
                JSON.stringify(held));
            assert.deepEqual(bytesHeldOf(null, { deviceBytes: held }).device,
                { buffers: held?.buffers.bytes, textures: held?.textures.bytes });
            const { buffers, textures } = bytesHeldOf(null, { deviceBytes: null }).device;
            assert.match(`${buffers} ${textures}`, /(not measured: .* no frame yet ?){2}/);
            assert.equal(out.device.diagnostics(), null, 'the first ask has nothing to say yet');
            await sender.answered();
            assert.equal(sender.gpuMemory()?.textures.bytes, held?.textures.bytes,
                'as the ledger\'s own sum has it');
            assert.equal(out.device.diagnostics()?.frames, 2, 'once answered, the frames played');
            // What its device's buffers uploaded, which this side's backend has none of.
            const uploads = sender.gpuMemory()?.uploads;
            assert.match(String(sender.gpuMemory()?.roomsHeld), rust ? /^nothing; reserve none /
                : /webgpu\/uniforms 1: 1\.00 MiB .*; reserve .* \(given up 0 times, 0 waits for nothing\)$/,
            'the rooms by who asked for them cross with it');
            assert.match(String(sender.gpuMemory()?.buffersHeld), rust ? /^not measured: /
                : /^all [1-9]\d*: \d+\.\d\d MiB asked, \d+\.\d\d past it, \d+\.\d\d spare; /,
            'its buffers by their labels');
            assert.equal(sender.gpuMemory()?.longPass,
                'not asked: no pass was so long, 0 passes begun again',
                'and whether its device keeps a long pass (decision A361)');
            const own = createBackend({ scratches: testScratch, device: gpu.device,
                queue: gpu.queue, presentTo: ()=>{} });
            const said = reportedBufferTotals(own, { gpuMemory: { uploads } });
            assert.ok(rust ? said.bufferWrites === uploads : Number(said.bufferWrites) > 0,
                JSON.stringify(said));
            assert.ok(rust ? said.bufferBytes === uploads : Number(said.bufferBytes) >= 60,
                JSON.stringify(said));
            const silent = reportedBufferTotals(own, { gpuMemory: null });
            assert.ok(Object.values(silent).every(one=>/^not said/.test(String(one))),
                'before it said, not a zero');
            assert.equal(reportedBufferTotals(own, null).bufferWrites, 0, 'none drawn there');
        }
        finally
        {
            sender.close();
        }
    });
}

/**
 * A Direct3D 9 root on a worker whose GPU finishes nothing until told, made
 * with the frame bound given (absent, none is sent), and four frames presented
 * on it: what the worker then says of its bound, how many presents the
 * program's side still waits to hear played, and the GPU to finish them.
 *
 * @param {number} [frameLatency]
 * @param {(device: any, gpu: any) => void} [draw]  what else is in each frame
 */
async function presentedPastTheGpu(frameLatency, draw){
    const gpu = createFakeDevice({ workDone: true, pipelineDelayMs: draw ? 150 : 0 });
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
            draw?.(out.device, gpu);
            out.device.EndScene();
            await out.device.Present();
        }
        await settle();
        const submits = gpu.count('submit');
        // All the GPU was given is done: what waits now waits for what it was not.
        draw && gpu.finish();
        await settle();
        out.device.diagnostics();
        await sender.answered();
        const said = { before, latency: sender.latency(), behind: sender.behind(), submits };
        for (let turn = draw ? 0 : 2000; turn < 2000 && gpu.count('submit') === 0; turn++)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        await settle();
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

test('a program draws no further ahead of a pipeline than of its GPU', async()=>{
    const { submits, latency, behind, behindOnceFinished } = await presentedPastTheGpu(undefined,
        device=>{
            assert.equal(device.SetFVF(0x004 | 0x040), D3D_OK);
            assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1,
                new Uint8Array(20 * 3).fill(7), 20), D3D_OK);
        });
    assert.equal(submits, 0, 'no frame is on the queue');
    assert.equal(latency?.frames, 4);
    assert.equal(latency?.waiting, 1, 'the one past the bound waits');
    assert.equal(behind, 1);
    assert.equal(behindOnceFinished, 0, 'and goes once the pipeline has come');
});

test('a client link takes roots as the worker does, and is told when the GPU goes away',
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
        const served = serveGraphics(scope, { hold: roomyHold, run: linking.run,
            handlers: linking.handlers,
            gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
                requestDevice: async()=>gpu.device }) },
            canvas: (width, height)=>Object.assign(gpu.canvas, { width, height,
                transferToImageBitmap: ()=>({ width, height, close: ()=>{} }) }),
        });
        scope.onmessage({ data: { type: 'open', frames: 'bitmap' } });
        await settle();
        // A process in another worker: its own way in, over which it makes roots.
        const client = await clientOf(linking, 0x3000);
        /** @type {any[]} */
        const told = [];
        client.client.listen({
            lost: (reason, message, recent)=>told.push({ type: 'lost', reason, message, recent }),
            refused: ()=>assert.fail('unexpected refusal'),
            late: ()=>assert.fail('nothing is owed for long'),
        });
        const sender = client.sender();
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
            assert.equal(posted.filter(message=>message.type === 'frame').length, 0,
                'the display has not connected yet');
            linking.showing();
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
            served.close();
            await client.close();
            await linking.close();
        }
    });

test('processes drawing one after another over the worker\'s device leave nothing on it', async()=>{
    const gpu = createFakeDevice({ quiet: true });
    let heard = 0;
    Object.assign(gpu.device, { queue: gpu.queue, lost: { then: ()=>{
        heard++;
        return new Promise(()=>{});
    } } });
    const linking = linked();
    /** @type {any} */
    const scope = { postMessage: ()=>{}, onmessage: null };
    const served = serveGraphics(scope, { hold: roomyHold, run: linking.run,
        handlers: linking.handlers,
        gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
            requestDevice: async()=>gpu.device }) } });
    scope.onmessage({ data: { type: 'open', frames: 'count' } });
    await settle();
    const drawn = async()=>{
        const client = await clientOf(linking, 0x3000);
        const sender = client.sender();
        const d3d = recordedDirect3D(createDirect3D9, recording(), sender);
        /** @type {{ device?: any }} */
        const out = {};
        assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
        D3D_OK);
        out.device.BeginScene();
        out.device.Clear(0, null, D3DCLEAR.TARGET, 0xff000000, 1, 0);
        out.device.EndScene();
        await out.device.Present();
        await out.device.idle();
        await settle();
        sender.close();
        await client.close();
        await settle();
    };
    try
    {
        await drawn();
        await drawn();
        const before = heard;
        for (let n = 0; n < 8; n++)
        {
            await drawn();
        }
        assert.equal(heard, before, 'as many listen for its loss as before them');
    }
    finally
    {
        served.close();
        await linking.close();
    }
});

test('a worker that leaves a run lets all of it go and keeps the canvas for the next', async()=>{
    const { canvas, screen } = createFakeDevice();
    /** @type {Set<(event: any) => void>} */
    const listeners = new Set();
    /** @type {any} */
    const scope = { postMessage(){},
        addEventListener: (/** @type {string} */ _type, /** @type {any} */ take)=>
            listeners.add(take),
        removeEventListener: (/** @type {string} */ _type, /** @type {any} */ take)=>
            listeners.delete(take) };
    /** @type {any} */
    let keptCanvas = null;
    const reader = lastingSpanWords();
    for (const value of [1, 2])
    {
        const gpu = createFakeDevice();
        /** @type {Set<any>} */
        const errors = new Set();
        const said = { destroyed: 0 };
        Object.assign(gpu.device, { queue: gpu.queue, destroy: ()=>said.destroyed++,
            addEventListener: (/** @type {string} */ _type, /** @type {any} */ take)=>
                errors.add(take),
            removeEventListener: (/** @type {string} */ _type, /** @type {any} */ take)=>
                errors.delete(take) });
        const linking = linked();
        const served = serveGraphics(scope, { hold: roomyHold, run: linking.run, keptCanvas,
            handlers: linking.handlers, gpu: { requestAdapter: async()=>({ features: new Set(),
                info: {}, requestDevice: async()=>gpu.device }) } });
        linking.bridge.handlers.screen = { shown(){}, given(){}, failed: assert.fail };
        await linking.handlers.graphics.open({});
        if (!keptCanvas)
        {
            listeners.forEach(take=>take({ data: { type: 'canvas', canvas } }));
        }
        await linking.handlers.graphics.canvas(null);
        const at = await linking.handlers.graphics.surfaces(1);
        const { run } = lent;
        const place = run.place(16);
        new Uint8Array(run.memory.buffer, place, 16).fill(value);
        linking.handlers.graphics.surface(1, 1, place, 16, 2, 2, 8, 'bgra8unorm', 1, 1);
        assert.equal(listeners.size, 1);
        assert.equal(errors.size, 1);
        reader.lay(/** @type {any} */ ({ placedWords: ()=>false, i32s(){} }), 0, 16);
        keptCanvas = await served.leave();
        assert.equal(keptCanvas, canvas);
        assert.ok(screen.getCurrentTexture().bytes.every((/** @type {number} */ b)=>b === value),
            'what waited was shown first');
        assert.equal(listeners.size, 0, 'the thread hears nothing for it');
        assert.equal(errors.size, 0, 'nor does its device, which the canvas keeps');
        assert.equal(said.destroyed, 1);
        assert.equal(run.place(SHOWN_BYTES), at, 'its place in the run given back');
        assert.equal(reader.guest, null, 'nor does a reader its modules keep hold its memory');
        await linking.close();
    }
});

// Direct3D's renderer draws every frame into one surface, and the screen copies it as the task
// ends. OpenGL's swaps copy into two of their own by turns, so there is nothing to draw over.
for (const [driven, rust] of [[false, false], [true, false], [false, true], [true, true]])
{
    test(`the frame shown is the one presented, its surface drawn over at once, ${
        driven ? 'both in one task' : 'as the ring is read'}, in ${
        rust ? 'Rust' : 'JavaScript'}`, async()=>{
        const { canvas, screen } = createFakeDevice();
        const gpu = createFakeDevice();
        Object.assign(gpu.device, { queue: gpu.queue });
        const linking = linked();
        linking.bridge.handlers.screen = { shown(){}, given(){}, failed: assert.fail };
        const scope = /** @type {any} */ ({ postMessage(){} });
        const served = serveGraphics(scope, { hold: freshSpace('drawn-over').hold,
            run: linking.run, keptCanvas: canvas, handlers: linking.handlers,
            ...driven ? { driven: { drain(){}, borrow: ()=>createBorrower(rootLending(),
                address=>address, lent.borrowing, assert.fail) } } : {},
            gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
                requestDevice: async()=>gpu.device }) } });
        linking.handlers.graphics.rust(rust);
        await linking.handlers.graphics.open({ frames: 'bitmap' });
        await linking.handlers.graphics.canvas(null);
        const sender = rootOn(data=>scope.onmessage({ data }),
            { api: 'd3d9', options: {}, source: 1 });
        const d3d = recordedDirect3D(createDirect3D9, recording(), sender);
        /** @type {{ device?: any }} */
        const out = {};
        assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
        D3D_OK);
        const { device } = out;
        const back = { surface: /** @type {any} */ (null) };
        const read = { surface: /** @type {any} */ (null) };
        device.GetBackBuffer(0, 0, 0, back);
        device.CreateOffscreenPlainSurface(8, 8, D3DFMT.X8R8G8B8, D3DPOOL.SYSTEMMEM, read);
        /** @param {number} colour */
        const clear = colour=>device.Clear(0, null, D3DCLEAR.TARGET, colour, 1, 0);
        const { graphics } = linking.handlers;
        await graphics.surfaces(1);
        const box = lent.run.place(16);
        new Uint8Array(lent.run.memory.buffer, box, 16).fill(0x55);
        let boxes = 0;
        /** The screen with a message box laid over the picture, and lifted: no frame comes. */
        const overPicture = ()=>{
            const pixel = (/** @type {number} */ x, /** @type {number} */ y)=>[
                ...screen.getCurrentTexture().bytes.subarray((y * 8 + x) * 4, (y * 8 + x) * 4 + 4)];
            graphics.veil(1, 1, box, 16, 8, 8, [4, 4, 6, 6], ++boxes);
            const seen = [pixel(0, 0), pixel(5, 5)];
            graphics.unveil(1);
            return [...seen, pixel(5, 5)];
        };
        const [red, laid] = [[0, 0, 0xff, 0xff], [0x55, 0x55, 0x55, 0x55]];
        try
        {
            for (let frame = 0; frame < 3; frame++)
            {
                clear(0xffff0000);
                const presented = device.Present();
                clear(0xff00ff00);
                // Sent to the GPU with no Present: it is read back.
                const copied = device.GetRenderTargetData(back.surface, read.surface);
                if (driven)
                {
                    await settle();
                    served.take();
                }
                await presented;
                assert.equal(await copied, D3D_OK);
                await settle();
                assert.deepEqual([...screen.getCurrentTexture().bytes.subarray(0, 4)],
                    [0, 0, 0xff, 0xff], `frame ${frame}: red`);
                // The core in Rust has a second, which the next frame is drawn on.
                const drawnOn = gpu.of('createTexture').filter(({ descriptor })=>
                    descriptor.label === 'target' || descriptor.label === 'D3D9 front reserve')
                    .map(({ texture })=>`${texture.bytes.subarray(0, 4)}`);
                assert.ok(drawnOn.includes('0,255,0,255') && drawnOn.length <= (rust ? 2 : 1),
                    `and green is in the very surface it was drawn on: ${drawnOn.join(' ')}`);
                assert.deepEqual(overPicture(), [red, laid, red], 'and red it stays');
            }
            // Its last picture outlives the device that drew it.
            clear(0xffff0000);
            const last = device.Present();
            driven && served.take();
            await last;
            await settle();
            [back, read].forEach(({ surface })=>surface.release());
            assert.equal(device.release(), 0);
            sender.flush();
            driven && served.take();
            await settle();
            assert.ok(gpu.of('createTexture').some(({ descriptor, texture })=>
                descriptor.label === 'target' && texture.destroyed), 'its surface is gone');
            assert.deepEqual(overPicture(), [red, laid, red]);
        }
        finally
        {
            sender.close();
            // Driven, the root's end is read by hand as well.
            served.take();
            served.close();
            await linking.close();
        }
    });
}

/** A device that can be lost, made apart: it holds nothing of who asked for it. */
const losable = ()=>{
    const { device, queue } = createFakeDevice();
    /** @type {{ destroyed: number, lose: (info: { reason: string }) => void }} */
    const said = { destroyed: 0, lose(){} };
    Object.assign(device, { queue, lost: new Promise(resolve=>{
        said.lose = resolve;
    }), destroy(){
        said.destroyed++;
        said.lose({ reason: 'destroyed' });
    } });
    return { device, said };
};

/**
 * One run of a worker with the canvas, its device lost in it and another made: what the run's
 * scope holds, and what was done to that second device.
 *
 * @param {any} canvas @param {boolean} [pageGoes]  told the page goes for good, before its end
 */
async function runWithLoss(canvas, pageGoes = false){
    const scope = Object.assign(new EventTarget(), { postMessage(){} });
    const linking = linked();
    linking.bridge.handlers.screen = { shown(){}, given(){}, failed: assert.fail };
    /** @type {ReturnType<typeof losable>['said'][]} */
    const devices = [];
    const gpu = { requestAdapter: async()=>({ features: new Set(), info: {},
        requestDevice: async()=>{
            const { device, said } = losable();
            devices.push(said);
            return device;
        } }) };
    const served = serveGraphics(scope, { hold: roomyHold, run: linking.run,
        handlers: linking.handlers, gpu });
    const { graphics } = linking.handlers;
    await graphics.open({});
    scope.dispatchEvent(Object.assign(new Event('message'), { data: { type: 'canvas', canvas } }));
    await graphics.canvas(null);
    await graphics.surfaces(1);
    devices[0].lose({ reason: 'unknown' });
    await settle();
    // On the second device, which the canvas keeps from here on.
    const place = lent.run.place(16);
    graphics.surface(1, 1, place, 16, 2, 2, 8, 'bgra8unorm', 1, 1);
    const leavingAt = placeLeaving(lent.run);
    graphics.leaving(leavingAt);
    if (pageGoes)
    {
        // Heard on the bell alone: no thread between says it.
        sayLeaving(lent.run.memory, leavingAt);
        await settle();
    }
    const gone = devices.map(({ destroyed })=>destroyed);
    await served.leave();
    lent.run.give(place);
    lent.run.give(leavingAt);
    await linking.close();
    delete linking.handlers.graphics;
    return { held: new WeakRef(gpu), gone,
        destroyed: devices.map(({ destroyed })=>destroyed) };
}

test('the device made after a loss goes with its run, and keeps nothing of it', async()=>{
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc');
    const { canvas, of } = createFakeDevice();
    const { held, destroyed } = await runWithLoss(canvas);
    assert.deepEqual(destroyed, [1, 1]);
    assert.equal(new Set(of('configure').map(call=>call.descriptor.device)).size, 1,
        'the canvas was given a device, and keeps it');
    for (let turn = 0; turn < 40 && held.deref(); turn++)
    {
        await new Promise(resolve=>setImmediate(resolve));
        gc();
    }
    assert.equal(held.deref(), undefined, 'what the run was served with is collected');
});

test('as the page goes for good both devices are destroyed and the canvas lets go of its pictures',
    async()=>{
        for (const goes of [false, true])
        {
            const { canvas, screen } = createFakeDevice();
            let unconfigured = 0;
            Object.assign(screen, { unconfigure: ()=>unconfigured++ });
            const { gone } = await runWithLoss(canvas, goes);
            assert.deepEqual([gone, unconfigured], goes ? [[1, 1], 1] : [[0, 0], 0]);
        }
    });

test('as the page goes, and as a run ends, the textures go before their device does', async()=>{
    for (const pageGoes of [true, false])
    {
        /** @type {string[]} */
        const gone = [];
        /** @type {any} */
        let given = null;
        const linking = linked();
        const served = serveGraphics(Object.assign(new EventTarget(), { postMessage(){} }), {
            hold: roomyHold, run: linking.run, handlers: linking.handlers,
            gpu: { requestAdapter: async()=>({ features: new Set(), info: {},
                requestDevice: async()=>{
                    const { device, queue } = createFakeDevice();
                    const { createTexture } = device;
                    given = Object.assign(device, { queue, lost: new Promise(()=>{}),
                        createTexture: (/** @type {any} */ descriptor)=>Object.assign(
                            createTexture(descriptor), { destroy: ()=>gone.push('texture') }),
                        destroy: ()=>gone.push('device') });
                    return given;
                } }) } });
        const { graphics } = linking.handlers;
        await graphics.open({});
        given.createTexture({ size: [256, 256], format: 'rgba8unorm', usage: 4 });
        const leavingAt = placeLeaving(lent.run);
        graphics.leaving(leavingAt);
        if (pageGoes)
        {
            // Answered within the wait of the page: it was done by then.
            sayLeaving(lent.run.memory, leavingAt, 0);
            await settle();
            assert.deepEqual(gone, ['texture', 'device']);
            assert.equal(sayLeaving(lent.run.memory, leavingAt, 0), true, 'nobody is waited for');
        }
        await served.leave();
        assert.deepEqual(gone.slice(0, 2), ['texture', 'device']);
        lent.run.give(leavingAt);
        await linking.close();
    }
});

test('the screen\'s next device is of the adapter the run asked for', async()=>{
    /** @type {any[]} */
    const asked = [];
    /** @type {(info: { reason: string }) => void} */
    let loseDevice = ()=>{};
    /** @type {((event: any) => void)[]} */
    const listeners = [];
    /** @type {any} */
    const scope = { postMessage(){}, addEventListener: (/** @type {string} */ _type,
        /** @type {any} */ take)=>listeners.push(take) };
    const linking = linked();
    const served = serveGraphics(scope, { hold: roomyHold, run: linking.run,
        handlers: linking.handlers,
        gpu: { requestAdapter: async(/** @type {any} */ options)=>{
            asked.push(options);
            return { features: new Set(), info: {}, requestDevice: async()=>{
                const { device, queue } = createFakeDevice();
                return Object.assign(device, { queue, lost: new Promise(resolve=>{
                    loseDevice = resolve;
                }) });
            } };
        } } });
    try
    {
        await linking.handlers.graphics.open({ software: true });
        const { canvas } = createFakeDevice();
        listeners.forEach(take=>take({ data: { type: 'canvas', canvas } }));
        await linking.handlers.graphics.canvas(null);
        loseDevice({ reason: 'unknown' });
        await settle();
        assert.deepEqual(asked, [{ forceFallbackAdapter: true }, { forceFallbackAdapter: true }]);
    }
    finally
    {
        served.close();
        await linking.close();
    }
});

for (const rust of [false, true])
{
    test(`a frame that waited for its pipelines says when it was presented, not what came`
        + ` meanwhile, drawn in ${rust ? 'Rust' : 'JavaScript'}`, async()=>{
        const gpu = createFakeDevice({ pipelineDelayMs: 60 });
        Object.assign(gpu.device, { queue: gpu.queue });
        const { scope, linking, posted, served } = await openedWorker(gpu, (key, size, urgent)=>
            roomyHold(`presented/${key}`, size, urgent), lent, 'bitmap');
        linking.handlers.graphics.rust(rust);
        linking.showing();
        const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {},
            source: 0x100 });
        try
        {
            const { device } = deviceOn(sender);
            device.BeginScene();
            assert.equal(device.SetFVF(0x004 | 0x040), D3D_OK);
            assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1,
                new Uint8Array(20 * 3).fill(7), 20), D3D_OK);
            device.EndScene();
            const before = sharedNow();
            void device.Present();
            sender.flush();
            await settle();
            // The renderer in Rust may be loading yet.
            for (let turn = 0; turn < 500 && gpu.count('createRenderPipeline') === 0; turn++)
            {
                await settle();
            }
            const presented = sharedNow();
            assert.equal(gpu.count('submit'), 0, 'the frame waits');
            // What the program does next, as letting its device go.
            await new Promise(resolve=>setTimeout(resolve, 10));
            device.BeginScene();
            device.EndScene();
            sender.flush();
            const shown = ()=>posted.find(message=>message.type === 'frame');
            for (const from = sharedNow(); !shown() && sharedNow() - from < 5000;)
            {
                await settle();
            }
            const frame = shown();
            assert.ok(frame, 'shown once its pipelines came');
            assert.ok(frame.at >= before && frame.at <= presented,
                `${(frame.at - presented).toFixed(1)} ms after it was presented`);
        }
        finally
        {
            sender.close();
            served.close();
            await linking.close();
        }
    });
}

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
            await linking.close();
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
        await linking.close();
    }
});

test('a frozen frame reports its lines on the run link without its GPU texture', async()=>{
    const { scope, linking } = await openedWorker();
    linking.handlers.graphics.rust(false);
    const debug = liveDumpOf(linking.bridge);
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
        assert.equal(await debug.freeze(true), true);
        await settle();
        const frozen = debug.dumped();
        assert.ok(frozen, 'the frozen frame answered');
        assert.equal(frozen.frame, -1);
        assert.deepEqual(Object.keys(frozen).sort(), ['frame', 'lines']);
    }
    finally
    {
        await debug.freeze(false);
        await settle();
        sender.close();
        await linking.close();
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
        linking.showing();
        const before = lent.run.figures().places;
        const client = await clientOf(linking, 0x2010);
        const sender = client.sender();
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
        await client.forget();
        await settle();
        assert.equal(client.client.link.closed(), true);
        assert.equal(sender.closed(), true, 'both sides of the rings closed');
        assert.equal(served.roots(), 0, 'no root left open');
        await linking.bridge.link.call('graphics', 'forget', [0x3000]);
        await client.close();
        assert.deepEqual(lent.run.figures().places, before);
        served.close();
        await linking.close();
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
    const client = await clientOf(linking, 0x4000);
    const own = [0, 1, 2].map(()=>rootOn(data=>scope.onmessage({ data }),
        { api: 'd3d9', options: {} }));
    const through = [0, 1].map(()=>client.sender());
    const all = [...own, ...through];
    // Open, a ring's waits keep the process alive: closed however the test ends.
    t.after(async()=>{
        all.forEach(sender=>sender.close());
        await client.close();
        await linking.close();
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
    await client.forget();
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
});

// A root is still being made when its first batches come, and the memory's growth among them.
test('a frame sent after the guest\'s memory grew is played with nothing else told of it, its root'
    + ' ready or not', async()=>{
    const { scope, told, linking } = await openedWorker();
    const memory = new Uint8Array(new SharedArrayBuffer(1 << 16));
    const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {}, memory });
    try
    {
        const frames = ()=>told.filter(message=>message.type === 'frame').length;
        sender.grew(0, 1 << 17);
        const on = deviceOn(sender);
        await on.frame();
        await settle();
        assert.equal(frames(), 1);
        sender.grew(0, 1 << 18);
        await on.frame();
        await settle();
        assert.equal(frames(), 2);
    }
    finally
    {
        sender.close();
        await linking.close();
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
        let next = 0x10000;
        try
        {
            const on = deviceOn(sender, { allocate: (/** @type {number} */ bytes)=>{
                const address = next;
                next += Math.ceil(bytes / 0x1000) * 0x1000;
                sender.grew(0, next);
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
            await linking.close();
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
    Promise.all([import(workerData.runCache), import(workerData.cellar), import(workerData.opfs)])
        .then(async([{ openRunCache }, { openMemory }, { fakeOpfs }])=>{
            let opfs = fakeOpfs();
            const open = ()=>openRunCache({ memory: openMemory(workerData.memory).arena,
                store: opfs.root });
            let run = await open();
            let savedBefore = Infinity;
            const persist = ()=>{
                savedBefore = run.figures().saves.made;
                run.persist();
            };
            // The disk as the page left it, its files no longer open, once what it asked to be
            // written is.
            const killed = async()=>{
                for (let turn = 0; turn < 500 && !(run.figures().saves.made > savedBefore); turn++)
                {
                    await new Promise(go=>setTimeout(go, 10));
                }
                const left = opfs;
                opfs = fakeOpfs();
                const copy = async(from, to)=>{
                    for await (const [name, one] of from.entries())
                    {
                        if (one.kind === 'directory')
                        {
                            await copy(one, await to.getDirectoryHandle(name, { create: true }));
                            continue;
                        }
                        const file = await to.getFileHandle(name, { create: true });
                        const bytes = new Uint8Array(await (await one.getFile()).arrayBuffer());
                        const access = await file.createSyncAccessHandle();
                        access.write(bytes, { at: 0 });
                        access.close();
                    }
                };
                await copy(left.root, opfs.root);
                run = await open();
                parentPort.postMessage('killed');
            };
            let prefix;
            const serve = ()=>{
                const served = run.serve('scratch');
                prefix = served.prefix;
                parentPort.postMessage({ root: run.join().shared.root, prefix,
                    at: served.channel.byteOffset, length: served.channel.byteLength });
            };
            serve();
            // Closed, its channels wake who still waits for an answer: a run that left just now.
            const still = new Int32Array(new SharedArrayBuffer(4));
            parentPort.on('message', async asked=>(asked === 'serve' ? serve()
                : asked === 'persist' ? persist()
                : asked === 'killed' ? killed()
                : asked === 'busy' ? Atomics.wait(still, 0, 0, 4000)
                : parentPort.postMessage(asked === 'close' ? await run.close()
                    : run.under(prefix))));
        });`;

for (const killed of [false, true])
{
    test(`a bottle's pipelines are made as its next run loads${killed
        ? ', the one before it killed' : ''}, and its draws ask for no other`,
    { timeout: 60_000 }, async()=>{
    /** @type {Awaited<ReturnType<typeof lentKeeper>> | null} */
        let keeper = null;
        /**
         * A run's pipelines: made before it drew, made in all, handed over.
         * @param {boolean} rust @param {boolean} [endless]  no end comes to the run
         */
        const drawn = async(rust, endless = false)=>{
            const { gpu, scope, served, linking } = await openedWorker();
            linking.handlers.graphics.rust(rust);
            await (keeper ? keeper.lend(linking) : lentKeeper(linking).then(made=>{
                keeper = made;
            }));
            const made = ()=>gpu.count('createRenderPipeline')
                + gpu.count('createRenderPipelineAsync');
            for (let turn = 0; turn < 40 && served.ready()?.making !== 0; turn++)
            {
                await new Promise(go=>{
                    setTimeout(go, 10);
                });
            }
            const before = made();
            const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
            const { device } = deviceOn(sender);
            device.BeginScene();
            assert.equal(device.SetFVF(0x004 | 0x040), D3D_OK);
            assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(20 * 3),
                20), D3D_OK);
            device.EndScene();
            device.Present();
            sender.flush();
            // A root that leaves before its renderer came would leave its frame unplayed.
            for (let turn = 0; turn < 500 && (sender.behind() > 0
                || served.ready()?.asked === 0); turn++)
            {
                await settle();
            }
            const ready = served.ready()?.ready ?? -1;
            // The page is hidden as it is closed, and the run has no end.
            endless && linking.handlers.graphics.keep();
            endless && await /** @type {any} */ (keeper).killed();
            sender.close();
            await served.leave();
            await linking.close();
            assert.deepEqual(gpu.errors, []);
            return { before, asked: made() - before, ready };
        };
        try
        {
            for (const rust of killed ? [true] : [false, true])
            {
                const first = await drawn(rust, killed);
                assert.ok(first.asked > 0 && first.ready === 0, JSON.stringify(first));
                const second = await drawn(rust);
                assert.ok(second.before >= first.asked && second.ready > 0
                    && second.asked === 0, JSON.stringify([first, second]));
            }
        }
        finally
        {
            await /** @type {any} */ (keeper)?.close();
        }
    });
}

test('a list of one run\'s pipelines has another machine\'s first run make them before it draws',
    { timeout: 60_000 }, async()=>{
        // vs_2_0: dcl_position v0; mov oPos, v0. ps_2_0: def c0, 1, 0, 0, 0; mov oC0, c0.
        const vertex = Uint32Array.of(0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000,
            0x02000001, 0xc00f0000, 0x90e40000, 0xffff);
        const pixel = Uint32Array.of(0xffff0200, 0x05000051, 0xa00f0000, 0x3f800000, 0, 0, 0,
            0x02000001, 0x800f0800, 0xa0e40000, 0xffff);
        /** A run that has no disk, and what it lists. @param {Uint8Array} [given] */
        const played = async given=>{
            const { gpu, scope, served, linking } = await openedWorker();
            linking.handlers.graphics.rust(true);
            const keeper = await lentKeeper(linking, given ?? Uint8Array.of(1, 2, 3));
            const made = ()=>gpu.count('createRenderPipeline');
            const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
            const { device } = deviceOn(sender);
            /** @type {{ shader?: any }[]} */
            const [vs, ps] = [{}, {}];
            assert.equal(device.CreateVertexShader(vertex, vs), D3D_OK);
            assert.equal(device.CreatePixelShader(pixel, ps), D3D_OK);
            device.SetFVF(0x002);
            sender.flush();
            for (let turn = 0; turn < (given ? 300 : 0) && (served.ready()?.making !== 0
                || gpu.count('createRenderPipelineAsync') === 0); turn++)
            {
                await new Promise(go=>{
                    setTimeout(go, 10);
                });
            }
            const before = made();
            device.BeginScene();
            assert.ok(vs.shader && ps.shader);
            device.SetVertexShader(vs.shader);
            device.SetPixelShader(ps.shader);
            device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(12 * 3), 12);
            device.EndScene();
            device.Present();
            sender.flush();
            for (let turn = 0; turn < 500 && (sender.behind() > 0
                || served.ready()?.asked === 0); turn++)
            {
                await settle();
            }
            const list = await linking.bridge.link.call('graphics', 'debug', [{ pipelines: true }]);
            const figures = served.ready();
            sender.close();
            await served.leave();
            await linking.close();
            await keeper.close();
            assert.deepEqual(gpu.errors, []);
            return { list, figures, asked: made() - before };
        };
        const first = await played();
        assert.ok(first.asked > 0 && first.figures?.ready === 0, JSON.stringify(first.figures));
        assert.ok(first.list instanceof Uint8Array && first.list.length > 100);
        const second = await played(first.list);
        assert.deepEqual([second.asked, second.figures?.ready, second.figures?.refused],
            [0, second.figures?.asked, 0]);
    });

test('a run\'s GPU device goes though something of it never ends', async t=>{
    const said = t.mock.method(console, 'error', ()=>{});
    // A renderer that never comes: its root can be neither made nor ended.
    const never = { d3d9: ()=>new Promise(()=>{}) };
    const { gpu, scope, served, linking } = await openedWorker(undefined, undefined, undefined,
        undefined, /** @type {any} */ (never));
    const gone = { times: 0 };
    Object.assign(gpu.device, { destroy: ()=>{
        gone.times++;
    } });
    const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
    await settle();
    await served.leave();
    assert.equal(gone.times, 1);
    assert.match(said.mock.calls.map(({ arguments: [line] })=>line).join(),
        /waiting for its roots to end was given up/);
    sender.close();
    await linking.close();
});

for (const how of /** @type {const} */ (['close', 'busy']))
{
    test(`a run lets its GPU device go at once where its cache is ${how === 'close' ? 'closed'
        : 'busy, as with waiting for it'}`, { timeout: 60_000 }, async context=>{
        const { gpu, scope, served, linking } = await openedWorker();
        const gone = { times: 0 };
        Object.assign(gpu.device, { destroy: ()=>{
            gone.times++;
        } });
        const keeper = await lentKeeper(linking);
        const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
        const { device } = deviceOn(sender);
        device.BeginScene();
        device.SetFVF(0x004 | 0x040);
        device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(20 * 3), 20);
        device.EndScene();
        device.Present();
        sender.flush();
        for (let turn = 0; turn < 500 && (sender.behind() > 0
        || served.ready()?.asked === 0); turn++)
        {
            await settle();
        }
        await keeper[how]();
        const given = context.mock.method(console, 'error', ()=>{});
        sender.close();
        const left = served.leave();
        for (let turn = 0; turn < 500 && gone.times === 0; turn++)
        {
            await settle();
        }
        assert.equal(gone.times, 1);
        assert.equal(given.mock.callCount(), 0, 'with no wait for the cache given up');
        how === 'busy' && await keeper.close();
        await left;
        await linking.close();
    });
}

// The renderer's in JavaScript: the core in Rust keeps what these hold in its own memory.
test('the backend\'s scratches are held in the run\'s cache under names the run hands it, '
+ 'counted there, and it draws as with plain ones', { timeout: 60_000 }, async()=>{
    const { scope, served, linking } = await openedWorker();
    linking.handlers.graphics.rust(false);
    const keeper = await lentKeeper(linking);
    const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
    try
    {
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
        const held = await keeper.under();
        const { prefix } = keeper;
        assert.match(prefix, /^scratch\/\d+\/$/, 'an owner of the run\'s, numbered there');
        assert.equal(held.bodies, 3, 'and the reserve');
        assert.equal(held.hotBytes, figures.heldBytes + RESERVE_BYTES,
            'counted under the backend\'s names');
    }
    finally
    {
        sender.close();
        await linking.close();
        await keeper.close();
    }
});

test('a root that ends while a frame of it waits for its pipelines keeps what that frame reads'
+ ' until it is submitted, and then lets all of it go', async()=>{
/**
 * What a frame's submit wrote to the GPU, its root ended or not while it waited. The core in
 * Rust has read all of it by then, and holds no room for it.
 *
 * @param {boolean} ends @param {boolean} rust
 */
    const writtenBy = async(ends, rust)=>{
        const gpu = createFakeDevice({ pipelineDelayMs: 50 });
        /** The rooms the worker holds now, by the name asked. @type {Set<string>} */
        const held = new Set();
        const { scope, served, linking } = await openedWorker(gpu, (key, size, urgent)=>{
            const got = roomyHold(`ends-${ends}-${rust}/${key}`, size, urgent);
            held.add(key);
            return got && { bytes: got.bytes, release: ()=>{
                held.delete(key);
                got.release();
            } };
        });
        linking.handlers.graphics.rust(rust);
        const sender = rootOn(data=>scope.onmessage({ data }), { api: 'd3d9', options: {} });
        try
        {
            const { device } = deviceOn(sender);
            device.BeginScene();
            assert.equal(device.SetFVF(0x004 | 0x040), D3D_OK);
            assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1,
                new Uint8Array(20 * 3).fill(7), 20), D3D_OK);
            device.EndScene();
            void device.Present();
            sender.flush();
            await settle();
            const rooms = ()=>[...held].filter(key=>key.startsWith('d3d/')).length;
            assert.deepEqual([gpu.count('submit'), rooms()], [0, rust ? 0 : 1], 'the frame waits');
            if (ends)
            {
                sender.close();
                await settle();
                assert.deepEqual([served.roots(), gpu.count('submit')], [0, 0]);
            }
            await new Promise(resolve=>setTimeout(resolve, 200));
            assert.ok(gpu.count('submit') > 0, 'submitted once its pipelines came');
            assert.equal(rooms(), ends || rust ? 0 : 1);
            return gpu.of('writeBuffer').map(({ bytes })=>Buffer.from(bytes).toString('hex'));
        }
        finally
        {
            sender.close();
            await linking.close();
        }
    };
    for (const rust of [false, true])
    {
        const whole = await writtenBy(false, rust);
        assert.ok(whole.some(bytes=>/[^0]/.test(bytes)));
        assert.deepEqual(await writtenBy(true, rust), whole);
    }
});

test('debug calls and deferred events use the run link without message listeners', async t=>{
    const { linking, posted } = await openedWorker();
    t.after(()=>linking.close());
    /** @type {string[]} */
    const changes = [];
    const debug = liveDumpOf(linking.bridge, { pause: ()=>{ changes.push('pause'); },
        resume: ()=>{ changes.push('resume'); }, paused: ()=>false });
    await assert.rejects(debug.dumpFrames(2), /dumpFrames: .* draws in Rust/);
    linking.handlers.graphics.rust(false);
    assert.equal(await debug.dumpFrames(2), 2);
    assert.deepEqual((await debug.devices()).devices, []);
    assert.deepEqual(await Promise.all([debug.shader('vs1'), debug.shader('ps2')]), [null, null]);
    assert.deepEqual(await debug.captured(), { counts: null });
    assert.deepEqual(changes, []);
    assert.equal(await debug.snapshot('t7'), 't7');
    const { parent } = await linking.run;
    const data = new Uint8Array(512 * 512).fill(9);
    parent.tell('debug', 'snapped', ['t7', { width: 512, height: 512, format: 'r8unorm',
        data }]);
    parent.tell('debug', 'dumped', [['done'], 17]);
    await settle();
    assert.deepEqual(debug.dumped(), { lines: ['done'], frame: 17 });
    assert.deepEqual(debug.snapped('t7')?.data, data);
    assert.equal(posted.some(message=>message.type === 'debug'), false);
});

test('closing the graphics link returns its place and the frame bell once both sides stop',
    async()=>{
        const before = lent.run.figures().places;
        const { served, linking } = await openedWorker();
        try
        {
            const show = linking.showing();
            show(7);
            assert.equal(linking.showing(), show, 'same sender, no second initialization');
            await linking.shows.call('graphics', 'frames', ['count']);
            assert.ok(lent.run.figures().places.runBytes > before.runBytes);
        }
        finally
        {
            served.close();
            await Promise.all([linking.close(), linking.close()]);
        }
        assert.throws(()=>linking.showing(), /link closed/);
        assert.deepEqual(lent.run.figures().places, before);
    });

test('the display bell releases successive bitmaps without a new watcher', async()=>{
    const worker = await presentingWorker();
    try
    {
        let serial = 0;
        const show = async()=>{
            for (let k = 0; k < 12; k++)
            {
                await worker.present();
                worker.take(++serial);
                await settle();
            }
        };
        await show();
        const bytes = await bytesMadeIn('remote/worker.js', show, { windows: 5, interval: 64 });
        assert.equal(worker.frames().length, serial);
        assert.ok(bytes / 12 < 1750, `${bytes / 12} bytes a bitmap`);
    }
    finally
    {
        await worker.close();
    }
});

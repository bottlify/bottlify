/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { testScratch } from '../../cache/testing.fixture.js';
import { createPresenter } from '../webgpu/internal/presenter.js';
import { markWorkerFrame, publishFigures } from '../figures.js';
import assert from 'node:assert/strict';
import { OWNS_NAMES, connectGraphicsWorker, lendBackend, lentOf, toldFrames } from './connect.js';
import { PLAYED_APIS } from './apis.js';
import { createDirectDraw } from '../ddraw/objects.js';
import { processDisplay } from './pictures.js';
import { staleMemory } from '../../../system/stale-memory.fixture.js';
import { SAID_STRINGS, sharedNow } from './channel.js';
import { FRAME, KIND, openRingIn, openRingOut, ringsAt } from './ring.js';
import { SHOWN_BYTES, openShown } from './shown.js';
import { createArrivals } from '../../../host/arrivals.js';
import { leaveRun, openGraphicsWorker } from '../../../host/graphics-worker.js';
import { openRunCache } from '../../../process/run-cache.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { lendingOver } from './lending.fixture.js';
import { linkSide } from '../../../system/run-link.js';
import { GRAPHICS_LINK } from './worker.js';
import { ThreadRunsOn, createLinkMemory, linkBytes } from '@bottlify/cellar';
import { bringDrawingApis } from '../api-code.fixture.js';

await bringDrawingApis();

/**
 * The run's memory every root's rings and lending are placed in, and the RAM it
 * lends from with its frame table, as a process in a space has them.
 */
const testRun = await lendingOver(0x50000, 0x10000, 16);
/** What a test's roots placed and gave back: once each, whichever connection ends first. */
const givenBack = new Set();

/**
 * Answers a root's first fence, as the worker does once it played what came before.
 *
 * @param {any} places @param {any} [run]
 */
const playedAll = (places, run = testRun.run)=>tell({ places }, { type: 'fenced', serial: 1 }, run);

/**
 * Record control calls in tests of the sender alone. Tests of both ends
 * supply the link in the run and record worker messages separately.
 *
 * @param {Omit<Parameters<typeof connectGraphicsWorker>[0], 'link'> &
 *     { link?: import('./connect.js').WorkerLink }} options
 */
function testConnection(options){
    const link = options.link ?? { handlers: {},
        link: /** @type {any} */ ({
            figures: ()=>({ calls: 0, promiseCalls: 0 }),
            call: async(/** @type {string} */ _, /** @type {string} */ method,
                /** @type {any[]} */ args)=>void /** @type {any} */ (
                options.worker).posted.push({ type: method, args }),
            /** @param {string} target @param {string} method @param {any[]} args */
            tell(target, method, args){
                assert.equal(target, 'graphics');
                const [first, at, length, number] = args;
                const fields = method === 'memory' ? { root: first, at, length, number }
                    : method === 'showing' ? { buffer: options.run.memory.buffer, at: first }
                        : method === 'frames' ? { frames: first } : first;
                /** @type {any} */ (options.worker).posted.push({ type: method, ...fields });
            },
        }) };
    const end = connectGraphicsWorker({ ...options, link });
    const { dispose, root: make } = end;
    /** The roots made through this end, of a worker others may share. @type {any[]} */
    const made = [];
    end.root = (api, factory, services, ...rest)=>{
        const { posted } = /** @type {any} */ (options.worker);
        const before = posted.length;
        try
        {
            // An engine that keeps no watch.
            return make(api, factory, { watchWrites: ()=>null, ...services }, ...rest);
        }
        finally
        {
            // One refused here is the worker's all the same.
            made.push(...posted.slice(before).filter((/** @type {any} */ one)=>
                one.type === 'root' && one.places));
        }
    };
    end.dispose = ()=>{
        const gone = dispose();
        for (const root of made.splice(0))
        {
            if (!root.ended)
            {
                playedAll(root.places, options.run);
            }
        }
        return gone;
    };
    return end;
}

/**
 * A connection whose roots lend from `testRun`, as the engine's do (a root lends or
 * is not made). Its dispose gives back its roots' lendings, as the worker would.
 *
 * @param {Omit<Parameters<typeof testConnection>[0], 'run'>} options
 */
const connectIn = options=>{
    const end = testConnection({ run: testRun.run, sharedMemory: ()=>testRun.ram,
        framesAt: ()=>testRun.frames, ramInRun: ()=>true, holdPages: ()=>({ lend: -1 }),
        ...options });
    const dispose = end.dispose;
    end.dispose = async()=>{
        await dispose();
        const worker = /** @type {any} */ (options.worker);
        for (const root of worker?.posted?.filter((/** @type {any} */ one)=>one.type === 'root')
            ?? [])
        {
            // The lending only: a ring's place may still be read by this side's reader,
            // which the worker's end, not this one, lets go of.
            for (const at of root.lending ? [root.lending.at] : [])
            {
                if (!givenBack.has(at))
                {
                    givenBack.add(at);
                    testRun.run.give(at);
                }
            }
        }
    };
    return end;
};

/** A program's memory of its own, for a root that records. */
const programMemory = ()=>portOver(new Uint8Array(1 << 16));

/** A worker's end as `connectGraphicsWorker` and `openGraphicsWorker` see it. */
/**
 * Every message posted on this thread's ports delivered: turns of the event
 * loop, each delivering what the turn before posted -- not a 10 ms timer, which
 * a thread kept off its core can find due in the turn that delivers them, and
 * run first.
 */
async function delivered(){
    for (let turn = 0; turn < 20; turn++)
    {
        await new Promise(resolve=>setImmediate(resolve));
    }
}

/**
 * Says `message` on a root's ring back, as its played side in the worker would.
 *
 * @param {any} root  the `root` message the worker was sent @param {any} message
 * @param {any} [run]  the run its rings lie in
 */
function tell(root, message, run = testRun.run){
    const { replies } = ringsAt(run.memory, root.places);
    const back = openRingOut(replies, { strings: SAID_STRINGS });
    back.writer.value(message, ()=>undefined);
    back.publish(KIND.VALUE, 0);
}

function fakeWorker(){
    const target = new EventTarget();
    /** @type {any[]} */
    const posted = [];
    return {
        posted,
        terminated: false,
        /** @param {any} message */
        postMessage(message){
            posted.push(message);
        },
        /** @param {any} data */
        answer(data){
            target.dispatchEvent(Object.assign(new Event('message'), { data }));
        },
        /** @param {string} type @param {any} listener */
        addEventListener: (type, listener)=>target.addEventListener(type, listener),
        /** @param {string} type @param {any} listener */
        removeEventListener: (type, listener)=>target.removeEventListener(type, listener),
        terminate(){
            this.terminated = true;
        },
    };
}

/** A GPU device's surface as far as a frame's copy goes. */
function fakeDevice(){
    /** @type {any[]} */
    const calls = [];
    return {
        calls,
        /** @param {any} descriptor */
        createTexture: descriptor=>({ descriptor, createView: ()=>({ view: true }),
            destroy: ()=>calls.push('destroy') }),
        queue: {
            /** @param {...any} args */
            writeTexture: (...args)=>calls.push(['writeTexture', ...args]),
            /** @param {...any} args */
            copyExternalImageToTexture: (...args)=>calls.push(['copyExternal', ...args]),
        },
    };
}

/** @param {{ measurements: () => any }} end @returns {any[]} */
const sendersOf = end=>end.measurements();
/** Tells the worker of OpenGL's roots, as the first batch of each does. @param {any} end */
const opened = end=>sendersOf(end).forEach(sender=>sender.opened());

test('a frame the worker found no room for in the run\'s cache is a loss here', async()=>{
    const worker = fakeWorker();
    /** @type {any[][]} */
    const said = [];
    const end = connectIn({ worker, device: fakeDevice(), presentTo: ()=>{},
        divergence: (...seen)=>said.push(seen) });
    end.root('d3d9', ()=>({}), { guest: programMemory() }, null);
    worker.answer({ type: 'unshown', message: 'a frame of 64 bytes found no room' });
    assert.deepEqual(said, [['graphics', 'a frame of 64 bytes found no room', 'loss']]);
    await end.dispose();
});

test('a bitmap reads its own timing before acknowledgement, even if presentation fails',
    async t=>{
        const worker = fakeWorker();
        /** @type {(event: { data: any }) => void} */
        let receive = ()=>{};
        worker.addEventListener = (type, listener)=>{ receive = listener; };
        let refuse = false;
        const end = connectIn({ worker, device: fakeDevice(), presentTo: ()=>{
            if (refuse)
            {
                throw new Error('display stopped');
            }
        } });
        t.after(()=>end.dispose());
        const { buffer, at } = worker.posted.find(message=>message.type === 'showing');
        const shown = openShown(buffer, at);
        const bitmap = { width: 2, height: 2, close(){} };
        const frame = { type: 'frame', bitmap, frameIndex: 4, format: 'bgra8unorm', serial: 1 };
        const now = sharedNow();
        shown.sent(1, now - 7, now - 10, { count: 1, ms: 7.126, maxMs: 6, early: 2 });
        receive({ data: frame });
        assert.equal(shown.serial(), 1);
        shown.sent(2, now, now - 20, { count: 2, ms: 15, maxMs: 8, early: 3 });
        const taken = end.diagnostics().handoff;
        assert.equal(taken?.waitedMs, 3);
        assert.ok((taken?.thereMs ?? 0) >= 7);
        assert.deepEqual(taken?.back, { count: 1, ms: 7.13, maxMs: 6, early: 2 });
        refuse = true;
        assert.throws(()=>receive({ data: { ...frame, serial: 2 } }), /display stopped/);
        assert.equal(shown.serial(), 2, 'the sender can still advance');
    });

test('a bitmap arrives without a copy of the message fields', async t=>{
    const worker = fakeWorker();
    /** @type {(event: { data: any }) => void} */
    let receive = ()=>{};
    worker.addEventListener = (type, listener)=>{ receive = listener; };
    const device = fakeDevice();
    let seen = 0;
    device.queue.copyExternalImageToTexture = ()=>0;
    const end = connectIn({ worker, device, presentTo: frame=>{ seen = frame.frameIndex; } });
    t.after(()=>end.dispose());
    const event = { data: { type: 'frame', source: 3, frameIndex: 0, format: 'bgra8unorm',
        bitmap: { width: 2, height: 2, close: ()=>{} }, dropped: 0, waitedMs: 0 } };
    const made = await bytesPerCall(()=>{
        event.data.frameIndex++;
        receive(event);
    });
    assert.equal(seen, event.data.frameIndex);
    assert.ok(made < 24, `${made} bytes a bitmap`);
});

test('a frame the worker sends back is presented as one drawn here, its texture kept', async()=>{
    const worker = fakeWorker();
    const device = fakeDevice();
    /** @type {any[]} */
    const shown = [];
    const end = connectIn({ worker, device, presentTo: frame=>shown.push({ ...frame }) });
    const pixels = new Uint8Array(256 * 2);
    worker.answer({ type: 'frame', pixels, bytesPerRow: 256, width: 2, height: 2, frameIndex: 4,
        format: 'bgra8unorm' });
    let closed = false;
    worker.answer({ type: 'frame', bitmap: { width: 2, height: 2, close: ()=>{
        closed = true;
    } }, frameIndex: 5, format: 'bgra8unorm' });
    assert.deepEqual(shown.map(frame=>frame.frameIndex), [4, 5]);
    assert.equal(shown[0].surface, shown[1].surface, 'one texture for frames of one size');
    assert.equal(shown[0].surface.format, 'bgra8unorm');
    assert.deepEqual(device.calls.map(call=>call[0]), ['writeTexture', 'copyExternal']);
    assert.ok(closed, 'the picture is given back once copied');
    await end.dispose();
    assert.ok(device.calls.includes('destroy'));
});

test('a frame\'s way from the worker is timed: waiting there, coming here, shown, said taken',
    async()=>{
        const worker = fakeWorker();
        const end = connectIn({ worker, device: fakeDevice(), presentTo: ()=>{} });
        /** @param {Record<string, any>} times */
        const frame = times=>worker.answer({ type: 'frame', pixels: new Uint8Array(256 * 2),
            bytesPerRow: 256, width: 2, height: 2, frameIndex: 1, format: 'bgra8unorm', ...times });
        assert.equal(end.diagnostics().handoff, null, 'no frame yet: not measured');
        frame({});
        assert.equal(end.diagnostics().handoff, null, 'a frame without its times says none');
        frame({ sentAt: sharedNow() - 7, waitedMs: 3, back: { count: 1, ms: 2, maxMs: 2 } });
        const handoff = end.diagnostics().handoff;
        assert.equal(handoff?.frames, 1);
        assert.equal(handoff?.waitedMs, 3);
        assert.ok((handoff?.thereMs ?? 0) >= 7, 'from when it went to when it came');
        assert.ok((handoff?.showMs ?? -1) >= 0);
        assert.deepEqual(handoff?.back, { count: 1, ms: 2, maxMs: 2 });
        await end.dispose();
    });

test('a frame shown is said taken where the worker reads it, its bell rung, and nothing posted',
    async()=>{
        const worker = fakeWorker();
        const end = connectIn({ worker, device: fakeDevice(), presentTo: ()=>{} });
        try
        {
            const given = worker.posted.filter(message=>message.type === 'showing');
            assert.equal(given.length, 1, 'given once, as the worker is joined');
            const { buffer, at } = given[0];
            assert.ok(buffer instanceof SharedArrayBuffer);
            const shown = openShown(buffer, at);
            const rung = shown.bell.seen();
            const before = worker.posted.length;
            const now = sharedNow();
            worker.answer({ type: 'frame', pixels: new Uint8Array(256 * 2), bytesPerRow: 256,
                width: 2, height: 2, frameIndex: 4, format: 'bgra8unorm', serial: 7 });
            assert.equal(shown.serial(), 7, 'the frame named');
            assert.ok(shown.time() >= now, 'and when');
            assert.notEqual(shown.bell.seen(), rung, 'the bell rung');
            assert.equal(worker.posted.length, before, 'no message');
            const second = connectIn({ worker, device: fakeDevice(), presentTo: ()=>{} });
            assert.equal(worker.posted.filter(message=>message.type === 'showing').length, 1,
                'a second process on the worker shares the place, as it shares the picture');
            await second.dispose();
        }
        finally
        {
            await end.dispose();
        }
    });

test('the worker writes into each process layer and a refused resize leaves it up', async t=>{
    const worker = fakeWorker();
    const gpu = fakeDevice();
    let copies = 0;
    const device = { ...gpu, queue: { ...gpu.queue, submit(){} },
        createCommandEncoder: ()=>({ copyTextureToTexture(){ copies++; }, finish(){} }) };
    /** @type {any[]} */
    const seen = [];
    const presenter = createPresenter({ device, queue: device.queue, windows: ()=>[],
        scratches: testScratch, presentTo: frame=>seen.push(frame.surface.texture) });
    t.after(()=>presenter.dispose());
    const end = connectIn({ worker, device, presentTo: presenter.show,
        uploadLayer: presenter.uploadLayer });
    t.after(()=>end.dispose());
    let closed = 0;
    const send = (/** @type {number} */ source, width = 2)=>worker.answer({
        type: 'frame', source, frameIndex: closed + 1, format: 'bgra8unorm',
        bitmap: { width, height: 2, close(){ closed++; } },
    });
    send(1);
    send(2);
    send(1);
    assert.equal(copies, 0, 'no second submission to keep the picture');
    assert.notEqual(seen[0], seen[1]);
    assert.equal(seen[2], seen[0]);
    device.queue.copyExternalImageToTexture = ()=>{
        throw Object.assign(new Error(), { name: 'InvalidStateError' });
    };
    send(1, 4);
    assert.equal(closed, 4);
    assert.equal(seen.length, 3);
    const run = testRun.run;
    const at = run.place(512);
    t.after(()=>run.give(at));
    const display = processDisplay(run, device, presenter.show, 1, presenter.uploadLayer);
    t.after(()=>display.dispose());
    display.handlers.frame(at, 512, 2, 2, 256, 'bgra8unorm', 5);
    assert.equal(seen[3], seen[0], 'the old layer is still the target');
    assert.equal(copies, 0);
    assert.equal(device.calls.filter(call=>call === 'destroy').length, 1, 'refused texture');
    presenter.forget(1);
    presenter.forget(2);
    assert.equal(device.calls.filter(call=>call === 'destroy').length, 3, 'both layers');
});

test('a frame the worker counted is presented with no picture, and nothing is drawn', async()=>{
    const worker = fakeWorker();
    const device = fakeDevice();
    /** @type {any[]} */
    const shown = [];
    const end = connectIn({ worker, device, presentTo: frame=>shown.push({ ...frame }),
        source: 3 });
    worker.answer({ type: 'frame', frameIndex: 9, source: 3 });
    assert.deepEqual(shown, [{ surface: null, frameIndex: 9, source: 3 }]);
    assert.deepEqual(device.calls, [], 'no texture made or written');
    await end.dispose();
});

test('a picture this thread\'s device refuses has the worker send bytes from the next frame on',
    async()=>{
        const worker = fakeWorker();
        const device = fakeDevice();
        const refusal = Object.assign(new Error('External image state is not valid'),
            { name: 'InvalidStateError' });
        let external = /** @type {any} */ (null);
        device.queue.copyExternalImageToTexture = source=>{
            external = source;
            throw refusal;
        };
        /** @type {any[]} */
        const shown = [];
        const end = connectIn({ worker, device, presentTo: frame=>shown.push({ ...frame }) });
        let closed = false;
        const bitmap = { width: 2, height: 2, close: ()=>{
            closed = true;
        } };
        worker.answer({ type: 'frame', bitmap, frameIndex: 1, format: 'bgra8unorm' });
        assert.equal(shown.length, 0, 'the refused frame is not shown');
        assert.ok(closed, 'and its picture is given back');
        assert.equal(external.source, null, 'the queue input releases the refused bitmap');
        const told = worker.posted.filter(message=>message.type !== 'showing');
        assert.deepEqual(told.map(message=>message.type), ['frames']);
        assert.equal(told[0].frames, 'pixels');
        worker.answer({ type: 'frame', pixels: new Uint8Array(256 * 2), bytesPerRow: 256,
            width: 2, height: 2, frameIndex: 2, format: 'bgra8unorm' });
        assert.deepEqual(shown.map(frame=>frame.frameIndex), [2]);
        assert.equal(worker.posted.filter(message=>message.type === 'frames').length, 1,
            'asked once');
        await end.dispose();
    });

/**
 * The run's link to a graphics worker, both sides here in the run's memory: `link` this
 * thread's (`WorkerLink`), `worker` the worker's side, whose `said` keeps what it was told.
 */
function linkedWorker(){
    const shape = { capacity: 64 << 10, stash: 4 << 10 };
    const ends = createLinkMemory({ ...shape, memory: testRun.run.memory,
        at: testRun.run.place(linkBytes(shape)) });
    /** @type {Record<string, any>} */
    const handlers = {};
    /** @type {any[][]} */
    const said = [];
    // Both sides as core opens every link of the run (`linkSide`).
    const lost = (/** @type {string} */ detail)=>assert.fail(detail);
    const workerSide = linkSide({ lost, handlers: { graphics: {
        backend: (/** @type {any} */ cache)=>said.push(['backend', cache]),
        root: (/** @type {any} */ root)=>said.push(['root', root]),
        showing: (/** @type {number} */ at)=>said.push(['showing', at]),
        frames: (/** @type {string} */ mode)=>said.push(['frames', mode]),
        memory: (/** @type {number} */ root, /** @type {number} */ at,
            /** @type {number} */ length, /** @type {number} */ number)=>
            said.push(['memory', root, at, length, number]),
    } } });
    const worker = workerSide.open(testRun.run.link(ends.b, workerSide.handlers, GRAPHICS_LINK));
    const thisSide = linkSide({ lost, handlers });
    return { link: { link: thisSide.open(testRun.run.link(ends.a, thisSide.handlers)), handlers },
        worker, said };
}

test('on the run\'s link a frame read back comes as its place in the run\'s memory and is read'
    + ' there, where frames are said taken is told there, and nothing is posted', async()=>{
    const worker = fakeWorker();
    const device = fakeDevice();
    const linked = linkedWorker();
    /** @type {any[]} */
    const shown = [];
    const end = connectIn({ worker, link: linked.link, device,
        presentTo: frame=>shown.push({ ...frame }) });
    try
    {
        linked.worker.pump();
        assert.equal(linked.said.length, 1, 'where frames are said taken, told once');
        const [[what, at]] = linked.said;
        assert.equal(what, 'showing');
        const taken = openShown(/** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (
            testRun.run.memory.buffer)), at);
        // A frame of 2 by 2, its rows 256 bytes apart, where the worker's cache holds it.
        const place = testRun.run.place(512);
        new Uint8Array(testRun.run.memory.buffer, place, 512).fill(0x5a);
        linked.worker.tell('display', 'format', ['bgra8unorm']);
        linked.worker.tell('display', 'frame', [4, -1, place, 256, 2, 2, 1, 7, sharedNow(), 3,
            0, 0, 0, 0, 0]);
        linked.worker.tell('display', 'frame', [5, 0x30, -1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0]);
        linked.link.link.pump();
        assert.deepEqual(shown.map(frame=>frame.frameIndex), [4, 5]);
        assert.equal(shown[0].surface.format, 'bgra8unorm', 'in the format told before it');
        const [, , bytes, layout, size] = device.calls[0];
        assert.equal(device.calls[0][0], 'writeTexture');
        assert.deepEqual([bytes.length, bytes[0], bytes[511], layout.bytesPerRow, size],
            [512, 0x5a, 0x5a, 256, [2, 2]], 'its bytes read where they lie');
        assert.equal(taken.serial(), 7, 'and said taken');
        assert.deepEqual(shown[1], { surface: null, frameIndex: 5, source: 0x30 },
            'a frame counted, with no picture');
        assert.equal(end.diagnostics().handoff?.waitedMs, 3, 'its way timed');
        assert.equal(end.diagnostics().dropped, 1);
        assert.equal(end.diagnostics().sent.waitedMs, 0);
        const { calls, promiseCalls } = linked.link.link.figures();
        assert.deepEqual(end.diagnostics().link, { calls, promiseCalls });
        // A picture this thread's device refuses: bytes from the next frame on, told there.
        device.queue.copyExternalImageToTexture = ()=>{
            throw Object.assign(new Error('External image state is not valid'),
                { name: 'InvalidStateError' });
        };
        worker.answer({ type: 'frame', bitmap: { width: 2, height: 2, close: ()=>{} },
            frameIndex: 6, format: 'bgra8unorm' });
        linked.worker.pump();
        assert.deepEqual(linked.said.at(-1), ['frames', 'pixels']);
        assert.deepEqual(worker.posted.filter(message=>message.type !== 'root'), [],
            'nothing posted to the worker');
        testRun.run.give(place);
    }
    finally
    {
        await end.dispose();
        linked.worker.close();
    }
});

test('on the run\'s link the worker\'s GPU lost, a frame refused and one unshown are each a loss'
    + ' here, an answer owed for long a word', async()=>{
    const worker = fakeWorker();
    const linked = linkedWorker();
    /** @type {any[][]} */
    const said = [];
    let lost = 0;
    const end = connectIn({ worker, link: linked.link, device: fakeDevice(), presentTo: ()=>{},
        divergence: (...seen)=>said.push(seen), lost: ()=>lost++ });
    try
    {
        linked.worker.tell('display', 'unshown', ['a frame of 64 bytes found no room']);
        linked.worker.tell('display', 'late', ['the GPU has owed a pipeline for 5 s']);
        linked.worker.tell('display', 'refused', ['Invalid CommandBuffer', 256]);
        linked.worker.tell('display', 'lost', ['unknown', 'the adapter went away', ['buffer 1']]);
        linked.link.link.pump();
        assert.deepEqual(said, [
            ['graphics', 'a frame of 64 bytes found no room', 'loss'],
            ['graphics', 'the GPU has owed a pipeline for 5 s'],
            ['graphics', 'the GPU refused a frame: Invalid CommandBuffer (x256)', 'loss'],
            ['graphics', 'the GPU device was lost (unknown): the adapter went away; last made:'
                + ' buffer 1', 'loss'],
        ]);
        assert.equal(lost, 1);
    }
    finally
    {
        await end.dispose();
        linked.worker.close();
    }
});

test('on the run\'s link the GPU lost with more made before it than the link gathers is said'
    + ' whole', async()=>{
    const worker = fakeWorker();
    const linked = linkedWorker();
    /** @type {string[]} */
    const said = [];
    const end = connectIn({ worker, link: linked.link, device: fakeDevice(), presentTo: ()=>{},
        divergence: (_api, detail)=>said.push(detail), lost: ()=>{} });
    try
    {
        const made = Array.from({ length: 6000 }, (_, i)=>`texture ${i} of 1024 by 1024`);
        linked.worker.tell('display', 'lost', ['unknown', 'the adapter went away', made]);
        linked.link.link.pump();
        assert.equal(said.length, 1);
        assert.ok(said[0].endsWith('texture 5999 of 1024 by 1024'), 'all it made, said');
    }
    finally
    {
        await end.dispose();
        linked.worker.close();
    }
});

test('on the run\'s link a lending root is told of the guest\'s memory as its place in the run\'s'
    + ' memory, and nothing is told or posted of its growth', t=>{
    const worker = fakeWorker();
    const linked = linkedWorker();
    /** @type {(() => void)[]} */
    const growth = [];
    // The RAM as the memory layer hands it after a growth: a view of the memory as it is now.
    const ram = ()=>new Uint8Array(testRun.run.memory.buffer, testRun.ram.byteOffset,
        testRun.ram.length);
    const end = connectIn({ worker, link: linked.link, sharedMemory: ram,
        memoryGrown: listener=>growth.push(listener) });
    t.after(async()=>{
        const gone = end.dispose();
        playedAll(root.places);
        await gone;
        linked.worker.close();
    });
    end.root('d3d9', ()=>({}), { vertexShaderVersion: { major: 2, minor: 0 },
        guest: programMemory(), gamma: { applies: ()=>true, set(){} } }, null);
    growth.forEach(grew=>grew());
    linked.worker.pump();
    assert.deepEqual(worker.posted.map(posted=>posted.type), []);
    const root = linked.said.find(([what])=>what === 'root')?.[1];
    assert.ok(root);
    t.after(()=>testRun.run.give(root.lending.at));
    assert.deepEqual(root.memory, { at: testRun.ram.byteOffset, length: testRun.ram.length });
    assert.ok(!('memory' in root.lending));
    assert.deepEqual(linked.said.map(([what])=>what).sort(), ['root', 'showing']);
});

test('two processes on one graphics worker show its frame once, and say so once', async()=>{
    const worker = fakeWorker();
    /** @type {string[]} */
    const shown = [];
    let lost = 0;
    /** @param {string} who */
    const connect = who=>connectIn({ worker, device: fakeDevice(),
        presentTo: ()=>shown.push(who), lost: ()=>lost++ });
    const parent = connect('parent');
    const child = connect('child');
    const [{ buffer, at }] = worker.posted.filter(message=>message.type === 'showing');
    const taken = openShown(buffer, at);
    /** @param {number} frameIndex */
    const frame = frameIndex=>worker.answer({ type: 'frame', pixels: new Uint8Array(256 * 2),
        bytesPerRow: 256, width: 2, height: 2, frameIndex, format: 'bgra8unorm',
        serial: frameIndex });
    const rung = taken.bell.seen();
    frame(1);
    assert.deepEqual(shown, ['child'], 'the newest process shows it, the other does not');
    assert.equal(taken.bell.seen() - rung, 1, 'the worker is told once, so it sends the next once');
    worker.answer({ type: 'lost', reason: 'unknown' });
    assert.equal(lost, 2, 'every process loses what it drew there');
    await child.dispose();
    frame(2);
    assert.deepEqual(shown, ['child', 'parent'], 'once the child is gone the parent shows them');
    assert.equal(taken.serial(), 2);
    await parent.dispose();
    frame(3);
    assert.equal(shown.length, 2, 'nothing listens once both are gone');
});

test('a process that drew on the worker shows its frames over one that did not', async()=>{
    const worker = fakeWorker();
    /** @type {string[]} */
    const shown = [];
    /** @param {string} who */
    const connect = who=>connectIn({ worker, device: fakeDevice(),
        presentTo: ()=>shown.push(who) });
    const game = connect('game');
    game.root('d3d9', ()=>({}), { guest: programMemory() }, null);
    const helper = connect('helper');
    try
    {
        worker.answer({ type: 'frame', pixels: new Uint8Array(256 * 2), bytesPerRow: 256,
            width: 2, height: 2, frameIndex: 1, format: 'bgra8unorm' });
        assert.deepEqual(shown, ['game']);
    }
    finally
    {
        // The game first: the helper's would give back what the game still lends from.
        await game.dispose();
        await helper.dispose();
    }
});

test('the worker\'s GPU going away is told, and a root is made over two rings of its own',
    async()=>{
        const worker = fakeWorker();
        let lost = 0;
        const end = connectIn({ worker, lost: ()=>lost++ });
        worker.answer({ type: 'lost', reason: 'unknown' });
        assert.equal(lost, 1);
        const root = end.root('d3d9', (/** @type {any} */ services)=>({
            services,
            Hello: ()=>0,
        }), { vertexShaderVersion: { major: 2, minor: 0 }, guest: portOver(new Uint8Array(0x10000)),
            gamma: { applies: ()=>true, set(){} } }, null);
        assert.equal(root.Hello(), 0);
        const message = worker.posted.find(posted=>posted.type === 'root');
        assert.equal(message.api, 'd3d9');
        assert.equal(message.rings, undefined);
        assert.equal(message.places.length, 2);
        assert.deepEqual(message.options, { vertexShaderVersion: { major: 2, minor: 0 },
            gamma: true, pointerSize: 4 },
        'what crosses is the plain part, whether the ramp shows and the process\'s width');
        await end.dispose();
    });

test('a worker that cannot join never opens a device', async()=>{
    const worker = fakeWorker();
    const run = Object.create(testRun.run);
    run.attach = async()=>{ throw new Error('device gone'); };
    const result = await openGraphicsWorker(run, { make: ()=>worker, timeoutMs: Infinity });
    assert.deepEqual(result, { worker: null, reason: 'device gone' });
    assert.deepEqual(worker.posted, []);
    assert.ok(worker.terminated);
});

test('the run opens a device on its link and ends a refused or silent worker', async()=>{
    const run = Object.create(testRun.run);
    /** @type {any[]} */
    const calls = [];
    run.attach = async(/** @type {any} */ worker)=>{
        calls.push('joined');
        return { link: {
            serve: async()=>{},
            /** @param {string} target @param {string} method @param {any[]} args */
            call: async(target, method, args)=>{
                calls.push([target, method, args[0].frames]);
                return worker.open();
            },
        } };
    };
    run.end = async(/** @type {any} */ worker)=>worker.terminate();
    const good = Object.assign(fakeWorker(), { open: ()=>({ vendor: 'v' }) });
    const answer = await openGraphicsWorker(run, { make: ()=>good });
    assert.equal(answer.worker, good);
    assert.deepEqual(answer.adapter, { vendor: 'v' });
    assert.deepEqual(good.posted, []);
    assert.deepEqual(calls, ['joined', ['graphics', 'open', 'bitmap']]);
    const bad = Object.assign(fakeWorker(), { open: ()=>{ throw new Error('no adapter'); } });
    const refused = await openGraphicsWorker(run, { make: ()=>bad, frames: 'pixels' });
    assert.equal(refused.worker, null);
    assert.equal(refused.reason, 'no adapter');
    assert.ok(bad.terminated);
    const silent = Object.assign(fakeWorker(), { open: ()=>new Promise(()=>{}) });
    const waited = await openGraphicsWorker(run, { make: ()=>silent, timeoutMs: 10 });
    assert.equal(waited.worker, null);
    assert.ok(silent.terminated);
    run.end = async()=>{ throw new Error('already detached'); };
    const gone = Object.assign(fakeWorker(), { open: ()=>{ throw new Error('device lost'); } });
    const lost = await openGraphicsWorker(run, { make: ()=>gone });
    assert.equal(lost.worker, null);
    assert.ok(gone.terminated);
    assert.match(lost.reason ?? '', /device lost/);
});

test('a graphics worker whose thread runs on is not taken for one that died: said, and nothing of'
    + ' it let go of', async t=>{
    /** @type {string[]} */
    const said = [];
    t.mock.method(console, 'error', (/** @type {string} */ line)=>said.push(line));
    const run = Object.create(testRun.run);
    run.leave = async()=>'busy';
    const worker = fakeWorker();
    run.end = async()=>{ throw new ThreadRunsOn(10_000); };
    assert.equal(await leaveRun(run, worker), null);
    assert.ok(!worker.terminated, 'ended by the run already');
    assert.match(said[1], /thread runs on 10000 ms/);
    run.end = async()=>{ throw new Error('memory: that worker is not attached here'); };
    assert.equal(await leaveRun(run, worker), null);
    assert.ok(worker.terminated);
});

test('a frame the worker\'s GPU refused is said, with how often it was', async()=>{
    const worker = fakeWorker();
    /** @type {string[]} */
    const said = [];
    const end = connectIn({ worker,
        divergence: (api, detail)=>said.push(`${api}: ${detail}`) });
    worker.answer({ type: 'refused', message: 'Invalid CommandBuffer', seen: 1 });
    worker.answer({ type: 'refused', message: 'Invalid CommandBuffer', seen: 256 });
    assert.deepEqual(said, ['graphics: the GPU refused a frame: Invalid CommandBuffer',
        'graphics: the GPU refused a frame: Invalid CommandBuffer (x256)']);
    await end.dispose();
});

test('the worker\'s phase totals are summed over the roots that said them', async t=>{
    const worker = fakeWorker();
    const end = connectIn({ worker });
    t.after(()=>end.dispose());
    const services = { guest: portOver(new Uint8Array(0x10000)),
        gamma: { applies: ()=>true, set(){} } };
    const factory = (/** @type {any} */ given)=>({ given });
    end.root('d3d9', factory, services, null);
    end.root('d3d9', factory, services, null);
    end.root('d3d9', factory, services, null);
    assert.equal(end.diagnostics().phases, null, 'nothing said yet: not measured');

    const roots = worker.posted.filter(posted=>posted.type === 'root');
    /** @param {number} read @param {number} sweep */
    const phases = (read, sweep)=>({ 'batch-read': { count: 2, ms: read, selfMs: read - sweep },
        'batch-sweep': { count: 1, ms: sweep } });
    tell(roots[0], { type: 'diagnostics', diagnostics: {}, phases: phases(10, 4) });
    tell(roots[1], { type: 'diagnostics', diagnostics: {}, phases: phases(6, 1) });
    // The third root's played side times nothing: it is left out of the sum.
    tell(roots[2], { type: 'diagnostics', diagnostics: {} });
    await delivered();

    const cells = new Float64Array(9);
    const sample = publishFigures({
        metrics: /** @type {any} */ ({
            counters: ()=>({
                /** @param {number} _row @param {number} at @param {number} value */
                set(_row, at, value){ cells[at] = value; },
            }),
            table: ()=>({ use(){} }),
        }),
        intern: ()=>0,
        shown: ()=>null,
        figures: ()=>assert.fail('a remote device never needs a local call'),
        worker: ()=>end.measurements(),
    });
    const made = await bytesPerCall(sample);
    assert.deepEqual([...cells], [0, 0, 0, 0, 0, 1, 4, 11000000, 5000000]);
    assert.ok(made < 24, `${made} bytes a three-root frame sample`);
    assert.deepEqual(end.diagnostics().phases, {
        'batch-read': { count: 4, ms: 16, selfMs: 11 },
        'batch-sweep': { count: 2, ms: 5 },
    });
});

test('what the worker answers a root is read by a turn that asks, with no trip to the event loop,'
    + ' until the root ends', async t=>{
    const worker = fakeWorker();
    const arrivals = createArrivals();
    const end = connectIn({ worker, arrivals });
    t.after(()=>end.dispose());
    const services = { guest: portOver(new Uint8Array(0x10000)),
        gamma: { applies: ()=>true, set(){} } };
    end.root('d3d9', (/** @type {any} */ given)=>({ given }), services, null);
    end.root('d3d9', (/** @type {any} */ given)=>({ given }), services, null);
    const roots = worker.posted.filter(posted=>posted.type === 'root');
    const count = ()=>end.diagnostics().phases?.['batch-read'].count;
    for (const [at, root] of roots.entries())
    {
        tell(root, { type: 'diagnostics', diagnostics: {},
            phases: { 'batch-read': { count: 1, ms: 1, selfMs: 1 },
                'batch-sweep': { count: 1, ms: 1 } } });
        assert.notEqual(count(), at + 1, 'nothing reads it by itself before the thread is let go');
        arrivals.hear();
        assert.equal(count(), at + 1);
    }
});

test('each root goes with the run\'s frame bound, and the roots\' holds are summed', async()=>{
    const worker = fakeWorker();
    const end = connectIn({ worker, maxFrameLatency: 6 });
    const services = { guest: portOver(new Uint8Array(0x10000)),
        gamma: { applies: ()=>true, set(){} } };
    const factory = (/** @type {any} */ given)=>({ given });
    end.root('d3d9', factory, services, null);
    end.root('d3d9', factory, services, null);
    end.root('d3d9', factory, services, null);
    const roots = worker.posted.filter(posted=>posted.type === 'root');
    try
    {
        assert.deepEqual(roots.map(root=>root.frameLatency), [6, 6, 6]);
        assert.equal(end.diagnostics().latency, null, 'nothing said yet: not measured');

        const bound = (/** @type {number} */ frames, /** @type {number} */ held,
            /** @type {number} */ peak)=>({ limit: 6, counting: true, inFlight: 1, peak, frames,
            held, heldMs: held * 8, waiting: 0 });
        tell(roots[0], { type: 'diagnostics', diagnostics: {}, latency: bound(300, 12, 7) });
        tell(roots[1], { type: 'diagnostics', diagnostics: {}, latency: bound(40, 1, 3) });
        // The third root has said nothing: it is left out.
        await delivered();

        assert.deepEqual(end.diagnostics().latency, { limit: 6, counting: true, inFlight: 1,
            peak: 7, frames: 340, held: 13, heldMs: 104, waiting: 0, timed: 0, toQueueMs: 0,
            gpuMs: 0 });
    }
    finally
    {
        await end.dispose();
    }
});

test('a root goes without a frame bound where the run named none', async()=>{
    const worker = fakeWorker();
    const end = connectIn({ worker });
    end.root('d3d9', (/** @type {any} */ given)=>({ given }),
        { guest: portOver(new Uint8Array(0x10000)), gamma: { applies: ()=>true, set(){} } }, null);
    const [root] = worker.posted.filter(posted=>posted.type === 'root');
    try
    {
        assert.equal(root.frameLatency, undefined, 'the worker then holds it to Direct3D\'s three');
    }
    finally
    {
        await end.dispose();
    }
});

test('the guest\'s RAM goes only to a root that lends from it, and a root lends only where the'
    + ' memory layer holds pages', async()=>{
    // Room in the run for two lendings beside the fixture's and the rings of four roots.
    const { run, ram, frames } = await lendingOver(0x50000, 0x10000, 3);
    const services = { vertexShaderVersion: { major: 2, minor: 0 },
        guest: portOver(new Uint8Array(0x10000)), gamma: { applies: ()=>true, set(){} } };
    for (const holds of [false, true])
    {
        const worker = fakeWorker();
        const end = testConnection({ worker, sharedMemory: ()=>ram, run,
            framesAt: ()=>frames, ramInRun: ()=>true,
            holdPages: holds ? ()=>({ lend: -1 }) : undefined });
        for (const api of /** @type {const} */ (['opengl', 'd3d9']))
        {
            if (!holds)
            {
                // Nothing to lend through: the root is refused, said, and copies nothing.
                assert.throws(()=>end.root(api, ()=>({}), services, null), /lends what its calls/);
                continue;
            }
            end.root(api, ()=>({}), services, null);
            opened(end);
        }
        for (const root of worker.posted.filter(posted=>posted.type === 'root'))
        {
            // JavaScriptCore counts a buffer a thread holds in that thread's heap and
            // lets garbage grow by as much before it collects it whole.
            assert.deepEqual(root.memory, holds ? { at: ram.byteOffset,
                length: ram.length } : null, `${root.api}: the RAM where it lends`);
            assert.equal(Boolean(root.lending), holds, `${root.api} lends where pages are held`);
        }
        await end.dispose();
    }
});

test('a RAM that is a memory of its own, not the run\'s, is never lent: its root is refused and'
    + ' the reason said once', async()=>{
    // A process whose memory is its own (a test's host): the RAM and its frame table lie
    // there, and a place the frame table gives is no place of the run's memory.
    const { run } = await lendingOver(0x50000, 0x10000, 2);
    const own = new WebAssembly.Memory({ initial: 8, maximum: 8, shared: true });
    const ram = new Uint8Array(own.buffer);
    const services = { vertexShaderVersion: { major: 2, minor: 0 },
        guest: portOver(new Uint8Array(0x10000)), gamma: { applies: ()=>true, set(){} } };
    for (const pointerSize of /** @type {const} */ ([4, 8]))
    {
        const worker = fakeWorker();
        /** @type {string[]} */
        const said = [];
        const end = testConnection({ worker, run, sharedMemory: ()=>ram,
            framesAt: ()=>0x10000, ramInRun: ()=>false, holdPages: ()=>({ lend: -1 }), pointerSize,
            divergence: (api, detail)=>said.push(`${api}: ${detail}`) });
        try
        {
            for (const api of /** @type {const} */ (['opengl', 'd3d8', 'd3d9']))
            {
                assert.throws(()=>end.root(api, ()=>({}), services, null), /lends what its calls/,
                    `${api} at ${pointerSize * 8} bits`);
            }
            for (const root of worker.posted.filter(posted=>posted.type === 'root'))
            {
                assert.equal(root.lending, null, `${root.api}: nothing lent from another memory`);
                assert.equal(root.memory, null, `${root.api}: and the RAM not sent`);
            }
            assert.equal(said.filter(line=>/a memory of its own/.test(line)).length, 1,
                `said once: ${said.join('; ')}`);
        }
        finally
        {
            await end.dispose();
        }
    }
});

test('a root\'s rings, their doorbell and where frames are said taken lie in the run\'s memory,'
    + ' their places sent for the worker to give back', async()=>{
    const worker = fakeWorker();
    const { run, ram, frames } = await lendingOver(0x50000, 0x10000);
    const used = ()=>run.figures().places.small.used + run.figures().places.runBytes;
    const before = used();
    const end = testConnection({ worker, run, sharedMemory: ()=>ram, framesAt: ()=>frames,
        ramInRun: ()=>true, holdPages: ()=>({ lend: -1 }) });
    end.root('d3d9', ()=>({}), { vertexShaderVersion: { major: 2, minor: 0 },
        guest: portOver(new Uint8Array(0x10000)), gamma: { applies: ()=>true, set(){} } }, null);
    const [root] = worker.posted.filter(posted=>posted.type === 'root');
    const [showing] = worker.posted.filter(posted=>posted.type === 'showing');
    try
    {
        // One memory: a store through a view is seen at its place in the run's.
        const inRun = (/** @type {ArrayBufferView} */ view)=>{
            const byte = new Uint8Array(view.buffer, view.byteOffset, 1);
            byte[0] ^= 0xa5;
            const seen = new Uint8Array(run.memory.buffer)[view.byteOffset] === byte[0];
            byte[0] ^= 0xa5;
            return seen;
        };
        const rings = ringsAt(run.memory, root.places);
        assert.ok(inRun(rings.calls.data) && inRun(rings.replies.data),
            'a ring is a range of the run\'s');
        assert.deepEqual(root.places, [rings.calls.control.byteOffset,
            rings.replies.control.byteOffset]);
        assert.equal(rings.calls.roomBell?.index, rings.replies.bell.index,
            'room freed in the ring of calls and a record written back ring one doorbell');
        assert.ok(inRun(new Int32Array(rings.replies.bell.buffer,
            rings.replies.bell.index * 4, 1)), 'which lies in the run\'s memory too');
        assert.ok(inRun(new Uint8Array(showing.buffer, showing.at, SHOWN_BYTES)),
            'and so is where frames are said taken');
        assert.ok(used() > before);
    }
    finally
    {
        await end.dispose();
    }
});

test('a live connection stops sampling a root whose rings the worker gave back', async t=>{
    const worker = fakeWorker();
    const { run, ram, frames } = await lendingOver(0x50000, 0x10000);
    const end = testConnection({ worker, run, sharedMemory: ()=>ram, framesAt: ()=>frames,
        ramInRun: ()=>true, holdPages: ()=>({ lend: -1 }) });
    t.after(()=>run.close());
    end.root('d3d9', ()=>({}), { guest: programMemory() }, null);
    const root = worker.posted.find(posted=>posted.type === 'root');
    const row = end.measurements()[0].sample;
    assert.ok(row);
    row[FRAME.FRAMES] = 7;
    markWorkerFrame(end.measurements());
    assert.equal(row[FRAME.START_FRAMES], 7);
    const rings = ringsAt(run.memory, root.places);
    root.ended = true;
    openRingIn(rings.calls, ()=>{}).close();
    openRingOut(rings.replies).close();
    await delivered();
    for (const at of root.places)
    {
        run.give(at);
    }
    // A new owner need not leave the old frame count negative.
    row.fill(42);
    row[FRAME.FRAMES] = 11;
    markWorkerFrame(end.measurements());
    assert.equal(row[FRAME.START_FRAMES], 42);
    assert.equal(end.diagnostics().phases, null);
    await end.dispose();
    assert.equal(end.measurements()[0].sample, null);
    markWorkerFrame(end.measurements());
    assert.equal(row[FRAME.START_FRAMES], 42);
});

test('a lost device is said as a loss with WebGPU\'s reason and message', async()=>{
    const worker = fakeWorker();
    /** @type {string[]} */
    const said = [];
    let lost = 0;
    const end = connectIn({ worker, device: fakeDevice(), presentTo: ()=>{},
        lost: ()=>lost++,
        divergence: (api, detail, severity)=>said.push(`${api} ${severity}: ${detail}`) });
    worker.answer({ type: 'lost', reason: 'unknown', message: 'D3D12 device removed' });
    assert.equal(lost, 1);
    assert.deepEqual(said,
        ['graphics loss: the GPU device was lost (unknown): D3D12 device removed']);
    await end.dispose();
});

test('an OpenGL root is told of with the first that has to go, and with whether GLSL was asked for',
    async()=>{
        for (const [names, draws] of /** @type {[string[], boolean][]} */ ([
            [['wglChoosePixelFormatARB', 'glActiveTextureARB'], false],
            [['glActiveTextureARB', 'glCreateShaderObjectARB'], false],
            [['glShaderSource'], true], [[], true]]))
        {
            const worker = fakeWorker();
            const end = connectIn({ worker });
            /** @type {any} */
            let given;
            const root = end.root('opengl', (/** @type {any} */ services)=>{
                given = services;
                return { Enable: ()=>0 };
            }, { guest: portOver(new Uint8Array(0x10000)),
                keepsVertices: (/** @type {any} */ glsl)=>glsl.shaders }, null);
            const told = ()=>worker.posted.filter(posted=>posted.type === 'root');
            root.Enable();
            const coming = names.map(name=>root.procAsked(name)).filter(Boolean);
            assert.equal(coming.length, names.some(name=>/Shader/.test(name)) ? 1 : 0,
                'what draws GLSL is waited for, once');
            assert.deepEqual(worker.posted.filter(({ type })=>type === 'bring')
                .map(({ args })=>args), coming.length === 0 ? [] :
                [['opengl', { shaders: true, left: null }]]);
            // Turns and a timer pass, and what was set waits for the one who is to draw it.
            await new Promise(done=>setTimeout(done, 20));
            assert.equal(told().length, 0);
            const shaders = names.some(name=>/Shader/.test(name));
            if (draws)
            {
                assert.equal(given.keepsVertices(), shaders, 'a draw asks who keeps its vertices');
            }
            else
            {
                sendersOf(end)[0].flush();
            }
            assert.deepEqual(told().map(one=>one.options.shaders), [shaders]);
            sendersOf(end)[0].flush();
            assert.equal(told().length, 1, 'once');
            // No worker is here to end the root: both its ends are closed by hand.
            const { calls, replies } = ringsAt(testRun.run.memory, told()[0].places);
            openRingOut(replies).close();
            sendersOf(end)[0].close();
            openRingIn(calls, ()=>true).close();
        }
    });

test('the first thing linked that Rust leaves goes with its OpenGL root, and none after', ()=>{
    for (const draws of [false, true])
    {
        const worker = fakeWorker();
        const end = connectIn({ worker });
        /** @type {any} */
        let given;
        const root = end.root('opengl', (/** @type {any} */ services)=>{
            given = services;
            return { Enable: ()=>0 };
        }, { guest: portOver(new Uint8Array(0x10000)), keepsVertices: ()=>true }, null);
        const program = (/** @type {any} */ more)=>({ storeWords: 4, blocks: [], outputs: [],
            samplers: [], ...more });
        root.Enable();
        given.linked(program({}), false);
        draws && given.keepsVertices();
        given.linked(program({ images: [{ type: { dim: '1D' } }] }), false);
        given.linked(program({ geometry: {} }), false);
        sendersOf(end)[0].flush();
        const told = worker.posted.filter(posted=>posted.type === 'root');
        assert.deepEqual(told.map(one=>one.options.left),
            [draws ? null : 'an image of one dimension']);
        // No worker is here to end the root: both its ends are closed by hand.
        const { calls, replies } = ringsAt(testRun.run.memory, told[0].places);
        openRingOut(replies).close();
        sendersOf(end)[0].close();
        openRingIn(calls, ()=>true).close();
    }
});

test('a root that keeps something in the run\'s cache owns names of its own there and lets go of '
    + 'its join with its process; each root its own', async()=>{
    const run = await openRunCache();
    const worker = fakeWorker();
    const end = connectIn({ worker });
    try
    {
        const services = { guest: portOver(new Uint8Array(0x10000)),
            gamma: { applies: ()=>true, set(){} } };
        const factory = (/** @type {any} */ given)=>({ services: given });
        end.root('opengl', factory, services, run);
        end.root('opengl', factory, services, run);
        opened(end);
        end.root('d3d9', factory,
            { ...services, vertexShaderVersion: { major: 2, minor: 0 } }, run);
        end.root('d3d10', factory,
            { ...services, guest: { memory: services.guest, allocate: ()=>0 } }, run);
        const roots = worker.posted.filter(posted=>posted.type === 'root');
        const prefixes = roots.map(root=>root.cache?.prefix ?? null);
        assert.match(prefixes[3], /^resources\/\d+\/$/,
            'a Direct3D 10 root holds its resources\' bytes under names of its own');
        assert.equal(new Set(prefixes.slice(0, 4)).size, 4, 'four roots, four owners');
        assert.ok(prefixes.slice(0, 3).every(prefix=>/^texels\/\d+\/$/.test(prefix)));
        assert.equal(run.figures().served, 4);
        await end.dispose();
    }
    finally
    {
        run.close();
    }
});

test('the root of every API a worker plays is joined to the run\'s cache: it holds the room of a'
    + ' draw\'s uniforms there, and draws nothing without', async()=>{
    const run = await openRunCache();
    const worker = fakeWorker();
    /** @type {any} */
    const end = connectIn({ worker });
    try
    {
        assert.deepEqual(Object.keys(OWNS_NAMES).sort(), Object.keys(PLAYED_APIS).sort());
        for (const api of Object.keys(PLAYED_APIS))
        {
            const guest = portOver(new Uint8Array(0x10000));
            end.root(api, (/** @type {any} */ given)=>({ services: given }),
                { guest: api === 'd3d10' ? { memory: guest, allocate: ()=>0 } : guest,
                    ddraw: createDirectDraw({}), vertexShaderVersion: { major: 2, minor: 0 },
                    gamma: { applies: ()=>true, set(){} } }, run);
            opened(end);
            const root = worker.posted.filter(posted=>posted.type === 'root').at(-1);
            assert.equal(root.api, api);
            assert.match(root.cache?.prefix ?? 'no cache', /^(texels|resources)\/\d+\/$/, api);
        }
        await end.dispose();
    }
    finally
    {
        run.close();
    }
});

test('a lending root is told of the guest\'s memory grown among its batches; the process gone,'
    + ' every root\'s rings are closed', async t=>{
    const worker = fakeWorker();
    const over = await lendingOver(0x50000, 0x10000, 2);
    let ram = over.ram;
    /** @type {(() => void)[]} */
    const growth = [];
    const end = testConnection({ worker, sharedMemory: ()=>ram, run: over.run,
        framesAt: ()=>over.frames, ramInRun: ()=>true,
        memoryGrown: listener=>growth.push(listener), holdPages: ()=>({ lend: -1 }) });
    // Open rings would hold the test's thread, whatever an assertion leaves.
    t.after(()=>worker.posted.filter(posted=>posted.type === 'root').forEach(root=>{
        openRingOut(ringsAt(over.run.memory, root.places).calls).close();
        openRingOut(ringsAt(over.run.memory, root.places).replies).close();
    }));
    const services = { vertexShaderVersion: { major: 2, minor: 0 },
        guest: portOver(new Uint8Array(0x10000)), gamma: { applies: ()=>true, set(){} } };
    const factory = ()=>({ Draw: ()=>0 });
    const made = [end.root('d3d9', factory, services, null),
        end.root('opengl', factory, services, null)];
    opened(end);
    const roots = worker.posted.filter(posted=>posted.type === 'root');
    assert.notEqual(roots[0].id, roots[1].id, 'each root its own number');
    ram = ram.subarray(0);
    for (const grew of growth)
    {
        grew();
    }
    made.forEach(root=>root.Draw());
    const at = [ram.byteOffset, ram.length];
    const heard = roots.map(({ places })=>{
        /** @type {number[][]} */
        const records = [];
        const calls = openRingIn(ringsAt(over.run.memory, places).calls,
            (kind, buffer, start, length)=>{
                records.push([kind, ...kind === KIND.GREW
                    ? new Float64Array(buffer.slice(start, start + length)) : []]);
            });
        calls.drain();
        assert.deepEqual(records, [[KIND.GREW, ...at]], 'ahead of the call begun after it');
        return calls;
    });
    await end.dispose();
    assert.deepEqual(heard.map(calls=>calls.closed()), [true, true],
        'gone, its rings are closed');
});

test('a root\'s waits for the worker are made as the connection is told, what it could not lend'
    + ' kept for them', async t=>{
    // Longer than is copied where its pages cannot be held.
    const LENGTH = 0x110000;
    const worker = fakeWorker();
    const over = await lendingOver(0x180000, 0x10000, 2);
    /** @type {string[]} */
    const seen = [];
    let waits = true;
    const end = testConnection({ worker, sharedMemory: ()=>over.ram, run: over.run,
        framesAt: ()=>over.frames, ramInRun: ()=>true, holdPages: ()=>null,
        keepFrames: (address, length)=>{
            seen.push(`kept ${address} ${length}`);
            return { missing: 0, letGo: ()=>seen.push('let go') };
        },
        outsideFrames: wait=>{
            seen.push('outside');
            if (waits)
            {
                throw new Error('no worker reads here');
            }
            return wait();
        } });
    t.after(()=>worker.posted.filter(posted=>posted.type === 'root').forEach(root=>{
        openRingOut(ringsAt(over.run.memory, root.places).calls).close();
        openRingOut(ringsAt(over.run.memory, root.places).replies).close();
    }));
    const root = end.root('opengl', (/** @type {any} */ given)=>({
        TexImage: ()=>void given.guest.view(0x50000, LENGTH) }),
    { guest: portOver(over.ram) }, null);
    opened(end);
    assert.throws(()=>root.TexImage(), /no worker reads here/);
    assert.deepEqual(seen, [`kept ${0x50000} ${LENGTH}`, 'outside', 'let go']);
    waits = false;
    seen.length = 0;
    await end.dispose();
    assert.deepEqual(seen, ['outside'], 'the lending\'s end as well');
});

test('the backend joins the cache by place on the graphics link', async t=>{
    const linked = linkedWorker();
    t.after(()=>{
        linked.worker.close();
        linked.link.link.close();
    });
    const run = testRun.run;
    const at = run.place(4096);
    t.after(()=>run.give(at));
    const prefix = 'scratch/1/';
    const channel = new Uint8Array(run.memory.buffer, at, 4096);
    const answer = lendBackend(linked.link, {
        join: ()=>({ shared: { memory: run.memory, root: 1234 } }),
        serve: ()=>({ channel, prefix }),
    }, 'a bottle');
    linked.worker.pump();
    linked.link.link.pump();
    assert.deepEqual(await answer, { prefix });
    assert.deepEqual(linked.said, [['backend', { root: 1234, at, length: 4096, prefix,
        bottle: 'a bottle' }]]);
});

// A frame a time: what a copy into the frame texture is handed is made with the texture, and
// the queue reads it before it returns - nothing made for a frame on its way.
test('frames of one size hand the queue the same records, the source and layout filled again',
    async()=>{
        const worker = fakeWorker();
        const device = fakeDevice();
        /** @type {any[][]} */
        const seen = [];
        device.queue.copyExternalImageToTexture = (/** @type {any[]} */ ...args)=>
            seen.push([args[0].source, ...args]);
        device.queue.writeTexture = (/** @type {any[]} */ ...args)=>
            seen.push([args[2].bytesPerRow, ...args]);
        const end = connectIn({ worker, device, presentTo: ()=>{} });
        const bitmaps = [1, 2].map(n=>({ width: 2, height: 2, n, close: ()=>{} }));
        for (const bitmap of bitmaps)
        {
            worker.answer({ type: 'frame', bitmap, frameIndex: bitmap.n, format: 'bgra8unorm' });
        }
        worker.answer({ type: 'frame', pixels: new Uint8Array(512), bytesPerRow: 256, width: 2,
            height: 2, frameIndex: 3, format: 'bgra8unorm' });
        assert.deepEqual(seen.map(call=>call[0]), [bitmaps[0], bitmaps[1], 256],
            'each copy its own source, the write its pitch');
        assert.equal(seen[0][1], seen[1][1], 'one source record');
        assert.equal(seen[0][2], seen[1][2], 'one destination');
        assert.equal(seen[0][3], seen[1][3], 'one extent');
        assert.equal(seen[2][1], seen[0][2], 'the write\'s destination is the copy\'s');
        assert.deepEqual([...seen[0][3]], [2, 2]);
        await end.dispose();
    });

test('what two roots lent is summed, and of their claims\' waits the longest is kept with the'
    + ' bytes it was for', ()=>{
    const waits = (/** @type {number[]} */ ...[count, ms, msPeak, msPeakBytes])=>({ count, ms,
        msPeak, msPeakBytes });
    const sender = (/** @type {number} */ lent, /** @type {any} */ waitedFor)=>({ lentBy: ()=>({
        unlocked: lent * 10 }), lender: /** @type {any} */ ({ diagnostics: ()=>({ lent,
        waitedFor }) }) });
    assert.deepEqual(lentOf([
        sender(3, { read: waits(2, 9, 7, 64), room: waits(0, 0, 0, 0) }),
        { lentBy: ()=>({}), lender: null },
        sender(4, { read: waits(1, 8, 8, 4096), room: waits(1, 5, 5, 16) }),
    ]), { lent: 7, lentBytes: 70,
        waitedFor: { read: waits(3, 17, 8, 4096), room: waits(1, 5, 5, 16) } });
});

test('a frame is shown from where the worker laid it, though this thread sees the memory short',
    ()=>{
        const real = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
        new Uint8Array(real.buffer, 4096, 512).fill(7);
        const { memory, goStale } = staleMemory(real);
        /** @type {Uint8Array[]} */
        const shown = [];
        const told = toldFrames(/** @type {any} */ ({ memory }), data=>shown.push(data.pixels));
        goStale();
        const frame = (/** @type {number} */ at)=>told.frame(1, -1, at, 256, 2, 2, 0, 1, 0, 0, 0,
            0, 0, 0, 0);
        frame(4096);
        assert.deepEqual([shown[0].length, shown[0][511]], [512, 7]);
        frame(4096);
        assert.equal(shown[1], shown[0], 'the view of a place is kept');
    });

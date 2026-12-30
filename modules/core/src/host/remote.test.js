/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker as NodeWorker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import { createApp } from './create.js';
import { createRemoteApp } from './remote.js';
import {
    postAsItIs, serveEngine, watchFrom,
} from './serve.js';
import { WORKER_YIELD_MS } from './engine-pacing.js';
import { serveKeeper } from './keeper.js';
import { journalPlaces } from './journal-places.js';
import { openFrameClock } from './frame-clock.js';
import { placeSleeps, watchSleeps } from '../system/sleeps.js';
import { PAGE_YIELD_MS } from '../app.js';
import { createEvents } from '../events.js';
import { createJournal, Level } from '../layers/log/internal/journal.js';
import { createMetrics } from '../layers/log/internal/metrics.js';
import { soundDirectory, connectSound, deviceOf } from '../layers/audio/output/directory.js';
import { testRun } from '../layers/log/testing.fixture.js';
import {
    createProfiler, FRAME_COLUMNS, PHASE_COLUMNS, PHASE_ROWS,
} from '../layers/log/internal/profiler.js';

/**
 * Both ends of the wire, joined by a real MessageChannel: what the page sends
 * is what the worker gets, structured clone and all, and the only stand-ins
 * are the application behind the worker and the GPU it would open.
 */

/** Hops a message and the answers it sets off take, with room to spare. */
const SETTLE_TURNS = 20;

/**
 * A wait for everything queued on the ports to be delivered: past every timer
 * of 20 ms or less (the keeper's poll among them), then turns of the event
 * loop, each delivering the messages the last one posted. Both ends share this
 * thread, so the turns, not the clock, carry a message and its answers over: a
 * timer alone may come due in the turn that delivers them, on a machine that
 * kept this thread off its core, and run before them.
 */
const settled = async()=>{
    await new Promise(resolve=>setTimeout(resolve, 20));
    for (let turn = 0; turn < SETTLE_TURNS; turn++)
    {
        await new Promise(resolve=>setImmediate(resolve));
    }
};

/** Waits for a condition to hold, so no test depends on a keeper poll landing in time. */
/** @param {() => Promise<boolean> | boolean} check @param {number} [timeoutMs] */
const until = async(check, timeoutMs = 2000)=>{
    const deadline = Date.now() + timeoutMs;
    for (;;)
    {
        if (await check())
        {
            return;
        }
        if (Date.now() > deadline)
        {
            throw new Error('timed out waiting for the keeper');
        }
        await settled();
    }
};

/** Every channel opened, closed at the end: an open port keeps the process alive. */
/** @type {(() => void)[]} */
const opened = [];
after(()=>{
    for (const close of opened)
    {
        close();
    }
});

/** What the fake volume was asked to make, in order. @type {any[]} */
const made = [];

/**
 * An application, as far as the wire is concerned.
 *
 * The log is the real thing rather than a stand-in: the whole point of the
 * wire's log half is that one side writes a journal and a table and the other
 * reads them out of the same memory, and a fake in the middle would prove
 * nothing about that.
 *
 * @param {{ capacity?: number, run?: typeof testRun, now?: () => number }} [how]
 */
function fakeApp({ capacity = 4096, run = testRun, now = ()=>0 } = {}){
    // The real registry, not a hand-rolled stand-in: the whole point of the
    // events tests below is that a late `on()` still catches what an early
    // `emit()` fired, and that is `events.js`'s contract to keep, not this
    // fake's to reimplement.
    const events = createEvents();
    const journal = createJournal({ run, now: ()=>0, capacity });
    const registry = createMetrics(run);
    const own = registry.counters('log', ['rejected']);
    const profiler = createProfiler({
        now,
        tables: {
            frames: registry.table('log', 'frames', { rows: 8, columns: FRAME_COLUMNS }),
            phases: registry.table('log', 'phases',
                { rows: PHASE_ROWS, columns: PHASE_COLUMNS }),
        },
        intern: journal.intern,
    });
    const app = {
        options: /** @type {any} */ (null),
        sent: /** @type {any[]} */ ([]),
        attached: /** @type {any[]} */ ([]),
        levels: /** @type {any[]} */ ([]),
        disposed: 0,
        exitWith: /** @type {number | Error} */ (7),
        /** The options its last run was given. */
        ranWith: /** @type {any} */ (undefined),
        /** @param {string} name @param {any} payload */
        emit(name, payload){
            events.emit(name, payload);
        },
        /** @param {string} text */
        write(text){
            journal.write(Level.INFO, 'test', text);
        },
        /** One closed frame, so that a reader has a frame and a phase to read. */
        frame(){
            profiler.beginFrame();
            profiler.begin('turn', 'guest');
            profiler.end('turn');
            const closed = profiler.endFrame();
            own.set(0, 0, journal.rejected());
            registry.sample();
            return closed;
        },
        on: (/** @type {string} */ name, /** @type {(payload: any) => void} */ handler)=>
            events.on(name, handler),
        async run(/** @type {any} */ options){
            app.ranWith = options;
            if (app.exitWith instanceof Error)
            {
                throw app.exitWith;
            }
            return app.exitWith;
        },
        pause(){},
        resume(){},
        stop(){},
        input: {
            /** @param {any} canvas @param {any} options */
            attach: (canvas, options)=>{
                app.attached.push({ canvas, options });
            },
            detach(){},
            send: (/** @type {any} */ event)=>{
                app.sent.push(event);
            },
        },
        soundOutput: ()=>soundDirectory(run).memory,
        audio: {
            memory: ()=>({ table: new SharedArrayBuffer(64) }),
            format: ()=>({ sampleRate: 48000, channels: 2 }),
        },
        /** How many times the log's memory has been asked for. */
        memories: 0,
        log: {
            memory(){
                app.memories++;
                return { journal: journal.memory(), tables: registry.describe() };
            },
            /** @param {number} count */
            recent: count=>journal.recent(count),
            /** @param {number} since @param {number} limit */
            drain: (since, limit)=>journal.drain(since, limit),
            /** @param {'error' | 'warn' | 'info'} level @param {string} category @param {string} text */
            write: (level, category, text)=>journal.write(
                { error: Level.ERROR, warn: Level.WARN, info: Level.INFO }[level], category, text),
            /** @param {number} count */
            frames: count=>profiler.frames(count),
            /** @param {number} worst */
            profile: worst=>profiler.snapshot(worst),
            setDefaultLevel: (/** @type {any} */ level)=>{
                app.levels.push(level);
            },
        },
        /** How the account was asked for, in order, so the page's words can be checked. */
        profiled: /** @type {any[]} */ ([]),
        guestProfile: {
            available: ()=>true,
            instructionStats: ()=>({ counters: { RETIRED: 3 }, opcodes: [] }),
            /** @param {{ keepCode?: boolean }} [how] */
            start(how){
                app.profiled.push({ start: how ?? null });
                return true;
            },
            read: ()=>({ entries: [{ address: 0x401000, instructions: 12, hits: 12 }],
                dropped: 1 }),
            stop(){
                app.profiled.push({ stop: true });
            },
        },
        registry: ()=>({ toJSON: ()=>({ HKLM: {} }) }),
        systemLibraries: ()=>['KERNEL32.dll', 'D3D9.dll'],
        session: { export: ()=>[{ path: 'C:\\a.txt', bytes: Uint8Array.of(1, 2) }] },
        files: {
            /** @param {string} path */
            list: path=>[{ name: 'a.txt', path: path + '\\a.txt', directory: false, size: 2,
                modified: 0 }],
            /** @param {string} path */
            read: path=>(path === 'C:\\a.txt' ? Uint8Array.of(1, 2) : new Uint8Array(0)),
            /** @param {string} path */
            createDirectory: path=>{
                made.push(['directory', path]);
                return path !== 'C:\\Windows';
            },
            /** @param {string} path @param {Uint8Array} bytes */
            write: (path, bytes)=>{
                made.push(['file', path, [...bytes]]);
            },
            /** @param {string} path */
            remove: path=>{
                made.push(['remove', path]);
                return path === 'C:\\a.txt';
            },
        },
        diagnostics: ()=>[
            { name: 'cpu', metrics: { instructions: 5, ring: ()=>0,
                tail: Uint8Array.of(1, 2), texels: new Uint8Array(4096),
                handle: Object.create({ inherited: 1 }), pages: new Map([[1, 2]]) } },
            { name: 'audio', metrics: { tracks: 2 } },
        ],
        debug: {
            hook: ()=>({}),
            /** @param {number} address @param {number} length */
            read: (address, length)=>Uint8Array.from({ length }, (_, i)=>(address + i) & 0xff),
            modules: ()=>[{ name: 'GAME.EXE', base: 0x400000, size: 0x1000 }],
        },
        dispose(){
            app.disposed++;
        },
    };
    return app;
}

/** The GPU the worker would open, and the canvas it would draw into. */
function fakeGpu(){
    /** @type {Map<string, (event: any) => void>} */
    const listeners = new Map();
    /** @type {(info: { reason: string, message: string }) => void} */
    let lose = ()=>{};
    const device = {
        queue: { submit(){} },
        lost: new Promise(resolve=>{
            lose = resolve;
        }),
        /** @param {string} type @param {(event: any) => void} handler */
        addEventListener(type, handler){
            listeners.set(type, handler);
        },
        createCommandEncoder: ()=>({ copyTextureToTexture(){}, finish(){} }),
        destroy: ()=>void asked.destroyed++,
    };
    /** @type {any[]} */
    const requested = [];
    const asked = { adapters: 0, destroyed: 0 };
    return {
        /** What the device was asked for, one descriptor per requestDevice. */
        requested,
        /** The adapters asked for, and the devices ended. */
        asked,
        /** What the device would report: an error the engine did not catch. @param {string} message */
        fail(message){
            listeners.get('uncapturederror')?.({ error: { message } });
        },
        /** The device lost, as a driver reset or a GPU process crash loses it. */
        lose: (/** @type {string} */ reason, /** @type {string} */ message)=>lose({ reason, message }),
        gpu: {
            requestAdapter: async()=>++asked.adapters && ({
                features: new Set(['texture-compression-bc', 'depth-clip-control', 'shader-f16']),
                info: { vendor: 'fake', architecture: '', description: 'a stand-in' },
                requestDevice: async(/** @type {any} */ descriptor)=>{
                    requested.push(descriptor);
                    return device;
                },
            }),
        },
        // A size that crosses the port, and the context it would give.
        canvas: { width: 0, height: 0 },
        screen: { configure(){}, getCurrentTexture: ()=>({}) },
    };
}

/**
 * A page canvas the DOM adapter can listen to.
 * @param {{ width: number, height: number }} size
 */
function fakeViewport({ width, height }){
    /** @type {Map<string, ((event: any) => void)[]>} */
    const handlers = new Map();
    return {
        width,
        height,
        tabIndex: -1,
        style: { outline: '' },
        hasAttribute: ()=>false,
        /** @param {string} type @param {(event: any) => void} handler */
        addEventListener(type, handler){
            handlers.set(type, [...handlers.get(type) ?? [], handler]);
        },
        /** @param {string} type @param {(event: any) => void} handler */
        removeEventListener(type, handler){
            handlers.set(type, (handlers.get(type) ?? []).filter(one=>one !== handler));
        },
        getBoundingClientRect: ()=>({ left: 0, top: 0, width, height }),
        focus(){},
        blur(){},
        setPointerCapture(){},
        releasePointerCapture(){},
        /** @param {string} type @param {any} event */
        fire(type, event){
            for (const handler of handlers.get(type) ?? [])
            {
                handler({ preventDefault(){}, timeStamp: 0, ...event });
            }
        },
    };
}

/**
 * The log keeper, served over a real `MessageChannel` so the test sees what
 * the page posted to it. A page no longer holds a reader, so this is the
 * stand-in that proves every read went to the keeper rather than being decoded
 * where the caller is.
 */
function openTestKeeper(){
    const channel = new MessageChannel();
    /** @type {any[]} */
    const sent = [];
    const serving = serveKeeper(/** @type {any} */ (channel.port2));
    const port = {
        /** @param {any} message @param {any[]} [handOver] */
        postMessage(message, handOver){
            sent.push(message);
            channel.port1.postMessage(message, handOver ?? []);
        },
        get onmessage(){ return channel.port1.onmessage; },
        set onmessage(handler){ channel.port1.onmessage = handler; },
    };
    return { port, sent, close(){
        serving.close();
        channel.port1.close();
        channel.port2.close();
    } };
}

/**
 * @param {Partial<import('./messages.js').StartOptions>} [options]
 * @param {{ threaded?: boolean, now?: () => number, gpu?: any,
 *     journal?: { capacity?: number },
 *     screenOf?: any,
 *     run?: any, duringBuild?: (app: any) => void | Promise<void>,
 *     on?: Record<string, (event: any) => void> }} [deps]
 */
async function connect(options = {}, { journal, duringBuild, on, run = testRun, ...deps } = {}){
    const channel = new MessageChannel();
    const app = fakeApp({ run, ...journal });
    const keeper = openTestKeeper();
    const { gpu, canvas, screen, fail, lose, requested, asked } = fakeGpu();
    /** @type {any} */
    let built = null;
    const serving = serveEngine(channel.port2, {
        gpu,
        screenOf: ()=>screen,
        now: ()=>0,
        ...deps,
        createApp: async appOptions=>{
            // What the run's memory made for a hunt is told first (`runMemoryOf`).
            if (typeof appOptions.sleeps === 'function')
            {
                const { wait, waitAsync } = /** @type {any} */ (Atomics);
                const at = placeSleeps(run);
                watchSleeps(run, at, 'engine');
                Object.assign(Atomics, { wait, waitAsync });
                appOptions.sleeps(run.memory, at);
            }
            // The run's memory, which the page's link is placed in - the one the fake
            // app's journal lies in, as in a run - and what the starter makes over
            // it, as `createApp` does.
            const given = { ...appOptions, ...appOptions.onRunMemory?.(run,
                ()=>Promise.resolve(), ()=>Promise.resolve()) };
            built = given;
            app.options = given;
            // What `buildApp` does for real: emit before the `start` request's
            // answer is even posted back, let alone before a page's `on()` for
            // that name can run.
            await duringBuild?.(app);
            return app;
        },
    });
    const worker = Object.assign(/** @type {any} */ (channel.port1), { terminated: 0, terminate(){
        worker.terminated++;
        serving.close();
        channel.port1.close();
        channel.port2.close();
    } });
    opened.push(()=>worker.terminate());
    opened.push(()=>keeper.close());
    const remote = await createRemoteApp({
        worker,
        canvas,
        options: {
            executable: Uint8Array.of(0x4d, 0x5a),
            imagePath: 'C:\\App\\a.exe',
            bundle: { url: 'http://bundle/b.btl', id: 'b', store: null },
            ...options,
        },
        keeper: keeper.port,
        on,
    });
    return { remote, app, worker, enginePort: channel.port2, canvas, keeper, built: ()=>built,
        gpuFails: fail, gpuLost: lose, requested, asked };
}

test('a bundle kept on this device crosses as its file and is read from it a range at a time',
    async()=>{
        const bytes = Uint8Array.from({ length: 4096 }, (_, index)=>index & 0xff);
        const { built } = await connect({
            bundle: { file: new Blob([bytes]), id: 'local', store: null },
        });
        const { bundle } = built();
        const into = new Uint8Array(2);
        await bundle.fetch(1000, [into, 1, new Uint8Array(0)]);
        assert.deepEqual([...into], [232, 233], 'its bytes where they go, a byte passed over');
        await assert.rejects(()=>bundle.fetch(4090, [new Uint8Array(10)]), /past the bundle's end/);
        assert.equal(bundle.local, true, 'a file on this device: a miss reads what it asks');
    });

test('start rebuilds on the worker what could not cross: fetch, device, watch, storage', async()=>{
    const { remote, built } = await connect({
        watch: { libraries: { 'storm.dll': null, 'game.dll': [268] }, strings: [0] },
        storage: { files: [{ path: 'C:\\Install\\setup.exe', bytes: Uint8Array.of(9) }] },
        device: { fog: false, maxDraws: 3 },
    });
    const options = built();
    assert.equal(typeof options.bundle.fetch, 'function');
    assert.equal(options.bundle.id, 'b');
    assert.equal(options.bundle.local, false, 'a bundle at a URL is read in windows');
    // The canvas and its context cross to the presenter the app makes, and the
    // frame account stays here; there is no ready-made copy function any more.
    assert.equal(typeof options.device.canvas, 'object');
    assert.equal(typeof options.device.screen.configure, 'function');
    assert.equal(typeof options.device.onFrame, 'function');
    assert.equal(options.device.fog, false);
    assert.equal(options.device.maxDraws, 3);
    assert.deepEqual(options.device.adapter, { vendor: 'fake', architecture: '',
        description: 'a stand-in', features: [] });
    assert.equal(options.watchImport('STORM.dll', '_Foo@8', 1)?.args, 2);
    assert.equal(options.watchImport('game.dll', null, 268)?.args, 6);
    assert.equal(options.watchImport('other.dll', '_Foo@8', 1), null);
    assert.deepEqual(await options.storage.load(),
        [{ path: 'C:\\Install\\setup.exe', bytes: Uint8Array.of(9) }]);
    assert.deepEqual(remote.adapter, { vendor: 'fake', architecture: '',
        description: 'a stand-in' });
    await remote.dispose();
});

test('the device is asked for the features the engine draws with that the adapter has',
    async()=>{
        // Block compression keeps a program's DXT art compressed; depth clip
        // control lets a Direct3D 10 rasterizer state turn depth clipping off.
        // A feature the adapter has and nothing here uses is not asked for.
        const { remote, requested } = await connect();
        assert.deepEqual(requested.map(descriptor=>descriptor.requiredFeatures),
            [['texture-compression-bc', 'depth-clip-control']]);
        await remote.dispose();
    });

test('the remote speaker receives the run memory and its list at startup', async()=>{
    const { remote } = await connect({ audio: { drained: true } });
    const directory = remote.soundOutput();
    const device = connectSound(directory);
    assert.ok(deviceOf(device.output).current());
    assert.equal(directory.ram.buffer.byteLength, testRun.memory.buffer.byteLength);
    device.close();
    await remote.dispose();
});

test('the sound output\'s storage crosses once, at start', async()=>{
    const { remote, app } = await connect();
    const memory = remote.audio.memory();
    assert.equal(memory.table.byteLength, 64);
    assert.deepEqual(remote.audio.format(), { sampleRate: 48000, channels: 2 });
    assert.equal(app.attached.length, 1);
    assert.deepEqual(app.attached[0].options, { listen: false });
    await remote.dispose();
});

test('the sound output\'s shape is its track table, and nothing to fall back to', async()=>{
    // The whole surface a page has for its worklet is `memory()`/`format()`;
    // there is no `ring()` here for a caller to fall back to (docs/core/api.md's
    // `audio.memory()` row).
    const { remote } = await connect();
    assert.deepEqual(Object.keys(remote.audio.memory()), ['table']);
    assert.equal(typeof (/** @type {any} */ (remote.audio)).ring, 'undefined',
        'no ring() to fall back to -- a stale caller must be updated, not silently degraded');
    await remote.dispose();
});
test('an input event arrives at the router as it left the page', async()=>{
    const { remote, app } = await connect();
    remote.input.send({ kind: 'key', code: 'KeyA', down: true });
    remote.input.send({ kind: 'pointerMove', x: 10, y: 20, dx: 1, dy: -1 });
    await settled();
    assert.deepEqual(app.sent, [
        { kind: 'key', code: 'KeyA', down: true },
        { kind: 'pointerMove', x: 10, y: 20, dx: 1, dy: -1 },
    ]);
    await remote.dispose();
});

test('with concurrency input crosses through the ring, is read as the page writes it where no'
    + ' program runs, and keeps its order with what is posted after it', async()=>{
    // With concurrency every program stands in a worker of its own and this
    // thread runs none: no turn boundary comes to read the ring at. Read only
    // before a posted message, the pointer's motion waited for the page's next
    // request and reached the program in one burst, its window's queue
    // folding it into a single WM_MOUSEMOVE.
    const { remote, app } = await connect({ concurrency: 2 });
    const pacing = app.options.pacing;
    assert.ok(app.options.inbound === undefined, 'the ring is the host\'s, not the app\'s');
    remote.input.send({ kind: 'key', code: 'KeyA', down: true });
    remote.input.send({ kind: 'pointerMove', x: 10, y: 20, dx: 1, dy: -1 });
    await settled();
    assert.deepEqual(app.sent, [
        { kind: 'key', code: 'KeyA', down: true },
        { kind: 'pointerMove', x: 10, y: 20, dx: 1, dy: -1 },
    ], 'read with nothing posted after it and no turn');
    assert.equal(pacing.yield({ suspended: 0, fetching: 0, idlers: 0, spun: 0 }), null,
        'a turn boundary finds the ring read and goes straight on');
    assert.equal(app.sent.length, 2, 'each event once');
    remote.input.send({ kind: 'key', code: 'KeyB', down: true });
    await remote.diagnostics();
    assert.deepEqual(app.sent.at(-1), { kind: 'key', code: 'KeyB', down: true },
        'a request posted after an input event finds it read first');
    assert.equal(pacing.counts().yields, 0);
    await remote.dispose();
});

test('attaching with pointerLock asks the page canvas for the lock on a click', async()=>{
    const { remote } = await connect();
    let asked = 0;
    const viewport = { ...fakeViewport({ width: 320, height: 240 }),
        requestPointerLock: ()=>{ asked++; } };
    remote.input.attach(viewport, { pointerLock: true });
    viewport.fire('pointerdown', { clientX: 1, clientY: 1, button: 0, pointerId: 1 });
    assert.equal(asked, 1);
    remote.input.detach();
    remote.input.attach(viewport);
    viewport.fire('pointerdown', { clientX: 1, clientY: 1, button: 0, pointerId: 1 });
    assert.equal(asked, 1);
    await remote.dispose();
});

// A request the page sends and does not wait on (input attached, events asked for) that
// fails is a loss the page's handlers hear, never dropped.
test('a request the page does not wait on that fails is said to its loss handlers', async()=>{
    const { remote, app } = await connect();
    /** @type {any[]} */
    const losses = [];
    remote.on('loss', (/** @type {any} */ payload)=>losses.push(payload));
    app.input.detach = ()=>{
        throw new Error('no input to let go of');
    };
    remote.input.detach();
    await settled();
    assert.equal(losses.length, 1);
    assert.equal(losses[0].api, 'page');
    assert.match(losses[0].detail, /input was not detached: .*no input to let go of/);
    await remote.dispose();
});

test('a DOM event captured on the page is scaled by the frame the worker presented', async()=>{
    const { remote, app, built } = await connect();
    // The page's canvas is 320x240 on screen and keeps saying so; the worker
    // presents at 640x480, which is the space a click lives in.
    const viewport = fakeViewport({ width: 320, height: 240 });
    remote.input.attach(viewport);
    // The presenter reports a frame that reached the canvas; this is what the
    // presenter calls when the size changed or the run's first frame arrived.
    built().device.onFrame({ width: 640, height: 480, presented: 1, resized: true });
    await settled();
    assert.equal(remote.frames(), 1);
    viewport.fire('pointerdown', { clientX: 160, clientY: 120, button: 0, pointerId: 1 });
    await settled();
    const move = app.sent.find(event=>event.kind === 'pointerMove');
    assert.deepEqual([move.x, move.y], [320, 240]);
    assert.ok(app.sent.some(event=>event.kind === 'pointerButton' && event.button === 'left'));
    remote.input.detach();
    await settled();
    assert.equal(app.attached.length, 2);
    await remote.dispose();
});

test('the frame clock lies in the run\'s memory and reaches the page as its range', async()=>{
    const { remote, built } = await connect();
    const clock = built().device.frameClock;
    clock.tick(10);
    const reader = openFrameClock(await remote.frameClock());
    /** @type {number[]} */
    const times = [];
    assert.equal(reader.read(0, times), 1);
    clock.tick(26.5);
    assert.equal(reader.read(0, times), 2, 'the same memory: ticked there, read here');
    assert.deepEqual(times, [10, 26.5]);
    assert.equal((await remote.presented()).count, 2);
    await remote.dispose();
});

test('frames shown by the graphics worker, of which the page is told nothing, stop: the page says'
    + ' so by the run\'s clock', { timeout: 15_000 }, async t=>{
    /** @type {string[]} */
    const lines = [];
    t.mock.method(console, 'warn', (/** @type {string} */ line)=>{
        // Other runs of this file may still say what they lost.
        line.startsWith('stall: ') && lines.push(line);
    });
    const run = await createMemory({ memory: { hot: 16 << 20 } });
    const { place, attach } = run;
    const { remote, app, built } = await connect({ sleeps: true }, { run });
    t.after(async()=>{
        await remote.dispose();
        Object.assign(run, { place, attach });
    });
    const clock = built().device.frameClock;
    const from = performance.now();
    for (let frame = 0; frame < 60; frame++)
    {
        clock.tick(performance.now() - from);
        await new Promise(done=>setTimeout(done, 10));
    }
    assert.equal(remote.frames(), 0, 'no event of a frame');
    assert.deepEqual(lines, []);
    while (lines.length === 0)
    {
        await new Promise(done=>setTimeout(done, 20));
    }
    clock.tick(performance.now() - from);
    while (lines.length === 1)
    {
        await new Promise(done=>setTimeout(done, 20));
    }
    assert.match(lines[0], /^stall: no new frame for 3\d\d ms, the last shown 60: engine /);
    assert.match(lines[1], /^stall: frames go on after /);
    await settled();
    assert.equal(app.log.recent(50).filter((/** @type {any} */ one)=>one.category === 'stall')
        .length, 2, 'and in the journal');
});

test('a sound table in the run reaches the page by range without a native message', async()=>{
    const { remote, app, worker } = await connect();
    /** @type {any[]} */
    const seen = [];
    /** @type {any[]} */
    const native = [];
    worker.addEventListener('message', (/** @type {any} */ e)=>native.push(e.data.type));
    remote.on('sound-table', (/** @type {any} */ payload)=>seen.push(payload));
    await settled();
    const at = testRun.place(128);
    const table = new Uint8Array(testRun.memory.buffer, at, 128);
    try
    {
        app.emit('sound-table', { id: 'run', table });
        await until(()=>seen.length === 1);
        assert.deepEqual(native, []);
        assert.equal(seen[0].table.byteOffset, at);
        table[5] = 62;
        assert.equal(seen[0].table[5], 62);
        seen[0].table[6] = 22;
        assert.equal(table[6], 22);
    }
    finally
    {
        await remote.dispose();
        testRun.give(at);
    }
});

test('an event holding shared memory reaches the page as that memory, not a copy of it', async()=>{
    const { remote, app } = await connect();
    /** @type {any[]} */
    const seen = [];
    remote.on('sound-table', (/** @type {any} */ payload)=>seen.push(payload));
    await settled();
    // A process's track table, which the page's worklet reads as the process writes it.
    const table = new Uint8Array(new SharedArrayBuffer(16));
    app.emit('sound-table', { id: 3, table });
    await settled();
    assert.equal(seen.length, 1);
    assert.equal(seen[0].id, 3);
    assert.ok(seen[0].table.buffer instanceof SharedArrayBuffer, 'still shared memory');
    table[5] = 42;
    assert.equal(seen[0].table[5], 42, 'the same memory: written there, read here');
    await remote.dispose();
});

test('an event is prepared once and native handles in collections stay live', async t=>{
    const { remote, app } = await connect();
    t.after(()=>remote.dispose());
    /** @type {any[]} */
    const seen = [];
    remote.on('sound-table', (/** @type {any} */ payload)=>seen.push(payload));
    await settled();
    let reads = 0;
    app.emit('sound-table', { nested: [{ get count(){ reads++; return 4n; } }] });
    await until(()=>seen.length === 1);
    assert.equal(reads, 1);
    assert.deepEqual(seen[0], { nested: [{ count: 4 }] });
    const table = new Uint8Array(new SharedArrayBuffer(16));
    app.emit('sound-table', { tables: new Map([[1, new Set([table])]]) });
    await until(()=>seen.length === 2);
    table[5] = 83;
    assert.equal([...seen[1].tables.get(1)][0][5], 83);
});

test('a subscribed event reaches the page with its bytes intact', async()=>{
    const { remote, app } = await connect();
    /** @type {any[]} */
    const seen = [];
    remote.on('cursor', (/** @type {any} */ payload)=>seen.push(payload));
    await settled();
    app.emit('cursor', { width: 2, height: 1, hotSpot: { x: 0, y: 0 },
        bgra: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8), shown: true });
    await settled();
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].bgra, Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8));
    await remote.dispose();
});

test('an event the engine emitted before the start answer still reaches a handler '
    + 'registered on the returned controller, in order with a live one', async()=>{
    // The documented pattern is `const app = await createApp(...); app.on(...)`,
    // and `createRemoteApp`'s own `start` request has already resolved by the
    // time this function returns -- so a name `buildApp` emits before that,
    // like `hooks-bound`, is always "early" from the controller's point of view.
    const { remote, app } = await connect({}, {
        duringBuild: theApp=>theApp.emit('hooks-bound', { bound: ['idSIMD.dotPlaneDrawVert'],
            refused: [] }),
    });
    /** @type {any[]} */
    const seen = [];
    remote.on('hooks-bound', (/** @type {any} */ payload)=>seen.push(payload));
    await settled();
    assert.deepEqual(seen, [{ bound: ['idSIMD.dotPlaneDrawVert'], refused: [] }],
        'the construction-time emission was not lost');

    app.emit('hooks-bound', { bound: [], refused: ['idSIMD.cmpLTBit'] });
    await settled();
    assert.deepEqual(seen[1], { bound: [], refused: ['idSIMD.cmpLTBit'] },
        'and a live one after still arrives, in order behind the replayed one');
    await remote.dispose();
});

test('a handler given with the start hears what the engine told while the program was loaded',
    async()=>{
        // `layer-needed` is told as the program is loaded: before the start's answer,
        // before any controller exists to subscribe on.
        /** @type {any[]} */
        const seen = [];
        const { remote, app } = await connect({}, {
            duringBuild: theApp=>theApp.emit('layer-needed', { layer: 'dotnet48-x86' }),
            on: { 'layer-needed': (/** @type {any} */ payload)=>seen.push(payload) },
        });
        await settled();
        assert.deepEqual(seen, [{ layer: 'dotnet48-x86' }]);
        app.emit('layer-needed', { layer: 'dotnet48-amd64' });
        await settled();
        assert.deepEqual(seen[1], { layer: 'dotnet48-amd64' }, 'and a live one after it, once');
        assert.equal(seen.length, 2);
        await remote.dispose();
    });

test('a handler registered after a first one already claimed a name only sees '
    + 'what is live from then on', async()=>{
    const { remote, app } = await connect({}, {
        duringBuild: theApp=>theApp.emit('hooks-bound', { bound: ['idSIMD.dotPlaneDrawVert'],
            refused: [] }),
    });
    /** @type {any[]} */
    const early = [];
    remote.on('hooks-bound', (/** @type {any} */ payload)=>early.push(payload));
    await settled();
    /** @type {any[]} */
    const late = [];
    remote.on('hooks-bound', (/** @type {any} */ payload)=>late.push(payload));
    await settled();
    app.emit('hooks-bound', { bound: [], refused: [] });
    await settled();

    assert.equal(early.length, 2, 'the first subscriber got the replay, then the live one');
    assert.deepEqual(late, [{ bound: [], refused: [] }],
        'the later subscriber to the same name got no replay, only the live one');
    await remote.dispose();
});

test('run and its report use the link, only a nonempty volume needs a message', async t=>{
    for (const collectOnExit of [false, true])
    {
        const { worker, remote, app } = await connect({ collectOnExit });
        const posted = t.mock.method(worker, 'postMessage');
        /** @type {any[]} */
        const messages = [];
        worker.addEventListener('message', (/** @type {any} */ e)=>messages.push(e.data));
        if (collectOnExit)
        {
            app.session.export = ()=>[];
        }
        assert.equal(await remote.run(), 7);
        assert.equal(posted.mock.callCount(), 0);
        assert.deepEqual(messages, []);
        assert.deepEqual(remote.registry().toJSON(), { HKLM: {} });
        await remote.dispose();
    }
});

test('a large registry travels over the link while the volume is in flight', async()=>{
    const { remote, worker, app } = await connect({ collectOnExit: true });
    const text = 'x'.repeat(1 << 20);
    app.registry = ()=>({ toJSON: ()=>({ HKLM: { text } }) });
    const receive = worker.onmessage;
    let arrived = false;
    /** @type {any} */
    let delayed;
    worker.onmessage = (/** @type {any} */ event)=>{
        delayed = event;
    };
    const before = remote.traffic().answer;
    const run = remote.run().then((/** @type {number} */ code)=>{
        arrived = true;
        return code;
    });
    await until(()=>delayed && remote.traffic().answer > before);
    assert.equal(arrived, false);
    receive(delayed);
    assert.equal(await run, 7);
    assert.equal(remote.registry().toJSON().HKLM.text === text, true);
    assert.equal(remote.session.export().length, 1);
    await remote.dispose();
});

test('a failed collecting run releases its pending volume', async()=>{
    const { remote, app } = await connect({ collectOnExit: true });
    app.exitWith = Error('cannot export');
    await assert.rejects(remote.run(), /cannot export/);
    app.exitWith = 9;
    assert.equal(await remote.run(), 9);
    assert.equal(remote.session.export().length, 1);
    await remote.dispose();
});

test('run answers with the exit code and what the exit left behind', async()=>{
    const { remote } = await connect({ collectOnExit: true });
    assert.throws(()=>remote.session.export(), /not exited/);
    assert.equal(await remote.run({ maxTurns: 5 }), 7);
    assert.deepEqual(remote.session.export().map((/** @type {any} */ file)=>
        [file.path, file.size, [...file.bytes]]), [['C:\\a.txt', 2, [1, 2]]]);
    assert.deepEqual(remote.registry().toJSON(), { HKLM: {} });
    assert.deepEqual(remote.systemLibraries(), ['KERNEL32.dll', 'D3D9.dll'],
        'and what an installer\'s output is sorted against');
    await remote.dispose();
});

test('an exit\'s volume is moved to the page rather than copied', async()=>{
    // An installer's volume is a gigabyte and more, and a copy of it on each
    // side of the port is more than a page need have room for.
    const { remote, app, worker } = await connect({ collectOnExit: true });
    /** @type {any[]} */
    const received = [];
    worker.addEventListener('message', (/** @type {any} */ e)=>received.push(e.data));
    // Two files over one buffer, as a copy between them leaves them: moved once.
    const one = Uint8Array.of(1, 2, 3);
    const written = [{ path: 'C:\\a.txt', bytes: one.subarray(0, 2) },
        { path: 'C:\\b.txt', bytes: one.subarray(2) }];
    app.session.export = ()=>written;
    assert.equal(await remote.run(), 7);
    assert.deepEqual(remote.session.export().map((/** @type {any} */ file)=>[...file.bytes]),
        [[1, 2], [3]]);
    assert.equal(received.length, 1);
    assert.equal(received[0].result.length, 1, 'one native backing for both files');
    assert.ok(received[0].result[0] instanceof ArrayBuffer, 'no metadata outside the link');
    const [a, b] = remote.session.export();
    assert.equal(a.bytes, a.pieces[0], 'the bytes are the moved piece');
    assert.equal(a.bytes.buffer, b.bytes.buffer, 'the original backing is still shared');
    assert.equal(a.bytes.buffer, received[0].result[0], 'the exact received buffer');
    assert.equal(one.buffer.byteLength, 0, 'the worker holds none of it');
    await assert.rejects(remote.files.read('C:\\a.txt'), /went to the page with the exit/);
    await remote.dispose();
});

test('an exit keeps a short last piece at its true offset and releases each page-file loan',
    async t=>{
        const { remote, app } = await connect({ collectOnExit: true });
        t.after(()=>remote.dispose());
        const tail = Uint8Array.of(7, 8);
        let releases = 0;
        const entry = {
            path: 'C:\\sparse.bin', get bytes(){ throw new Error('made whole'); },
            contents: { flat: null, size: 10, pieceSize: 4, get pieces(){
                throw new Error('read the entire page file');
            }, paged: {
                piece: (/** @type {number} */ i)=>i === 2 ? tail : undefined,
                release: ()=>{ releases++; },
            } },
        };
        const exported = /** @type {any} */ (entry);
        app.session.export = ()=>[exported];
        assert.equal(await remote.run(), 7);
        assert.equal(releases, 1);
        assert.equal(tail.byteLength, 0, 'transferred the storage returned by the page file');
        const [file] = remote.session.export();
        assert.deepEqual(file.pieces, [null, null, Uint8Array.of(7, 8)]);
        assert.deepEqual([...file.bytes], [0, 0, 0, 0, 0, 0, 0, 0, 7, 8]);
    });

test('a session file reads by range after snapshot release and keeps its position', async t=>{
    const { remote, app } = await connect({ collectOnExit: true });
    t.after(()=>remote.dispose());
    let released = false;
    const source = { path: 'stored', size: 2,
        async read(/** @type {number} */ at, /** @type {number} */ length){
            assert.equal(released, true);
            assert.deepEqual([at, length], [0, 2]);
            return Uint8Array.of(3, 4);
        },
    };
    const written = { path: 'live', bytes: Uint8Array.of(5), contents: { size: 1, flat: null,
        paged: { piece: ()=>Uint8Array.of(5), release: ()=>{ released = true; } } } };
    const entries = /** @type {any} */ ([source, written]);
    app.session.export = ()=>entries;
    await remote.run();
    const [stored, live] = remote.session.export();
    assert.equal(stored.path, 'stored');
    assert.equal(live.path, 'live');
    assert.deepEqual(stored.bytes, Uint8Array.of(3, 4));
    assert.deepEqual(live.bytes, Uint8Array.of(5));
});

test('an export failure lets go of all page-file loans', async t=>{
    const { remote, app } = await connect({ collectOnExit: true });
    t.after(()=>remote.dispose());
    let releases = 0;
    app.session.export = ()=>[0, 1].map(index=>({
        path: String(index), bytes: Uint8Array.of(1),
        contents: { size: 1, flat: null, paged: {
            piece: ()=>{
                if (!index)
                {
                    throw new Error('disk read failed');
                }
                return Uint8Array.of(1);
            },
            release: ()=>{ releases++; },
        } },
    }));
    await assert.rejects(remote.run(), /disk read failed/);
    assert.equal(releases, 2);
});

test('a refused snapshot release still releases every other exit file', async t=>{
    const { remote, app } = await connect({ collectOnExit: true });
    t.after(()=>remote.dispose());
    let releases = 0;
    app.session.export = ()=>[0, 1].map(index=>({
        path: String(index), bytes: Uint8Array.of(1),
        contents: { size: 1, flat: null, paged: {
            piece: ()=>Uint8Array.of(1),
            release(){
                releases++;
                if (!index)
                {
                    throw Error('cannot release');
                }
            },
        } },
    }));
    await assert.rejects(remote.run(), /cannot release/);
    assert.equal(releases, 2);
});

test('a file the volume keeps in pieces crosses in them, never made whole on the way', async()=>{
    // A game's 1.5 GB archive file was glued into one buffer to cross: one
    // allocation more than the worker could make, and the bottle was lost.
    const { remote, app } = await connect({ collectOnExit: true });
    const first = Uint8Array.of(1, 2, 3, 4);
    const last = Uint8Array.of(9, 9, 9, 9);
    const entry = { path: 'C:\\Game\\big.dat' };
    Object.defineProperty(entry, 'bytes', { enumerable: true, get: ()=>{
        throw new Error('made whole in the worker');
    } });
    Object.defineProperty(entry, 'contents', { value: { size: 10, flat: null,
        pieces: [first, undefined, last] } });
    const exported = /** @type {any} */ (entry);
    app.session.export = ()=>[exported];
    assert.equal(await remote.run(), 7);
    const [file] = remote.session.export();
    assert.equal(file.size, 10);
    assert.equal(file.pieces.length, 3, 'its pieces, a missing one as none');
    assert.equal(file.pieces[1], null);
    assert.equal(first.buffer.byteLength, 0, 'moved, not copied');
    assert.deepEqual([...file.bytes], [1, 2, 3, 4, 0, 0, 0, 0, 9, 9], 'whole only when read');
    await remote.dispose();
});

test('a message crosses as it is: a refused field leaves the original bytes intact',
    async()=>{
        const { port1, port2 } = new MessageChannel();
        opened.push(()=>{
            port1.close();
            port2.close();
        });
        /** @type {any[]} */
        const seen = [];
        port2.onmessage = ({ data })=>seen.push(data);
        const bytes = Uint8Array.of(1, 2, 3);
        assert.equal(postAsItIs(port1, { bytes }, [bytes.buffer]), true);
        assert.equal(bytes.byteLength, 0, 'moved');
        // A wasm memory's buffer is not detachable.
        const memory = new WebAssembly.Memory({ initial: 1 });
        new Uint8Array(memory.buffer).set([4, 5]);
        assert.equal(postAsItIs(port1, { view: new Uint8Array(memory.buffer, 0, 2) },
            [memory.buffer]), false);
        assert.equal(memory.buffer.byteLength, 65536, 'still the memory\'s');
        const shared = new Uint8Array(new SharedArrayBuffer(12));
        // As a thread's set-up has it: no other message carries any (`shared-messages.mjs`).
        assert.equal(postAsItIs(port1, { type: 'page-link', end: shared, dropped: ()=>1 }), false);
        await settled();
        assert.deepEqual(seen[0].bytes, Uint8Array.of(1, 2, 3));
        assert.deepEqual([...seen[1].view], [4, 5]);
        shared[3] = 24;
        assert.equal(seen[2].end[3], 24);
        assert.deepEqual(seen[2], { type: 'page-link', end: shared });
    });

test('a run is given the limits the page named, and none where it named none', async()=>{
    const { remote, app } = await connect();
    await remote.run();
    assert.equal(app.ranWith, undefined);
    for (const limits of [{ maxTurns: 5 }, { timeoutMs: 300 }])
    {
        await remote.run(limits);
        assert.deepEqual(app.ranWith, limits);
    }
    await remote.dispose();
});

test('a failed run rejects with the reason and trace the page shows', async()=>{
    const { remote, app } = await connect();
    app.exitWith = Object.assign(new Error('the guest faulted'),
        { reason: 'guest-fault', traceText: 'eip=0x1234' });
    await assert.rejects(remote.run(), (/** @type {any} */ e)=>{
        assert.equal(e.message, 'the guest faulted');
        assert.equal(e.reason, 'guest-fault');
        assert.equal(e.traceText, 'eip=0x1234');
        return true;
    });
    await remote.dispose();
});

test('the page reads the journal, the frames and the phases through the keeper', async()=>{
    const { remote, app, keeper } = await connect();
    app.write('one');
    app.write('two');
    app.frame();
    // A write is picked up by the keeper's next poll; wait for it rather than
    // guessing a cadence under whatever load the suite is running at.
    await until(async()=>(await remote.log.recent(1)).length === 1);
    const crossed = remote.traffic().request;

    // A read is a request to a worker now, not a decode on this thread: that
    // is the whole point, and it is why every one of them is a promise.
    const recent = remote.log.recent(1);
    assert.ok(recent instanceof Promise, 'the page holds no reader of its own');
    assert.deepEqual((await recent).map((/** @type {any} */ r)=>r.text), ['two']);
    const first = await remote.log.drain(0, 10);
    assert.deepEqual(first.records.map((/** @type {any} */ r)=>r.text), ['one', 'two']);
    assert.equal(first.next, 2);
    assert.deepEqual(await remote.log.drain(first.next, 10),
        { records: [], from: 2, next: 2, lost: 0 });

    const frames = await remote.log.frames(8);
    assert.equal(frames.length, 1, 'the frame the engine closed, read out of its table');
    const profile = await remote.log.profile(1);
    assert.equal(profile.frames, 1);
    assert.ok(profile.phases.some((/** @type {any} */ phase)=>phase.name === 'turn'),
        'and the phase inside it');
    assert.deepEqual(await remote.log.counters('log'), { rejected: 0 });
    // An engine that published no account and no pool: every zone not measured.
    const unmeasured = { bytes: 'not measured', pools: {}, notMeasured: [] };
    assert.deepEqual(await remote.log.zones(), { guest: unmeasured, translation: unmeasured });
    assert.equal((await remote.log.table('log', 'frames'))?.written, 1);
    assert.equal(typeof await remote.log.word(0), 'string');
    assert.deepEqual(await remote.log.threads(), []);
    assert.deepEqual(await remote.log.guestByModule(), {});
    assert.deepEqual(await remote.log.stats(),
        { written: 2, capacity: 4096, lost: 0, rejected: 0 });
    const journal = remote.log.memory()?.journal;
    assert.ok(journal?.records.buffer instanceof SharedArrayBuffer
        && journal.dictionary.memory instanceof WebAssembly.Memory,
    'the journal lies in the run\'s memory, which crossed as it is');

    assert.equal(remote.traffic().request, crossed,
        'not one of those reads was a message to the engine');

    // The writer's gate is the one thing that still crosses: a level says what
    // is kept, and only the thread that keeps it can be told.
    await remote.log.setDefaultLevel('debug');
    assert.deepEqual(app.levels, ['debug']);
    assert.equal(remote.traffic().request, crossed + 1);

    assert.equal(keeper.sent.length, 1);
    assert.deepEqual(Object.keys(keeper.sent[0]).sort(), ['at', 'memory', 'type']);
    assert.ok(keeper.sent[0].memory instanceof WebAssembly.Memory);
    assert.ok(Number.isInteger(keeper.sent[0].at));
    assert.equal(keeper.sent[0].type, 'join');
    await remote.dispose();
});

test('with concurrency the frames, drops, profile and figures are the presenting process\'s,'
    + ' the one on the engine\'s thread among them, read by the keeper; with no frame yet they are'
    + ' not measured, never zeros', async()=>{
    const { remote, app } = await connect({ concurrency: 2 });
    const before = remote.traffic().request;
    const none = /** @type {any} */ (await remote.log.drops());
    assert.match(none.notMeasured, /^not measured/);
    assert.equal('fps' in none, false);
    assert.match((await remote.log.profile()).notMeasured, /^not measured/);
    // The run's own program, a launcher, draws once.
    app.frame();
    await until(async()=>(await remote.log.frames(8)).length === 1);
    // A process is another app here: its tables in the run's memory, as its worker's are.
    /** @param {number} id @param {ReturnType<typeof fakeApp> | null} one */
    const process = (id, one)=>app.emit('process-tables',
        { id, places: one && journalPlaces(one.log.memory()) });
    let time = 0;
    const game = fakeApp({ now: ()=>(time += 4) });
    const helper = fakeApp();
    [1, 2, 3].forEach(()=>game.frame());
    helper.frame();
    process(8, game);
    process(16, helper);
    await until(async()=>(await remote.log.frames(8)).length === 3);
    assert.ok(/** @type {any} */ (await remote.log.drops(100)).fps > 0, 'the game\'s rate');
    assert.equal((await remote.log.profile(2)).frames, 3);
    assert.equal((await remote.log.live())?.phases[0].count, 3);
    assert.equal((await remote.log.table('log', 'frames'))?.used, 3);
    process(8, null);
    await until(async()=>(await remote.log.frames(8)).length === 1);
    // Alike in frames: the later one, then the run's own program again.
    helper.frame();
    await until(async()=>(await remote.log.frames(8)).length === 2);
    process(16, null);
    await until(async()=>(await remote.log.frames(8)).length === 1);
    assert.equal(remote.traffic().request, before, 'nothing was asked of the engine');
    await remote.dispose();
});

test('all launcher counters and live figures come from the keeper without engine calls',
    async t=>{
        const { remote, app } = await connect();
        t.after(()=>remote.dispose());
        const describe = t.mock.method(app, 'diagnostics');
        app.frame();
        const before = remote.traffic().request;
        await Promise.all([
            remote.log.counters('cpu'), remote.log.counters('loader'), remote.log.counters('app'),
            remote.log.zones(), remote.log.live(), remote.log.guestByModule(), remote.log.threads(),
        ]);
        assert.equal(remote.traffic().request, before);
        assert.equal(describe.mock.callCount(), 0);
        // Explicit full reports are still allowed to ask the engine.
        await remote.diagnostics('audio');
        assert.equal(remote.traffic().request, before + 1);
        assert.equal(describe.mock.callCount(), 1);
    });

test('the log block is handed over once, in the answer that starts the program', async()=>{
    const { remote, app } = await connect();
    app.write('one');
    app.frame();
    await settled();
    await remote.log.recent(10);
    await remote.log.frames(8);
    await remote.log.profile(1);
    await remote.log.guestByModule();
    await remote.log.threads();
    await remote.run();
    assert.equal(app.memories, 1, 'asked for at start and never again');
    await remote.dispose();
    await remote.dispose().catch(()=>{});
    assert.equal(app.memories, 1);
});

test('a rebuilt process hands the keeper the next block via the two run links', async()=>{
    const { remote, app, keeper } = await connect();
    const child = createJournal({ run: testRun, now: ()=>0, capacity: 64, sequenceBase: 5 });
    child.write(Level.INFO, 'child', 'after the swap');
    const before = remote.log.memory();
    app.log.memory = ()=>({ ...before, journal: child.memory() });
    app.emit('process-started', { image: 'child', sequenceBase: 5 });
    await until(()=>remote.log.memory() !== before);
    const records = await remote.log.drain(5, 10);
    assert.deepEqual(records.records.map((/** @type {any} */ r)=>r.text), ['after the swap']);
    assert.ok(remote.log.memory().journal.dictionary.memory instanceof WebAssembly.Memory);
    assert.equal(keeper.sent.length, 1);
    assert.deepEqual(Object.keys(keeper.sent[0]).sort(), ['at', 'memory', 'type']);
    assert.ok(keeper.sent[0].memory instanceof WebAssembly.Memory);
    assert.ok(Number.isInteger(keeper.sent[0].at));
    await remote.dispose();
});

test('diagnostics cross as they are, less what a clone refuses, whole or one layer', async()=>{
    const { remote } = await connect();
    const layers = await remote.diagnostics();
    assert.equal(layers.length, 3);
    assert.deepEqual(layers[2], { name: 'page-link', status: 'ready',
        metrics: { eventsLost: 0, lastLost: '' } }, 'and the events the page link lost');
    assert.equal(layers[0].metrics.instructions, 5);
    assert.equal('ring' in layers[0].metrics, false, 'a function is left out');
    assert.deepEqual(layers[0].metrics.tail, Uint8Array.of(1, 2), 'bytes stay bytes');
    assert.equal(layers[0].metrics.texels.byteLength, 4096, 'large ones too, uncut');
    assert.deepEqual(layers[0].metrics.handle, {}, 'an object with nothing of its own is empty');
    assert.deepEqual(layers[0].metrics.pages, new Map([[1, 2]]), 'a Map as itself');
    const one = await remote.diagnostics('audio');
    assert.deepEqual(one, [{ name: 'audio', metrics: { tracks: 2 } }]);
    assert.deepEqual(await remote.diagnostics('nothing'), []);
    const counted = remote.traffic();
    assert.ok(counted.request >= 3 && counted.answer >= 3, 'the port counts what crossed');
    await remote.dispose();
});

test('the page lists and reads the volume while the program runs', async()=>{
    const { remote } = await connect();
    assert.deepEqual(await remote.files.list('C:'),
        [{ name: 'a.txt', path: 'C:\\a.txt', directory: false, size: 2, modified: 0 }]);
    assert.deepEqual(await remote.files.read('C:\\a.txt'), Uint8Array.of(1, 2));
    await remote.dispose();
});

test('the page makes a directory and writes a file in the volume while the program runs',
    async()=>{
        made.length = 0;
        const { remote } = await connect();
        assert.equal(await remote.files.createDirectory('C:\\Windows\\Fonts'), true);
        assert.equal(await remote.files.createDirectory('C:\\Windows'), false, 'one that is there');
        await remote.files.write('C:\\Windows\\Fonts\\a.fon', Uint8Array.of(7, 8));
        assert.equal(await remote.files.remove('C:\\a.txt'), true);
        assert.equal(await remote.files.remove('C:\\none.txt'), false, 'nothing there');
        assert.deepEqual(made, [['directory', 'C:\\Windows\\Fonts'],
            ['directory', 'C:\\Windows'], ['file', 'C:\\Windows\\Fonts\\a.fon', [7, 8]],
            ['remove', 'C:\\a.txt'], ['remove', 'C:\\none.txt']]);
        await remote.dispose();
    });

test('the page reads guest memory and the images mapped while the program runs', async()=>{
    const { remote } = await connect();
    assert.deepEqual(await remote.debug.read(0x401000, 4), Uint8Array.of(0, 1, 2, 3));
    assert.deepEqual(await remote.debug.modules(),
        [{ name: 'GAME.EXE', base: 0x400000, size: 0x1000 }]);
    await remote.dispose();
});

test('the page starts, reads and stops the account of where the guest ran', async()=>{
    const { remote, app } = await connect();

    assert.equal(await remote.guestProfile.available(), true);
    assert.equal(await remote.guestProfile.start({ keepCode: true }), true);
    assert.deepEqual(await remote.guestProfile.read(), {
        entries: [{ address: 0x401000, instructions: 12, hits: 12 }],
        dropped: 1,
    });
    await remote.guestProfile.stop();
    assert.deepEqual((await remote.guestProfile.instructionStats()).counters, { RETIRED: 3 });

    // keepCode is the whole reason the options object crosses: without it the
    // account is the compiler's blocks rather than the interpreter's steps.
    assert.deepEqual(app.profiled, [{ start: { keepCode: true } }, { stop: true }]);
    await remote.dispose();
});

test('visibility reaches the engine as pacing, never as an event', async()=>{
    // A page out of sight, told on the run's link as the page starts.
    const page = /** @type {any} */ (globalThis).document;
    /** @type {any} */ (globalThis).document = { hidden: true, addEventListener(){},
        removeEventListener(){} };
    try
    {
        const { remote, app, built } = await connect();
        await settled();
        assert.equal(built().pageHidden(), true);
        assert.equal(app.sent.length, 0);
        await remote.dispose();
    }
    finally
    {
        /** @type {any} */ (globalThis).document = page;
    }
});

test('a page that goes for good destroys its device and ends nothing; one kept to come back to does'
    + ' neither',
async()=>{
    const global = /** @type {any} */ (globalThis);
    const { document } = global;
    /** @type {Set<(event: any) => void>} */
    const leaving = new Set();
    global.document = { hidden: false, addEventListener(){}, removeEventListener(){},
        defaultView: {
            addEventListener: (/** @type {string} */ name, /** @type {any} */ fn)=>
                void (name === 'pagehide' && leaving.add(fn)),
            removeEventListener: (/** @type {string} */ name, /** @type {any} */ fn)=>
                leaving.delete(fn),
        } };
    try
    {
        const { remote, app, built } = await connect();
        await settled();
        let destroyed = 0;
        let disposed = 0;
        const { dispose } = app;
        app.dispose = ()=>{
            disposed++;
            return dispose?.call(app);
        };
        built().device.device.destroy = ()=>destroyed++;
        assert.equal(leaving.size, 1);
        leaving.forEach(fn=>fn({ persisted: true }));
        await settled();
        assert.deepEqual([disposed, destroyed], [0, 0], 'kept to come back to');
        leaving.forEach(fn=>fn({ persisted: false }));
        await settled();
        assert.deepEqual([disposed, destroyed], [0, 1], 'the browser ends the run');
        await remote.dispose();
        assert.equal(leaving.size, 0);
    }
    finally
    {
        global.document = document;
    }
});

test('a refused start lets go of the keeper, the visibility listener and the engine', async()=>{
    const global = /** @type {any} */ (globalThis);
    const { document, Worker } = global;
    const listeners = new Set();
    let closed = 0;
    global.document = {
        addEventListener: (/** @type {string} */ name, /** @type {any} */ fn)=>listeners.add(fn),
        removeEventListener: (/** @type {string} */ name, /** @type {any} */ fn)=>listeners.delete(fn),
    };
    global.Worker = class {
        terminate(){
            closed++;
        }
    };
    try
    {
        const worker = { onmessage: null, onerror: null, postMessage(){
            throw Error('cannot send start');
        } };
        const options = { executable: Uint8Array.of(0x4d, 0x5a) };
        await assert.rejects(createRemoteApp({ worker, options }), /cannot send start/);
        assert.equal(closed, 1);
        assert.equal(listeners.size, 0);
        assert.equal(worker.onmessage, null);
        assert.equal(worker.onerror, null);
    }
    finally
    {
        global.document = document;
        global.Worker = Worker;
    }
});

test('a failed disposal removes page handlers and ends keeper calls', async()=>{
    const { worker, remote, app, built } = await connect();
    let destroyed = 0;
    built().device.device.destroy = ()=>destroyed++;
    app.dispose = ()=>{
        throw Error('cannot finish');
    };
    await assert.rejects(remote.dispose(), /cannot finish/);
    assert.equal(destroyed, 1);
    assert.equal(worker.onmessage, null);
    assert.equal(worker.onerror, null);
    assert.equal(remote.log.memory(), null);
    await assert.rejects(remote.log.recent(1), /gone/);
});

test('a live controller and engine release both executable buffers after loading', async()=>{
    const { setFlagsFromString } = await import('node:v8');
    const { runInNewContext } = await import('node:vm');
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc');
    const start = async()=>{
        const executable = new Uint8Array(2 << 20);
        const { app, remote } = await connect({ executable, collectOnExit: true });
        const page = new WeakRef(executable.buffer);
        const engine = new WeakRef(app.options.executable.buffer);
        assert.notEqual(page.deref(), engine.deref());
        // The loader has consumed the file. Keep its callbacks and the run alive.
        app.options.executable = undefined;
        return { page, engine, remote };
    };
    const { page, engine, remote } = await start();
    try
    {
        await settled();
        for (let turn = 0; turn < 3; turn++)
        {
            await new Promise(done=>setImmediate(done));
            gc();
        }
        assert.deepEqual([page.deref() === undefined, engine.deref() === undefined],
            [true, true], 'both the page and the engine released the image');
        assert.equal(await remote.run(), 7);
        assert.equal(remote.session.export().length, 1);
    }
    finally
    {
        await remote.dispose();
    }
});

test('a live engine port releases each run after disposal or a failed start', async t=>{
    const { setFlagsFromString } = await import('node:v8');
    const { runInNewContext } = await import('node:vm');
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc');
    const channel = new MessageChannel();
    /** @type {WeakRef<WebAssembly.Memory>[]} */
    const runs = [];
    let refuse = false;
    const serving = serveEngine(channel.port2, {
        createApp: async options=>{
            const run = await createMemory({ memory: { hot: 64 << 20 }, small: 16 << 20 });
            runs.push(new WeakRef(run.memory));
            options.onRunMemory?.(run, ()=>Promise.resolve(), ()=>Promise.resolve());
            if (refuse)
            {
                throw Error('failed after placement');
            }
            return /** @type {any} */ (fakeApp({ run }));
        },
    });
    t.after(()=>{
        serving.close();
        channel.port1.close();
        channel.port2.close();
    });
    const start = ()=>createRemoteApp({ worker: channel.port1,
        options: { executable: Uint8Array.of(0x4d, 0x5a) } });
    for (refuse of [false, true, false])
    {
        if (refuse)
        {
            await assert.rejects(start(), /failed after placement/);
        }
        else
        {
            await (await start()).dispose();
        }
        await settled();
        for (let turn = 0; turn < 3; turn++)
        {
            await new Promise(done=>setImmediate(done));
            gc();
        }
        assert.equal(runs.at(-1)?.deref() === undefined, true,
            refuse ? 'failed start retained the run' : 'idle worker retained the run');
    }
    assert.equal(runs.length, 3);
});

async function canvasHost(/** @type {import('node:test').TestContext} */ t){
    const { remote, worker } = await connect();
    await remote.dispose();
    const env = /** @type {any} */ (globalThis);
    const { Worker, MutationObserver } = env;
    t.after(()=>{
        env.Worker = Worker;
        env.MutationObserver = MutationObserver;
    });
    let observers = 0;
    env.MutationObserver = class {
        constructor(){
            observers++;
        }
        observe(){}
        disconnect(){}
    };
    env.Worker = class {
        /** @param {URL} url */
        constructor(url){
            if (url.pathname.endsWith('engine.worker.js'))
            {
                return worker;
            }
            const keeper = openTestKeeper();
            opened.push(keeper.close);
            return Object.assign(keeper.port, { terminate: keeper.close });
        }
    };
    const canvas = { width: 10, height: 10, ownerDocument: {}, isConnected: true };
    return { worker, canvas, count: ()=>observers };
}

test('disposable canvases terminate immediately on close, crash and startup failure', async t=>{
    for (const outcome of ['close', 'crash', 'refused', 'cancelled'])
    {
        await t.test(outcome, async item=>{
            const { worker, canvas, count } = await canvasHost(item);
            const abort = new AbortController();
            const start = ()=>createApp({ canvas, executable: Uint8Array.of(0x4d, 0x5a),
                reuseCanvas: false, startSignal: abort.signal, device: { graphicsWorker: false } });
            if (outcome === 'refused')
            {
                item.mock.method(worker, 'postMessage', ()=>{ throw Error('refused start'); });
                await assert.rejects(start(), /refused start/);
            }
            else if (outcome === 'cancelled')
            {
                item.mock.method(worker, 'postMessage', ()=>{});
                const starting = start();
                await new Promise(done=>setImmediate(done));
                abort.abort();
                await assert.rejects(starting, /cancelled start/);
            }
            else
            {
                const session = await start();
                if (outcome === 'crash')
                {
                    worker.onerror?.({ message: 'game worker crashed' });
                }
                await Promise.all([session.dispose(), session.dispose()]);
            }
            assert.equal(worker.terminated, 1);
            assert.equal(count(), 0);
            assert.equal(worker.onmessage, null);
            assert.equal(worker.onerror, null);
        });
    }
});

test('a reused canvas has one idle watch, including after a refused restart', async t=>{
    const { worker, canvas, count } = await canvasHost(t);
    const start = ()=>createApp({ canvas, executable: Uint8Array.of(0x4d, 0x5a),
        device: { graphicsWorker: false } });
    const first = await start();
    await first.dispose();
    assert.equal(count(), 1);
    const refuse = t.mock.method(worker, 'postMessage', ()=>{
        throw Error('refused restart');
    });
    await assert.rejects(start(), /refused restart/);
    refuse.mock.restore();
    assert.equal(count(), 2, 'watch restored after the failed restart');
    const next = await start();
    await first.dispose();
    assert.equal(count(), 2, 'a stale dispose cannot watch a live canvas');
    await assert.rejects(start(), /already running/);
    await Promise.all([next.dispose(), next.dispose()]);
    assert.equal(count(), 3, 'one disposal and one watch for this run');
});

test('disposing rejects whatever was still waiting and leaves the worker to the caller', async()=>{
    const { remote, app, worker } = await connect();
    app.run = ()=>new Promise(()=>{});
    const running = remote.run();
    await remote.dispose();
    await assert.rejects(running, /disposed/);
    assert.equal(app.disposed, 1);
    assert.equal(worker.terminated, 0);
    assert.equal(worker.onmessage, null);
    assert.equal(worker.onerror, null);
    await assert.rejects(remote.diagnostics(), /gone/);
    worker.terminate();
});

test('a refused log handoff retires the program before another start', async()=>{
    const { remote, worker, app } = await connect();
    await remote.dispose();
    const options = { executable: Uint8Array.of(0x4d, 0x5a) };
    const keeper = { postMessage(){
        throw Error('cannot attach');
    } };
    await assert.rejects(createRemoteApp({ worker, options, keeper }), /cannot attach/);
    assert.equal(app.disposed, 2);
    assert.equal(worker.onmessage, null);
    const next = await createRemoteApp({ worker, options });
    await next.dispose();
    assert.equal(app.disposed, 3);
});

test('losing the keeper during the first journal handoff ends the start', async t=>{
    const { remote, worker, app } = await connect();
    await remote.dispose();
    const keeper = Object.assign(new EventTarget(), {
        postMessage(){
            queueMicrotask(()=>keeper.dispatchEvent(new Event('error')));
        },
    });
    const lost = t.mock.method(console, 'error', ()=>{});
    const options = { executable: Uint8Array.of(0x4d, 0x5a) };
    await assert.rejects(createRemoteApp({ worker, options, keeper }), /closed|gone/i);
    assert.ok(lost.mock.calls.some(call=>String(call.arguments[0]).includes('keeper failed')));
    assert.equal(app.disposed, 2);
    assert.equal(worker.onmessage, null);
});

test('a second program starts in the same worker with the canvas it already has', async()=>{
    const { remote, worker, built } = await connect();
    await remote.dispose();
    const again = await createRemoteApp({ worker, options: {
        executable: Uint8Array.of(0x4d, 0x5a),
    } });
    assert.equal(typeof built().device.onFrame, 'function');
    assert.equal(again.frames(), 0);
    await again.dispose();
    worker.terminate();
});

test('a watch spec names libraries whole or by ordinal', ()=>{
    const watch = watchFrom({ libraries: { 'a.dll': null, 'b.dll': [3, 4] }, strings: [1] });
    assert.deepEqual(watch('A.DLL', '_Name@12', 9), { args: 3 });
    assert.deepEqual(watch('a.dll', null, 9), { args: 6 });
    assert.equal(watch('a.dll', 'Undecorated', 9), null);
    assert.deepEqual(watch('b.dll', null, 4), { args: 6, strings: [1] });
    assert.equal(watch('b.dll', null, 5), null);
    assert.equal(watch('c.dll', '_Name@12', 9), null);
});

test('what the page tells on its link the worker sees between two turns', async()=>{
    const nothing = { suspended: 0, fetching: 0, idlers: 0, spun: 0 };
    let clock = 0;
    const now = ()=>clock;

    const same = await connect({}, { now });
    // The page's end opened, its first record taken by the engine's serve.
    await settled();
    assert.equal(same.built().pacing.yield(nothing), null);
    clock = PAGE_YIELD_MS;
    assert.ok(same.built().pacing.yield(nothing),
        "a port on the same thread yields on the page's clock");
    await same.remote.dispose();

    clock = 0;
    const looks = await connect({}, { threaded: true, now });
    await settled();
    clock = PAGE_YIELD_MS;
    assert.equal(looks.built().pacing.yield(nothing), null,
        "a worker holds its thread past the page's interval");
    clock = WORKER_YIELD_MS;
    assert.ok(looks.built().pacing.yield(nothing), 'and yields on its own');
    await looks.remote.dispose();

    clock = 0;
    const { remote, built } = await connect({}, { threaded: true, now });
    await settled();
    const pacing = built().pacing;
    assert.equal(typeof pacing.yield, 'function');
    assert.equal(pacing.yield(nothing), null, 'nothing posted since start');
    remote.input.send({ kind: 'key', code: 'KeyA', down: true });
    // Seen by the link's bell before the event loop has served the link.
    assert.ok(pacing.yield(nothing), 'the input is visible at once');
    assert.equal(pacing.yield(nothing), null, 'and counted once');
    await settled();
    await remote.dispose();
});

test('what the GPU device refuses goes into the journal, a repeat counted rather than written',
    async()=>{
        const { remote, gpuFails } = await connect();
        const REFUSED = 'Failed to allocate texture.' + String.fromCharCode(10)
            + ' - While calling CreateTexture([TextureDescriptor "target"])';
        // A failing frame cycles through a few messages; each is counted on its own.
        for (let i = 0; i < 300; i++)
        {
            gpuFails(REFUSED);
            gpuFails('another');
        }
        await until(async()=>(await remote.log.recent(8)).length >= 4);
        const records = (await remote.log.recent(8)).filter((/** @type {any} */ r)=>r.category === 'gpu');
        const flat = 'Failed to allocate texture.'
            + ' - While calling CreateTexture([TextureDescriptor "target"])';
        assert.deepEqual(records.map((/** @type {any} */ r)=>[r.levelName, r.text]), [
            ['error', flat],
            ['error', 'another'],
            ['error', `${flat} (x256)`],
            ['error', 'another (x256)'],
        ]);
    });

test('a GPU device lost says so in the journal, where a frozen picture is looked into', async()=>{
    // Nothing else notices: the counters keep counting frames that reach a
    // device that is gone. A device destroyed at the end of a run is its end,
    // not a loss, and is not reported.
    const { remote, gpuLost } = await connect();
    gpuLost('unknown', 'the GPU process exited');
    await until(async()=>(await remote.log.recent(8)).some((/** @type {any} */ r)=>
        r.category === 'gpu'));
    const records = (await remote.log.recent(8)).filter((/** @type {any} */ r)=>r.category === 'gpu');
    assert.deepEqual(records.map((/** @type {any} */ r)=>[r.levelName, r.text]), [
        ['error', 'the GPU device was lost (unknown): the GPU process exited -- nothing drawn'
            + ' from here on reaches the screen'],
    ]);
});

test('a network named at start is opened by the worker and closed with the run', async()=>{
    // A transport is a WebSocket and callbacks, neither of which crosses a
    // port, so the worker imports the client by the URL the page named and
    // opens it; the engine never imports the networking package itself.
    const module = new URL('./fake-relay.test.mjs', import.meta.url).href;
    const { remote, built } = await connect({
        network: { module, url: 'wss://play/relay', room: 'b' },
    });
    const fake = await import(module);
    assert.equal(fake.opened.length, 1);
    assert.deepEqual(fake.opened[0].options,
        { url: 'wss://play/relay', room: 'b', token: undefined, joinTimeoutMs: 5000 });
    assert.equal(built().win32.network, fake.opened[0], 'handed to createApp as win32.network');
    await remote.dispose();
    assert.equal(fake.opened[0].disposed, 1, 'closed with the run');
});

test('a relay that is down, or a client that will not load, leaves a run no network', async()=>{
    for (const module of [new URL('./fake-relay-down.test.mjs', import.meta.url).href,
        new URL('./no-such-relay-client.mjs', import.meta.url).href])
    {
        const { remote, built } = await connect({
            network: { module, url: 'wss://play/relay', room: 'b' },
        });
        assert.equal(built().win32.network, undefined, module);
        await remote.dispose();
    }
});

test('a volume with no physical pieces travels entirely over Cellar', async t=>{
    const { remote, app, worker } = await connect({ collectOnExit: true });
    t.after(()=>remote.dispose());
    const seen = t.mock.fn();
    worker.addEventListener('message', seen);
    const sparse = { path: 'sparse',
        contents: { flat: null, size: 12, pieceSize: 4, pieces: new Array(3) },
        get bytes(){ throw new Error('read the sparse volume'); } };
    app.session.export = ()=>/** @type {any} */ ([sparse]);
    await remote.run();
    assert.equal(seen.mock.callCount(), 0);
    const [file] = remote.session.export();
    assert.deepEqual(file.pieces, [null, null, null]);
    assert.deepEqual(file.bytes, new Uint8Array(12));
});

test('one refused backing never causes a clone of the entire exit volume', async t=>{
    const { remote, app, enginePort } = await connect({ collectOnExit: true });
    t.after(()=>remote.dispose());
    const bytes = Uint8Array.of(1, 2, 3);
    app.session.export = ()=>[{ path: 'file', bytes }];
    const refused = t.mock.method(enginePort, 'postMessage', ()=>{
        throw new Error('transfer refused');
    });
    await assert.rejects(remote.run(), /transfer refused/);
    assert.equal(refused.mock.callCount(), 1);
    assert.equal(bytes.byteLength, 3);
    refused.mock.restore();
    await remote.run();
    assert.equal(bytes.byteLength, 0);
    assert.deepEqual(remote.session.export()[0].bytes, Uint8Array.of(1, 2, 3));
});

test('dense ranges and shared buffers keep their boundaries when rebuilt on the page', async t=>{
    const { remote, app } = await connect({ collectOnExit: true });
    t.after(()=>remote.dispose());
    const shared = new Uint8Array(new SharedArrayBuffer(4));
    shared.set([1, 2, 3, 4]);
    const file = { path: 'dense', contents: { size: 12, pieceSize: 2, flat: null,
        pieces: [shared.subarray(0, 2), Uint8Array.of(5, 6), Uint8Array.of(7, 8),
            Uint8Array.of(9, 10), undefined, shared.subarray(2)] },
    get bytes(){ throw new Error('read the dense volume'); } };
    app.session.export = ()=>/** @type {any} */ ([file]);
    await remote.run();
    shared[0] = 21;
    const [received] = remote.session.export();
    assert.equal(received.pieces[0].buffer, received.pieces[5].buffer);
    assert.deepEqual([...received.bytes], [21, 2, 5, 6, 7, 8, 9, 10, 0, 0, 3, 4]);
});

/**
 * Graphics workers as the engine makes them, in threads that take the canvas and draw nothing
 * (`graphics-stays.worker.fixture.js`), and the program's run they join.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ leaves: boolean, refuses?: boolean, vendor?: string }} how  whether one comes out
 *     of its run, whether it has no GPU, and whose
 * @param {any} [deps]  as `connect`'s
 */
async function drawingThreads(t, how, deps){
    const run = await createMemory({ memory: { hot: 16 << 20 } });
    /** @type {{ thread: NodeWorker, canvases: any[] }[]} */
    const workers = [];
    /** @type {Record<string, any>} */
    const globals = globalThis;
    const before = { Worker: globals.Worker, OffscreenCanvas: globals.OffscreenCanvas };
    t.after(async()=>{
        Object.assign(globals, before);
        await Promise.all(workers.map(({ thread })=>thread.terminate()));
    });
    // After its threads: one alive still reads its link, and the run is gone from under it.
    t.after(()=>run.close());
    globals.Worker = class extends NodeWorker {
        constructor(){
            super(new URL('./graphics-stays.worker.fixture.js', import.meta.url),
                { workerData: how });
            workers.push({ thread: this, canvases: [] });
        }

        /** The canvas here is no transferable. @param {any} message @param {any} [moved] */
        postMessage(message, moved){
            if (message?.type === 'canvas')
            {
                workers.find(({ thread })=>thread === this)?.canvases.push(message.canvas);
                return;
            }
            super.postMessage(message, moved);
        }
    };
    globals.OffscreenCanvas = class {
        /** What crosses here is plain: it has its method from now on. @param {any} canvas */
        static [Symbol.hasInstance](canvas){
            Object.defineProperty(canvas, 'getContext', { configurable: true, value: ()=>
                ({ configure(){}, getCurrentTexture: ()=>({}) }) });
            return true;
        }
    };
    /** @type {any[]} */
    const drawings = [];
    const wire = await connect({}, { screenOf: undefined, run, ...deps, duringBuild: async built=>{
        drawings.push(await built.options.device.openWorker(run));
    } });
    /** Another program over the same worker. @param {any} canvas */
    const next = canvas=>{
        const keeper = openTestKeeper();
        opened.push(()=>keeper.close());
        return createRemoteApp({ worker: wire.worker, canvas, keeper: keeper.port,
            options: { executable: Uint8Array.of(0x4d, 0x5a), imagePath: 'C:\\App\\a.exe',
                bundle: { url: 'http://bundle/b.btl', id: 'b', store: null } } });
    };
    return { ...wire, run, workers, drawings, next };
}

for (const { how, dies, said } of [
    { how: 'keeps a part of its run open', dies: false,
        said: /did not leave its run, and is ended with it: .*an end of a lending/ },
    { how: 'died', dies: true, said: /did not leave its run, and is ended with it: / },
])
{
    test(`a graphics worker with the canvas that ${how} is ended, and the next start says why`,
        async t=>{
            const { remote, run, app, requested, workers, drawings, next } = await drawingThreads(t,
                { leaves: false });
            assert.equal(drawings[0].shows, true, 'it has the canvas');
            const exited = once(workers[0].thread, 'exit');
            if (dies)
            {
                drawings[0].link.link.tell('graphics', 'die', []);
                await exited;
            }
            const error = t.mock.method(console, 'error', ()=>{});
            await remote.dispose();
            await exited;
            assert.equal(app.disposed, 1);
            const lines = error.mock.calls.map(call=>String(call.arguments[0]));
            assert.equal(lines.filter(line=>said.test(line)).length, 1, lines.join('\n'));
            assert.equal(run.figures().workers, 0, 'the run has no worker left');

            // The engine goes on: it answers, and refuses for the reason there is.
            const devices = requested.length;
            await assert.rejects(next(null), new RegExp('the graphics worker that had this canvas'
                + ' is gone: a program needs a canvas of its own'));
            assert.equal(requested.length, devices, 'no device asked for in vain');
            assert.equal(workers.length, 1);

            const own = await next({ width: 7, height: 5 });
            assert.equal(drawings[1].shows, true, 'with one of its own it starts');
            assert.deepEqual(workers[1].canvases, [{ width: 7, height: 5 }]);
            await own.dispose();
        });
}

test('a page that goes for good is heard by the graphics worker with nothing from the engine',
    async t=>{
        const { document } = /** @type {any} */ (globalThis);
        /** @type {((event: any) => void)[]} */
        const left = [];
        /** @type {any} */ (globalThis).document = { hidden: false, addEventListener(){},
            removeEventListener(){}, defaultView: { removeEventListener(){},
                addEventListener: (/** @type {string} */ name, /** @type {any} */ fn)=>
                    void (name === 'pagehide' && left.push(fn)) } };
        try
        {
            const { workers, worker } = await drawingThreads(t, { leaves: true });
            const { thread } = workers[0];
            // Its link has been read as far as where to listen.
            await new Promise(resolve=>setTimeout(resolve, 200));
            const exited = once(thread, 'exit');
            // The engine takes nothing more, as asleep or already ended.
            worker.postMessage = ()=>{};
            left.forEach(fn=>fn({ persisted: false }));
            const [code] = await exited;
            assert.equal(code, 0, 'its device goes');
        }
        finally
        {
            /** @type {any} */ (globalThis).document = document;
        }
    });

test('where the graphics worker shows, the engine asks for no GPU of its own until a program does',
    async t=>{
        const { remote, built, requested, asked } = await drawingThreads(t, { leaves: true });
        assert.deepEqual([asked.adapters, requested.length], [0, 0]);
        assert.deepEqual(remote.adapter, { vendor: 'worker\'s', architecture: '', description: '' },
            'the card is the one that draws');
        const { device } = built();
        assert.equal(device.own(), null);
        // Asked twice before it is there, by two programs, say.
        const [one, other] = await Promise.all([device.openDevice(), device.openDevice()]);
        assert.ok(one && one === other && one === device.own());
        assert.deepEqual([asked.adapters, requested.length], [1, 1]);
        assert.ok(requested[0].requiredFeatures.includes('depth-clip-control'));
        await remote.dispose();
        assert.equal(asked.destroyed, 1, 'and it ends with the run');
    });

test('a GPU device still being made as its run ends is ended as it comes', async t=>{
    let destroyed = 0;
    /** @type {(device: any) => void} */
    let give = ()=>{};
    const { remote, built } = await drawingThreads(t, { leaves: true }, { gpu: {
        requestAdapter: async()=>({ features: new Set(), requestDevice: ()=>new Promise(resolve=>{
            give = resolve;
        }) }) } });
    const coming = built().device.openDevice();
    await new Promise(resolve=>setImmediate(resolve));
    await remote.dispose();
    give({ addEventListener(){}, destroy: ()=>void destroyed++ });
    await assert.rejects(coming, /the run is over/);
    assert.equal(destroyed, 1);
});

test('a GPU device refused once is asked for anew by the next who wants it', async t=>{
    let adapters = 0;
    const { built } = await drawingThreads(t, { leaves: true }, { gpu: {
        requestAdapter: async()=>(adapters++ === 0 ? null : { features: new Set(),
            requestDevice: async()=>({ addEventListener(){}, destroy(){} }) }) } });
    const { device } = built();
    await assert.rejects(device.openDevice());
    assert.ok(await device.openDevice());
    assert.equal(adapters, 2);
});

test('where no graphics worker opens, the engine makes its device then, and draws', async t=>{
    t.mock.method(console, 'warn', ()=>{});
    const { remote, drawings, asked, requested } = await drawingThreads(t,
        { leaves: true, refuses: true });
    const [drawing] = drawings;
    assert.equal(drawing.worker, null);
    assert.equal(typeof drawing.screen.configure, 'function');
    assert.ok(drawing.device?.queue, 'handed with the answer');
    assert.equal(remote.adapter.vendor, 'fake');
    assert.deepEqual([asked.adapters, requested.length], [1, 1]);
});

test('on SwiftShader the worker draws and the engine shows, on a device made for it', async t=>{
    const { remote, drawings, asked, requested, workers } = await drawingThreads(t,
        { leaves: true, vendor: 'google swiftshader' });
    const [drawing] = drawings;
    assert.ok(drawing.worker && drawing.link, 'it draws');
    assert.equal(drawing.shows, undefined);
    assert.deepEqual(workers[0].canvases, []);
    assert.ok(drawing.device?.queue && drawing.screen);
    assert.equal(remote.adapter.vendor, 'google swiftshader', 'the card that draws');
    assert.deepEqual([asked.adapters, requested.length], [1, 1]);
});

test('with no GPU to be had a start is refused as ever, though the worker was asked first',
    async t=>{
        t.mock.method(console, 'warn', ()=>{});
        t.mock.method(console, 'error', ()=>{});
        await assert.rejects(drawingThreads(t, { leaves: true, refuses: true },
            { gpu: { requestAdapter: async()=>null } }), (/** @type {any} */ e)=>
            e.reason === 'no GPU adapter'
                && e.message === 'WebGPU is present but no adapter answered requestAdapter');
    });

test('another canvas begins anew, and the worker that had the one before is ended', async t=>{
    const { remote, workers, drawings, next } = await drawingThreads(t, { leaves: true });
    await remote.dispose();
    const exited = once(workers[0].thread, 'exit');
    const second = await next({ width: 7, height: 5 });
    await exited;
    assert.equal(drawings[1].shows, true);
    assert.deepEqual(workers.map(({ canvases })=>canvases),
        [[{ width: 0, height: 0 }], [{ width: 7, height: 5 }]], 'each drawn on by its own');
    await second.dispose();
});

test('an isolated window keeps only the control rings, even when the game grows', { timeout: 8000 },
    async t=>{
        const run = await createMemory({ memory: { hot: 32 << 20 } });
        const { remote, app, keeper, built } = await connect({ isolatePage: true,
            audio: { drained: false } }, { run });
        t.after(async()=>{ await remote.dispose(); run.close(); });
        assert.equal(remote.log.memory(), null);
        assert.equal(remote.audio.memory(), null);
        assert.throws(()=>remote.soundOutput(), /no sound output/);
        assert.deepEqual(keeper.sent.map(m=>m.type), ['direct']);
        /** @type {any[]} */
        const cursors = [];
        remote.on('cursor', (/** @type {any} */ data)=>cursors.push(data));
        await settled();
        const bgra = new Uint8Array(run.memory.buffer, run.place(4), 4);
        bgra.set([8, 16, 24, 32]);
        app.emit('cursor', { bgra });
        await until(()=>cursors.length === 1);
        bgra.fill(0);
        assert.deepEqual(cursors[0].bgra, Uint8Array.of(8, 16, 24, 32));
        assert.ok(!(cursors[0].bgra.buffer instanceof SharedArrayBuffer));
        const file = new Uint8Array(300000).fill(42);
        app.files.read = ()=>file;
        assert.deepEqual(await remote.files.read('large'), file);
        app.write('sample before growth');
        run.memory.grow(1);
        app.write('sample after growth');
        assert.equal((await remote.log.recent(1))[0].text, 'sample after growth');
        const view = await remote.frameClock();
        assert.ok(view.buffer.byteLength < 64 << 10);
        const reader = openFrameClock(view);
        const clock = built().device.frameClock;
        clock.tick(11);
        clock.tick(23);
        /** @type {number[]} */
        const times = [];
        await until(()=>reader.read(0, times) === 2);
        assert.deepEqual(times, [11, 23]);
        assert.equal(await remote.run(), 7);
    });

test('an isolated speaker receives the directory directly on its private port',
    { timeout: 8000 }, async t=>{
        const { remote } = await connect({ isolatePage: true, audio: { drained: true } });
        t.after(()=>remote.dispose());
        const { port1, port2 } = new MessageChannel();
        t.after(()=>port1.close());
        const arriving = once(port1, 'message');
        const out = remote.soundOutput();
        assert.equal(out.ram, undefined);
        const control = out.connectPort(port2);
        const [output] = await arriving;
        const device = deviceOf(output);
        assert.ok(device.current());
        control.close();
        await until(()=>!device.current());
        control.stopped();
    });

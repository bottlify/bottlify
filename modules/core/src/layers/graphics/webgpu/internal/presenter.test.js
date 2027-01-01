/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Two kinds of test. The conversions are byte-exact: the bytes that reach the
 * queue for a surface this engine read are compared against the bytes they
 * must be, channel by channel. What the GPU is asked to do -- one upload,
 * one frame, one present per burst -- is checked through the recording
 * device, never by looking at a picture.
 */

import { test } from 'node:test';
import { bytesPerCall } from '../../../../../../../tools/fixtures/allocation.mjs';
import assert from 'node:assert/strict';
import { createBackend } from '../backend.js';
import { createFakeDevice } from './checked-device.fixture.js';
import {
    createPresenter, expandRow,
} from './presenter.js';
import { GAMMA_ENTRIES, GAMMA_WGSL, gammaTable, isIdentityRamp } from './run-screen.js';
import { createScratches } from '../../../cache/scratch.js';
import { testCache, testScratch } from '../../../cache/testing.fixture.js';
import { foldOver, runsIn } from './fold-over.fixture.js';

/**
 * Where a sending presenter writes its frames, as a process in a worker of
 * its own does (`host/process.worker.js` `sendFrames`): memory held in the
 * run's cache under `frame/<n>`, let go of when the frame is shown, the
 * oldest first (`shown`).
 *
 * @param {import('../../../cache/module.js').CacheSpace} space @param {any[]} sent
 */
function heldDisplay(space, sent){
    /** @type {{ bytes: Uint8Array, release: () => void }[]} */
    const out = [];
    /** @type {{ bytes: Uint8Array, release: () => void } | null} */
    let writing = null;
    let frames = 0;
    return {
        /** @param {number} length */
        bytes: (/** @type {number} */ length)=>{
            writing = space.hold?.(`frame/${++frames}`, length) ?? null;
            return writing?.bytes ?? null;
        },
        /** @param {any} frame */
        send: (/** @type {any} */ frame)=>{
            out.push(/** @type {any} */ (writing));
            sent.push(frame);
        },
        figures: ()=>({ held: out.length }),
        /** The oldest frame sent shown: its memory let go of. */
        shown: ()=>out.shift()?.release(),
    };
}

/** The run's cache the sending presenters write their frames into, with room for all. */
const roomy = await testCache();

/**
 * Guest memory is a flat buffer; surfaces are wherever the test puts them.
 *
 * @param {{ piece?: number,
 *     scratches?: (name: string) => import('../../../cache/scratch.js').Scratch }} [options]
 *     The pieces the memory is read by where it lies, a copy of each range if not given; where
 *     the presenter keeps what it converts.
 */
function harness(options = {}){
    const gpu = createFakeDevice();
    /** @type {any[]} */
    const presented = [];
    const backend = createBackend({
        scratches: roomy.api.scratch,
        device: gpu.device,
        queue: gpu.queue,
        presentTo: frame=>presented.push(frame),
        now: ()=>0,
    });
    const ram = new Uint8Array(0x10000);
    /** @type {(() => void)[]} */
    const scheduled = [];
    const presenter = createPresenter({
        backend: ()=>backend,
        foldRuns: options.piece ? runsIn(ram, options.piece)
            : foldOver((address, length)=>ram.slice(address, address + length)),
        schedule: flush=>scheduled.push(flush),
        scratches: options.scratches ?? roomy.api.scratch,
    });
    return {
        gpu,
        ram,
        presented,
        presenter,
        /** Runs the burst's flush, the way the microtask would. */
        settle(){
            const flushes = scheduled.splice(0);
            flushes.forEach(flush=>flush());
            return flushes.length;
        },
        /** @returns {Uint8Array} the bytes of the last texture upload */
        uploaded(){
            const writes = gpu.of('writeTexture');
            assert.ok(writes.length > 0, 'something reached the queue');
            return writes[writes.length - 1].bytes;
        },
    };
}

test('byte-exact: a 32-bit surface passes through in storage order with an opaque alpha', ()=>{
    const h = harness();
    // X8R8G8B8 in memory: B, G, R, X -- the X byte holds junk a program never wrote.
    h.ram.set([0x56, 0x34, 0x12, 0x99, 0xcc, 0xbb, 0xaa, 0x00], 0x1000);
    h.presenter.present({ buffer: 0x1000, width: 2, height: 1, pitch: 8, bitCount: 32,
        palette: null });
    h.settle();
    assert.deepEqual([...h.uploaded()], [0x56, 0x34, 0x12, 0xff, 0xcc, 0xbb, 0xaa, 0xff],
        'blue first, and the undefined byte became opaque');
});

test('byte-exact: a 16-bit surface expands 5-6-5 with the top bits replicated', ()=>{
    const h = harness();
    // 0xf800 red, 0x07e0 green, 0x001f blue, 0x8410 every channel at its midpoint.
    h.ram.set([0x00, 0xf8, 0xe0, 0x07, 0x1f, 0x00, 0x10, 0x84], 0x1000);
    h.presenter.present({ buffer: 0x1000, width: 4, height: 1, pitch: 8, bitCount: 16,
        palette: null });
    h.settle();
    assert.deepEqual([...h.uploaded()], [
        0, 0, 255, 255,
        0, 255, 0, 255,
        255, 0, 0, 255,
        132, 130, 132, 255,
    ]);
});

test('byte-exact: an 8-bit surface goes through its palette, entries read as r, g, b bytes', ()=>{
    const h = harness();
    // Two indices; PALETTEENTRY is red, green, blue, flags, so the dword for
    // (r=0x12, g=0x34, b=0x56) is 0x00563412.
    h.ram.set([1, 0], 0x1000);
    const palette = new Array(256).fill(0);
    palette[0] = 0x00aabbcc;
    palette[1] = 0x00563412;
    h.presenter.present({ buffer: 0x1000, width: 2, height: 1, pitch: 2, bitCount: 8, palette });
    h.settle();
    assert.deepEqual([...h.uploaded()], [0x56, 0x34, 0x12, 0xff, 0xaa, 0xbb, 0xcc, 0xff],
        'index one is (0x12, 0x34, 0x56) and lands as B, G, R');
});

test('byte-exact: a palette refreshed in place after the first present shows its new colours', ()=>{
    // The presenter coalesces and re-reads; the contract this pins is that
    // nothing about a surface's first presentation is remembered against it.
    // A palette-relative bitmap's table is refreshed in place -- same array,
    // new entries -- and a program may repaint nothing at all while doing it.
    const h = harness();
    h.ram.set([1, 2], 0x1000);
    // PALETTEENTRY order, as the presenter reads them: red is the low byte.
    const palette = new Array(256).fill(0);
    palette[1] = 0x000000ff; // red
    palette[2] = 0x00000000; // black
    const surface = { buffer: 0x1000, width: 2, height: 1, pitch: 2, bitCount: 8, palette };
    h.presenter.present(surface);
    h.settle();
    assert.deepEqual([...h.uploaded()], [0, 0, 255, 255, 0, 0, 0, 255],
        'the first present: red, then black');
    palette[1] = 0x0000ff00; // entry one is now green
    palette[2] = 0x000000ff; // and red moved to entry two
    h.presenter.present(surface);
    h.settle();
    assert.deepEqual([...h.uploaded()], [0, 255, 0, 255, 0, 0, 255, 255],
        'the same indices now mean the refreshed colours');
});

test('byte-exact: rows are read by the pitch, so padding never reaches the picture', ()=>{
    const h = harness();
    // Two rows of one 8-bit pixel each, with three bytes of padding between.
    h.ram.set([7, 0xee, 0xee, 0xee, 9, 0xee, 0xee, 0xee], 0x1000);
    const palette = new Array(256).fill(0);
    palette[7] = 0x00010203;
    palette[9] = 0x00040506;
    h.presenter.present({ buffer: 0x1000, width: 1, height: 2, pitch: 4, bitCount: 8, palette });
    h.settle();
    assert.deepEqual([...h.uploaded()], [1, 2, 3, 0xff, 4, 5, 6, 0xff]);
    const out = new Uint8Array(4);
    assert.throws(()=>expandRow(new Uint8Array(3), 1, 24, null, out), /cannot be presented/);
});

test('recorded: a burst of changes is one upload, one frame and one present', ()=>{
    const h = harness();
    const surface = { buffer: 0x1000, width: 4, height: 4, pitch: 16, bitCount: 32,
        palette: null };
    h.presenter.present(surface);
    h.presenter.present(surface);
    h.presenter.present(surface);
    assert.equal(h.gpu.count('writeTexture'), 0, 'nothing travels until the burst ends');
    assert.equal(h.settle(), 1, 'one flush was scheduled for the three');

    assert.equal(h.gpu.count('writeTexture'), 1);
    assert.equal(h.gpu.count('createCommandEncoder'), 1);
    assert.equal(h.gpu.count('submit'), 1);
    assert.equal(h.presented.length, 1);
    assert.equal(h.presented[0].surface.format, 'bgra8unorm');
    assert.deepEqual(h.presenter.diagnostics(), {
        presents: 3, uploads: 1, bytes: 64, shownByOwner: 0, shown: 0, gammaShown: 0, held: 0,
        dropped: 0, layered: 0, kept: 0, composed: 0, unshown: 0, veiled: 0, within: 0,
        shownBy: {},
        lastBuffer: 0x1000, pending: false, claimed: 0, attached: 0, gamma: false,
        failures: [], disposed: false,
        sent: null, unsent: 0, framesFrom: {}, uploadsFrom: { unnamed: 1 }, layers: [],
        composes: false,
        // No queue was handed over, so nothing is counted against the bound.
        latency: { limit: 3, counting: false, inFlight: 0, peak: 0, frames: 0, held: 0,
            heldMs: 0, waiting: 0, timed: 0, toQueueMs: 0, gpuMs: 0 },
    });

    h.presenter.present(surface);
    h.settle();
    assert.equal(h.gpu.count('createTexture'), 1, 'the same texture serves the same shape');
    assert.equal(h.presented.length, 2);
});

test('recorded: a primary of a new size gets a new texture', ()=>{
    const h = harness();
    h.presenter.present({ buffer: 0x1000, width: 4, height: 4, pitch: 16, bitCount: 32,
        palette: null });
    h.settle();
    h.presenter.present({ buffer: 0x1000, width: 8, height: 2, pitch: 32, bitCount: 32,
        palette: null });
    h.settle();
    const textures = h.gpu.of('createTexture').map(call=>call.descriptor.size);
    assert.deepEqual(textures.map(size=>[size.width, size.height]), [[4, 4], [8, 2]]);
    assert.equal(h.presented[1].surface.width, 8);
});

test('recorded: with no GPU the change is noted and nothing is shown', ()=>{
    /** @type {(() => void)[]} */
    const scheduled = [];
    const presenter = createPresenter({
        scratches: roomy.api.scratch,
        backend: ()=>{
            throw new Error('graphics: no GPU device was supplied to this build');
        },
        foldRuns: foldOver(()=>new Uint8Array(4)),
        schedule: flush=>scheduled.push(flush),
    });
    presenter.present({ buffer: 0, width: 1, height: 1, pitch: 4, bitCount: 32, palette: null });
    scheduled.forEach(flush=>flush());
    const report = presenter.diagnostics();
    assert.equal(report.uploads, 0);
    assert.match(report.failures[0], /no GPU/);
});

test('a queued frame takes no address and replaces the previous picture in a burst', ()=>{
    const presenter = createPresenter({ scratches: testScratch, schedule: ()=>{} });
    let draws = 0;
    const pixel = { buffer: 0x1000, width: 1, height: 1, pitch: 4, bitCount: 32, palette: null };
    presenter.claim(pixel.buffer, ()=>{ draws++; });
    presenter.present(pixel);
    presenter.present(0x1000);
    presenter.flush();
    assert.equal(draws, 0, 'a context handle can equal a guest address');
    assert.equal(presenter.diagnostics().shownByOwner, 1);
    presenter.present(pixel);
    presenter.flush();
    assert.equal(draws, 1, 'the surface still owns its address');
});

test('rows and targets on two buffers of a memory by turns make no view a row', async()=>{
    // As a run's memory that grew has them.
    const buffers = [new SharedArrayBuffer(4096), new SharedArrayBuffer(8192)];
    const rows = buffers.map(buffer=>new Uint8Array(buffer, 0, 64));
    const outs = buffers.map(buffer=>new Uint8Array(buffer, 1024, 128));
    for (const bitCount of [16, 32])
    {
        const made = await bytesPerCall(()=>{
            expandRow(rows[0], 16, bitCount, null, outs[1]);
            expandRow(rows[1], 16, bitCount, null, outs[0]);
        });
        assert.ok(made < 4, `${made} bytes two rows of ${bitCount} bits`);
    }
});

test('rows read of the memory and rows gathered in the target, by turns, leave nothing', async()=>{
    const guest = new Uint8Array(0x1000);
    const out = new Uint8Array(0x1000);
    const palette = new Array(256).fill(0x336699);
    for (const bitCount of [8, 16, 32])
    {
        const made = await bytesPerCall(()=>{
            expandRow(guest, 64, bitCount, palette, out, 0x100, 0);
            expandRow(out, 64, bitCount, palette, out, 0x200, 0x100);
        });
        assert.ok(made < 4, `${made} bytes two rows of ${bitCount} bits`);
    }
});

test('a burst keeps only the last surface and the machine it belongs to', async()=>{
    const presenter = createPresenter({ scratches: testScratch, schedule: ()=>{} });
    const child = presenter.attach({ backend: ()=>assert.fail(),
        foldRuns: foldOver(()=>assert.fail()) });
    let draws = 0;
    const pixel = { buffer: 0x1000, width: 1, height: 1, pitch: 4, bitCount: 32, palette: null };
    child.claim(pixel.buffer, ()=>{ draws++; });
    const made = await bytesPerCall(()=>{
        child.present(pixel);
        presenter.present(pixel);
        presenter.flush();
    });
    assert.ok(draws > 0);
    assert.ok(made < 4, `${made} bytes a burst`);
    child.detach();
});

test('recorded: a claimed address is shown by its owner and its bytes are never read', ()=>{
    const h = harness();
    let shown = 0;
    let read = 0;
    const presenter = createPresenter({
        scratches: roomy.api.scratch,
        backend: ()=>{
            throw new Error('the owner shows it, not the backend');
        },
        foldRuns: foldOver(()=>{
            read++;
            return new Uint8Array(4);
        }),
        schedule: flush=>flush(),
    });
    presenter.claim(0x1000, ()=>{
        shown++;
    });
    const surface = { buffer: 0x1000, width: 1, height: 1, pitch: 4, bitCount: 32,
        palette: null };
    presenter.present(surface);
    assert.equal(shown, 1);
    assert.equal(read, 0, 'guest memory holds nothing worth reading for a GPU-drawn surface');
    assert.equal(presenter.diagnostics().shownByOwner, 1);
    assert.equal(presenter.diagnostics().claimed, 1);

    presenter.release(0x1000);
    presenter.present(surface);
    assert.equal(shown, 1, 'released, the address is guest bytes again');
    assert.equal(presenter.diagnostics().failures.length, 1, 'and this build has no GPU for them');
    void h;
});

test('recorded: a presenter with no canvas hands every frame to the caller\'s own sink',
    ()=>{
        // A build with no display -- the unit tests, a headless harness reading
        // one frame back -- still has somewhere to put a frame. Without this the
        // presenter would swallow it, and a run would look like one that drew
        // nothing.
        const gpu = createFakeDevice();
        const ram = new Uint8Array(0x1000);
        /** @type {any[]} */
        const shown = [];
        const backend = createBackend({
            scratches: roomy.api.scratch,
            device: gpu.device, queue: gpu.queue,
            presentTo: (/** @type {any} */ frame)=>presenter.show(frame), now: ()=>0,
        });
        const presenter = createPresenter({
            scratches: roomy.api.scratch,
            backend: ()=>backend,
            foldRuns: foldOver((address, length)=>ram.slice(address, address + length)),
            presentTo: (/** @type {any} */ frame)=>shown.push(frame),
        });
        presenter.present({ buffer: 0, width: 1, height: 1, pitch: 4, bitCount: 32,
            palette: null });
        presenter.flush();
        assert.equal(shown.length, 1, 'the frame went where the caller asked');
        assert.equal(gpu.count('configure'), 0, 'and no canvas was configured');
    });

test('the run\'s presenter serves two machine lifetimes, configures the canvas once',
    ()=>{
        // A machine is a process: its backend and its address space die with it.
        // The presenter is not: the canvas, the format it was configured in and
        // the texture the primary is copied into belong to the run. This is the
        // shape a process replacement has -- one presenter, a new backend and a
        // new address space -- and the canvas must be configured for the first
        // lifetime only, because reconfiguring it clears the frame the parent
        // last presented.
        const gpu = createFakeDevice();
        const ram = new Uint8Array(0x10000);
        const presenter = createPresenter({
            scratches: roomy.api.scratch,
            device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
            now: ()=>0,
        });
        const presentFrom = ()=>{
            const backend = createBackend({
                scratches: roomy.api.scratch,
                device: gpu.device, queue: gpu.queue,
                presentTo: frame=>presenter.show(frame), now: ()=>0,
            });
            const view = presenter.attach({
                backend: ()=>backend,
                foldRuns: foldOver((address, length)=>ram.slice(address, address + length)),
            });
            return { backend, view };
        };

        ram.set([0x56, 0x34, 0x12, 0xff], 0x100);
        const first = presentFrom();
        first.view.present({ buffer: 0x100, width: 1, height: 1, pitch: 4, bitCount: 32,
            palette: null });
        presenter.flush();
        assert.equal(gpu.count('configure'), 1, 'the first frame configured the canvas');
        assert.equal(presenter.diagnostics().presents, 1);
        assert.equal(presenter.diagnostics().shown, 1);

        // The replacement: the old backend's resources go, the presenter stays.
        first.view.detach();
        first.backend.dispose();
        ram.set([0x11, 0x22, 0x33, 0xff], 0x200);
        const second = presentFrom();
        second.view.present({ buffer: 0x200, width: 1, height: 1, pitch: 4, bitCount: 32,
            palette: null });
        presenter.flush();

        assert.equal(gpu.count('configure'), 1, 'the canvas was not reconfigured at the swap');
        assert.equal(presenter.diagnostics().presents, 2, 'the count continued, not restarted');
        assert.equal(presenter.diagnostics().shown, 2);
        assert.equal(presenter.diagnostics().lastBuffer, 0x200);
        // And what the second lifetime uploaded is what the canvas was shown,
        // rather than the cleared target a fresh presenter would have made.
        assert.deepEqual([...gpu.of('writeTexture').at(-1).bytes], [0x11, 0x22, 0x33, 0xff]);
        assert.equal(gpu.of('copyTextureToTexture').length, 2,
            'each lifetime showed its own frame');
    });

test('a machine that goes takes its pending frame and its claims with it', ()=>{
    // A child started beside its parent attaches on top of it and goes while
    // the parent stands. The parent then presents from its own address space,
    // through its own backend, and an address the child's GPU owned is guest
    // bytes to the parent; a frame the child presented and that was not shown
    // yet is dropped, since the address space it named has gone.
    const gpu = createFakeDevice();
    const presenter = createPresenter({
        scratches: roomy.api.scratch,
        device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
        now: ()=>0,
    });
    /** @param {Uint8Array} ram */
    const machine = ram=>{
        const reached = { backend: 0 };
        const backend = createBackend({
            scratches: roomy.api.scratch,
            device: gpu.device, queue: gpu.queue,
            presentTo: frame=>presenter.show(frame), now: ()=>0,
        });
        const view = presenter.attach({
            backend: ()=>{
                reached.backend++;
                return backend;
            },
            foldRuns: foldOver((address, length)=>ram.slice(address, address + length)),
        });
        return { view, reached };
    };
    const parentRam = new Uint8Array(0x1000);
    parentRam.set([0x56, 0x34, 0x12, 0xff], 0x100);
    const childRam = new Uint8Array(0x1000);
    childRam.set([0x11, 0x22, 0x33, 0xff], 0x100);
    const pixel = { buffer: 0x100, width: 1, height: 1, pitch: 4, bitCount: 32, palette: null };

    const parent = machine(parentRam);
    const child = machine(childRam);
    assert.equal(presenter.diagnostics().attached, 2);
    let ownerShown = 0;
    child.view.claim(0x100, ()=>{
        ownerShown++;
    });
    assert.equal(parent.view.isClaimed(0x100), false, 'a claim is the claiming machine\'s');
    child.view.present(pixel);
    child.view.detach();
    presenter.flush();
    assert.equal(child.reached.backend, 0, 'the gone machine\'s backend was not reached');
    assert.equal(gpu.count('writeTexture'), 0, 'nor its address space read');
    assert.equal(presenter.diagnostics().dropped, 1);
    assert.equal(presenter.diagnostics().attached, 1);
    assert.equal(presenter.diagnostics().claimed, 0, 'its claims went with it');

    parent.view.present(pixel);
    presenter.flush();
    assert.equal(ownerShown, 0);
    assert.equal(parent.reached.backend, 1);
    assert.deepEqual([...gpu.of('writeTexture').at(-1).bytes], [0x56, 0x34, 0x12, 0xff]);
    assert.equal(presenter.diagnostics().shown, 1);
});

test('a flip\'s frame is the burst it is in: on the queue once that burst is flushed',
    async()=>{
        // A DirectDraw flip counts a frame against the bound, and the frame is
        // what the presenter makes of the burst -- guest bytes uploaded at the
        // flush, or a Direct3D 7 target's replay, which reaches the queue when
        // the promise its owner answers with settles.
        const h = harness();
        const surface = { buffer: 0x1000, width: 4, height: 4, pitch: 16, bitCount: 32,
            palette: null };
        assert.equal(h.presenter.flushed(), null, 'nothing pending, nothing to wait for');
        h.presenter.present(surface);
        const burst = h.presenter.flushed();
        assert.ok(burst instanceof Promise);
        h.presenter.present(surface);
        assert.equal(h.presenter.flushed(), burst, 'every present of a burst is its one frame');
        let settled = false;
        burst.then(()=>{
            settled = true;
        });
        await Promise.resolve();
        assert.equal(settled, false, 'nothing is on the queue before the flush');
        h.settle();
        await burst;
        assert.equal(h.gpu.count('submit'), 1, 'settled with the upload submitted');

        /** @type {() => void} */
        let replayed = ()=>{};
        const replay = new Promise(resolve=>{
            replayed = ()=>resolve(undefined);
        });
        h.presenter.claim(0x2000, ()=>replay);
        h.presenter.present({ ...surface, buffer: 0x2000 });
        const owned = h.presenter.flushed();
        let ownedSettled = false;
        owned?.then(()=>{
            ownedSettled = true;
        });
        h.settle();
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(ownedSettled, false, 'an owner\'s frame is on the queue once its replay is');
        replayed();
        await owned;

        h.presenter.present(surface);
        const dropped = h.presenter.flushed();
        h.presenter.dispose();
        await dropped;
    });

test('every machine attached to one presenter counts against one bound', async()=>{
    // One queue under every machine of a run: a child started beside its
    // parent presents onto the queue its parent's frames are on.
    const gpu = createFakeDevice({ workDone: true });
    const presenter = createPresenter({
        scratches: roomy.api.scratch,
        device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
        now: ()=>0, maxFrameLatency: 2,
    });
    const reader = ()=>new Uint8Array(4);
    const parent = presenter.attach({ backend: ()=>null, foldRuns: foldOver(reader) });
    const child = presenter.attach({ backend: ()=>null, foldRuns: foldOver(reader) });
    gpu.queue.submit([]);
    assert.equal(parent.queued(), null);
    gpu.queue.submit([]);
    assert.equal(child.queued(), null);
    gpu.queue.submit([]);
    const held = parent.queued();
    assert.ok(held instanceof Promise, 'the parent\'s third frame waits on the child\'s too');
    assert.equal(presenter.diagnostics().latency.inFlight, 3);
    gpu.finish(1);
    await held;
    assert.equal(presenter.diagnostics().latency.held, 1);
});

test('every canvas copy is recorded under the label of what was shown', ()=>{
    // A device draws the picture and something else paints the desktop over
    // it: on the canvas both are "a frame". The record of copies names each
    // one's source, so the two are told apart without a screenshot.
    const gpu = createFakeDevice();
    const ram = new Uint8Array(0x1000);
    const presenter = createPresenter({
        scratches: roomy.api.scratch,
        device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
        now: ()=>0,
    });
    const backend = createBackend({
        scratches: roomy.api.scratch,
        device: gpu.device, queue: gpu.queue,
        presentTo: frame=>presenter.show(frame), now: ()=>0,
    });
    presenter.attach({
        backend: ()=>backend,
        foldRuns: foldOver((address, length)=>ram.slice(address, address + length)),
    });

    presenter.present({ buffer: 0x100, width: 1, height: 1, pitch: 4, bitCount: 32,
        palette: null, label: 'desktop' });
    presenter.flush();
    presenter.present({ buffer: 0x100, width: 1, height: 1, pitch: 4, bitCount: 32,
        palette: null });
    presenter.flush();

    // A target the GPU drew, shown through the same path a device's present takes.
    const target = backend.createSurface({ width: 1, height: 1, format: 'bgra8unorm',
        label: 'target', usage: backend.TextureUsage.RENDER_ATTACHMENT });
    const frame = backend.beginFrame();
    frame.present(target);
    frame.end();

    assert.deepEqual(presenter.diagnostics().shownBy, { desktop: 1, 'guest bytes': 1, target: 1 });
    assert.deepEqual(presenter.presented().history.map(record=>record.label),
        ['desktop', 'guest bytes', 'target']);
});

// --- the gamma ramp, on the way to the canvas ---

/** @param {(index: number) => number} entry @returns {any} one ramp, the same on every channel */
const rampOf = entry=>{
    const channel = Uint16Array.from({ length: GAMMA_ENTRIES }, (_, index)=>entry(index));
    return { red: channel, green: channel.slice(), blue: channel.slice() };
};

/** A presenter over the recording device's canvas, and a backend presenting through it. */
function canvasHarness(){
    const gpu = createFakeDevice();
    const ram = new Uint8Array(0x1000);
    const presenter = createPresenter({
        scratches: roomy.api.scratch,
        device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
        now: ()=>0,
    });
    const backend = createBackend({
        scratches: roomy.api.scratch,
        device: gpu.device, queue: gpu.queue,
        presentTo: frame=>presenter.show(frame), now: ()=>0,
    });
    presenter.attach({
        backend: ()=>backend,
        foldRuns: foldOver((address, length)=>ram.slice(address, address + length)),
    });
    return {
        gpu, presenter, backend,
        /** Shows a one-pixel primary through the whole path. */
        show(){
            presenter.present({ buffer: 0x100, width: 1, height: 1, pitch: 4, bitCount: 32,
                palette: null });
            presenter.flush();
        },
    };
}

test('a ramp counts by the high byte of each entry, so both identities show values as they are',
    ()=>{
        assert.ok(isIdentityRamp(rampOf(index=>index * 257)), 'each index times 257');
        assert.ok(isIdentityRamp(rampOf(index=>index << 8)), 'each index shifted up by eight');
        assert.ok(!isIdentityRamp(rampOf(index=>(255 - index) * 257)));

        const table = gammaTable({ ...rampOf(index=>index * 257),
            green: Uint16Array.from({ length: GAMMA_ENTRIES }, (_, index)=>(255 - index) << 8) });
        assert.equal(table.length, GAMMA_ENTRIES * 4, 'four floats a row: a uniform array stride');
        assert.deepEqual([...table.subarray(0, 4)], [0, 1, 0, 0]);
        assert.deepEqual([...table.subarray(255 * 4, 256 * 4)], [1, 0, 1, 0]);
        assert.equal(table[128 * 4], Math.fround(128 / 255));
    });

test('recorded: with a ramp in effect a frame is drawn onto the canvas through it', ()=>{
    const h = canvasHarness();
    h.show();
    assert.equal(h.gpu.count('copyTextureToTexture'), 1, 'no ramp: the frame is copied');
    assert.equal(h.presenter.diagnostics().gamma, false);

    const inverted = rampOf(index=>(255 - index) * 257);
    h.presenter.setGammaRamp('program', inverted);
    h.gpu.reset();
    h.show();

    assert.equal(h.gpu.count('copyTextureToTexture'), 0, 'not copied');
    const [module] = h.gpu.of('createShaderModule');
    assert.equal(module.descriptor.code, GAMMA_WGSL);
    const [pipeline] = h.gpu.of('createRenderPipeline');
    assert.deepEqual(pipeline.descriptor.fragment.targets, [{ format: 'bgra8unorm' }],
        'the canvas is drawn in the frame\'s own format');
    const pass = h.gpu.of('beginRenderPass').find(call=>call.descriptor.label === 'present-gamma');
    assert.ok(pass, 'a pass onto the canvas');
    assert.equal(pass.descriptor.colorAttachments[0].view.texture,
        h.gpu.screen.getCurrentTexture());
    const draws = h.gpu.of('draw').filter(call=>call.pass === pass.pass);
    assert.deepEqual(draws.map(call=>call.args), [[3]], 'one triangle over the canvas');
    const [written] = h.gpu.of('writeBuffer').filter(call=>call.buffer.descriptor.label
        === 'present-gamma');
    assert.deepEqual([...new Float32Array(written.bytes.buffer)], [...gammaTable(inverted)],
        'the table is the ramp');
    assert.equal(h.presenter.diagnostics().gammaShown, 1);

    h.gpu.reset();
    h.show();
    assert.equal(h.gpu.of('writeBuffer').filter(call=>call.buffer.descriptor.label
        === 'present-gamma').length, 0, 'an unchanged ramp is not written again');
    assert.equal(h.gpu.count('createRenderPipeline'), 0, 'nor is the pass built again');
});

test('the latest ramp set is in effect, and taking it back shows the one before', ()=>{
    const h = canvasHarness();
    const dim = rampOf(index=>(index >> 1) * 257);
    const inverted = rampOf(index=>(255 - index) * 257);
    h.presenter.setGammaRamp('display', dim);
    h.presenter.setGammaRamp('device', inverted);
    assert.deepEqual([...(h.presenter.gammaRamp()?.red ?? [])], [...inverted.red]);
    h.presenter.setGammaRamp('device', null);
    assert.deepEqual([...(h.presenter.gammaRamp()?.red ?? [])], [...dim.red],
        'a device that goes gives the display back its ramp');
    h.show();
    const [written] = h.gpu.of('writeBuffer').filter(call=>call.buffer.descriptor.label
        === 'present-gamma');
    assert.deepEqual([...new Float32Array(written.bytes.buffer)], [...gammaTable(dim)]);

    h.presenter.setGammaRamp('display', rampOf(index=>index * 257));
    h.gpu.reset();
    h.show();
    assert.equal(h.gpu.count('copyTextureToTexture'), 1, 'the identity is copied, not drawn');
    h.presenter.setGammaRamp('display', null);
    assert.equal(h.presenter.gammaRamp(), null);
});

test('a frame the pass cannot read is copied as it is', ()=>{
    const h = canvasHarness();
    h.presenter.setGammaRamp('program', rampOf(index=>(255 - index) * 257));
    const target = h.backend.createSurface({ width: 1, height: 1, format: 'bgra8unorm',
        label: 'target', usage: h.backend.TextureUsage.RENDER_ATTACHMENT
            | h.backend.TextureUsage.COPY_SRC });
    const frame = h.backend.beginFrame();
    frame.present(target);
    frame.end();
    assert.equal(h.gpu.count('copyTextureToTexture'), 1);
    assert.equal(h.presenter.diagnostics().gammaShown, 0);
});

test('without a canvas no ramp reaches the picture, and the presenter says so', ()=>{
    const h = harness();
    assert.equal(h.presenter.appliesGamma(), false);
    assert.equal(canvasHarness().presenter.appliesGamma(), true);
});

test('byte-exact: a surface in frames apart is read by its pieces, wherever they cut a row', ()=>{
    /** @type {[number, number[] | null][]} */
    const depths = [[32, null], [16, null], [8, Array.from({ length: 256 }, (_, i)=>i * 0x010203)]];
    const [width, height] = [5, 3];
    for (const [bitCount, palette] of depths)
    {
        // A pitch wider than the pixels: the padding is no part of the picture.
        for (const pitch of [width * (bitCount >>> 3), width * (bitCount >>> 3) + 6])
        {
            for (const piece of [1, 3, 4, 7, 16, pitch, 64, 4096])
            {
                const h = harness({ piece });
                for (let at = 0; at < pitch * height; at++)
                {
                    h.ram[0x2002 + at] = (at * 37 + 11) & 0xff;
                }
                h.presenter.present({ buffer: 0x2002, width, height, pitch, bitCount, palette });
                h.settle();
                const wanted = new Uint8Array(width * height * 4);
                for (let y = 0; y < height; y++)
                {
                    expandRow(h.ram, width, bitCount, palette, wanted, 0x2002 + y * pitch,
                        y * width * 4);
                }
                assert.deepEqual([...h.uploaded()], [...wanted],
                    `${bitCount} bits, pitch ${pitch}, pieces of ${piece}`);
            }
        }
    }
});

test('a row in a memory of 4 GiB is expanded as in any other', ()=>{
    const memory = new WebAssembly.Memory({ initial: 65536, maximum: 65536, shared: true });
    const row = new Uint8Array(memory.buffer, 2 ** 32 - 64, 16);
    row.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    const out = new Uint8Array(16);
    expandRow(row, 4, 32, null, out);
    assert.deepEqual([...out], [1, 2, 3, 255, 5, 6, 7, 255, 9, 10, 11, 255, 13, 14, 15, 255]);
    expandRow(row, 2, 16, null, out);
    assert.deepEqual([...out.subarray(0, 8)], [8, 65, 0, 255, 24, 130, 0, 255]);
});

// A memory that grows is reached through several buffers, and a surface's pieces through any.
test('rows read by turns out of two buffers of one memory make no view a row', async()=>{
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true });
    const short = memory.buffer;
    memory.grow(1);
    const rows = [new Uint8Array(short, 0, 256), new Uint8Array(memory.buffer, 512, 256)];
    const outs = [new Uint8Array(short, 1024, 256), new Uint8Array(memory.buffer, 2048, 256)];
    const palette = Array.from({ length: 256 }, (_, at)=>at * 0x010101);
    for (const bitCount of [8, 16, 32])
    {
        let turn = 0;
        const made = await bytesPerCall(()=>{
            turn ^= 1;
            expandRow(rows[turn], 64, bitCount, bitCount === 8 ? palette : null, outs[turn ^ 1]);
        });
        assert.ok(made < 8, `${bitCount} bits: ${made} bytes a row`);
    }
});

test('a row expanded a word at a time is the row expanded a byte at a time, at every depth', ()=>{
    // A row that starts off its pixel's alignment is expanded a byte at a
    // time; the same bytes where they align, a word at a time.
    let seed = 3;
    const random = ()=>{
        seed = (seed * 1103515245 + 12345) >>> 0;
        return (seed >>> 16) & 0xff;
    };
    const palette = Array.from({ length: 256 }, ()=>(random() << 16) | (random() << 8) | random());
    for (const bitCount of [8, 16, 32])
    {
        const width = 37;
        const bytes = Uint8Array.from({ length: width * 4 + 8 }, random);
        const aligned = new Uint8Array(width * 4);
        const unaligned = new Uint8Array(width * 4 + 1);
        expandRow(bytes, width, bitCount, palette, aligned, 4, 0);
        const shifted = new Uint8Array(bytes.length + 1);
        shifted.set(bytes, 1);
        expandRow(shifted, width, bitCount, palette, unaligned, 5, 1);
        assert.deepEqual([...aligned], [...unaligned.subarray(1)], `${bitCount} bits`);
        expandRow(bytes, width, bitCount, null, aligned, 4, 0);
        expandRow(shifted, width, bitCount, null, unaligned, 5, 1);
        assert.deepEqual([...aligned], [...unaligned.subarray(1)], `${bitCount} bits, no palette`);
    }
    palette[7] = 0x123456;
    const row = Uint8Array.of(7, 7, 7, 7);
    const out = new Uint8Array(16);
    expandRow(row, 4, 8, palette, out);
    assert.deepEqual([...out.subarray(0, 4)], [0x12, 0x34, 0x56, 0xff],
        'a palette changed in place is read as it is now');
});

/**
 * A process with no GPU of its own -- one in a worker of its own -- sends the
 * bytes a present would upload, for the thread that has the GPU to show. Two
 * paths to one picture: seeded surfaces of every depth, pitch and palette go
 * down both, and what each hands on must be the same bytes at the same size.
 */
test('gate: the bytes a presenter sends are the bytes it would upload, for every surface', ()=>{
    let seed = 0x5eed;
    const next = ()=>{
        seed = (seed * 1103515245 + 12345) >>> 0;
        return seed >>> 8;
    };
    for (let round = 0; round < 200; round++)
    {
        const piece = [undefined, 16, 100, 4096][round % 4];
        const h = harness({ piece });
        for (let at = 0; at < h.ram.length; at++)
        {
            h.ram[at] = next() & 0xff;
        }
        /** @type {any[]} */
        const sent = [];
        /** @type {(() => void)[]} */
        const scheduled = [];
        const display = heldDisplay(roomy.space('frames'), sent);
        const sending = createPresenter({
            scratches: roomy.api.scratch,
            foldRuns: runsIn(h.ram, piece),
            schedule: flush=>scheduled.push(flush),
            display,
        });
        const bitCount = [8, 16, 32][next() % 3];
        const width = 1 + next() % 40;
        const height = 1 + next() % 20;
        const pitch = width * (bitCount >>> 3) + next() % 9;
        const palette = bitCount === 8 ? Array.from({ length: 256 }, ()=>next()) : null;
        const surface = { buffer: 0x400 + next() % 0x400, width, height, pitch, bitCount,
            palette };
        h.presenter.present(surface);
        h.settle();
        sending.present(surface);
        scheduled.splice(0).forEach(flush=>flush());
        const detail = JSON.stringify({ round, bitCount, width, height, pitch, piece });
        assert.equal(sent.length, 1, detail);
        const [frame] = sent;
        assert.deepEqual([frame.width, frame.height, frame.bytesPerRow, frame.format],
            [width, height, width * 4, 'bgra8unorm'], detail);
        assert.deepEqual(frame.pixels, h.uploaded(), detail);
        display.shown();
        assert.equal(sending.diagnostics().uploads, 1, 'counted as the upload it stands for');
    }
});

test('a sending presenter writes each frame into memory of its own in the run\'s cache, held'
    + ' until it is shown; one with no room there is not sent, and counted', async()=>{
    /** @type {any[]} */
    const sent = [];
    /** @type {(() => void)[]} */
    const scheduled = [];
    const ram = new Uint8Array(64);
    const cache = await testCache();
    const display = heldDisplay(cache.space('frames'), sent);
    const presenter = createPresenter({
        scratches: roomy.api.scratch,
        foldRuns: foldOver((address, length)=>ram.slice(address, address + length)),
        schedule: flush=>scheduled.push(flush),
        display,
    });
    const surface = { buffer: 0, width: 2, height: 2, pitch: 8, bitCount: 32, palette: null };
    presenter.present(surface);
    scheduled.splice(0).forEach(flush=>flush());
    ram[0] = 0x7f;
    presenter.present(surface);
    scheduled.splice(0).forEach(flush=>flush());
    assert.equal(sent.length, 2);
    assert.ok(sent.every(frame=>frame.pixels.buffer instanceof SharedArrayBuffer),
        'the cache\'s memory, read in place by the receiver');
    assert.deepEqual([sent[0].pixels[0], sent[1].pixels[0]], [0, 0x7f],
        'a frame not yet shown is never written again');
    display.shown();
    display.shown();
    cache.idle(0);
    assert.equal(cache.keeper.under('frames/').bodies, 0, 'shown, the memory is the cache\'s');
    const refused = createPresenter({
        scratches: roomy.api.scratch,
        foldRuns: foldOver((address, length)=>ram.slice(address, address + length)),
        schedule: flush=>scheduled.push(flush),
        display: { bytes: ()=>null, send: ()=>assert.fail('nothing sent') },
    });
    refused.present(surface);
    scheduled.splice(0).forEach(flush=>flush());
    assert.equal(refused.diagnostics().unsent, 1);
});

test('gate: frames written into a roomy run\'s cache and into a cramped one of dirty blocks'
    + ' are the bytes the presenter would upload, and their memory goes back as they are shown',
async()=>{
    let seed = 0xb0ff;
    const next = ()=>{
        seed = (seed * 1103515245 + 12345) >>> 0;
        return seed >>> 8;
    };
    // One segment of 64 KiB: a frame's hold takes a block the one shown
    // before it let go of, with that frame's bytes still in it.
    const cramped = await testCache({ budget: 1 << 16, segmentBytes: 1 << 16 });
    for (const piece of [undefined, 100])
    {
        const reference = harness({ piece });
        /** @type {(() => void)[]} */
        const scheduled = [];
        const arms = [roomy, cramped].map(cache=>{
            /** @type {any[]} */
            const sent = [];
            const display = heldDisplay(cache.space(`frames-${piece}`), sent);
            const presenter = createPresenter({
                scratches: roomy.api.scratch,
                foldRuns: runsIn(reference.ram, piece),
                schedule: flush=>scheduled.push(flush),
                display,
            });
            return { cache, sent, display, presenter };
        });
        /** @type {any} */
        let surface = null;
        for (let frame = 0; frame < 120; frame++)
        {
            for (let at = 0; at < reference.ram.length; at++)
            {
                reference.ram[at] = next() & 0xff;
            }
            // A mode change now and then: frames of another size.
            if (surface === null || next() % 30 === 0)
            {
                const bitCount = [8, 16, 32][next() % 3];
                const width = 1 + next() % 60;
                const height = 1 + next() % 40;
                surface = { buffer: 0x400 + next() % 0x400, width, height,
                    pitch: width * (bitCount >>> 3) + next() % 9, bitCount, palette: null };
            }
            surface.palette = surface.bitCount === 8
                ? Array.from({ length: 256 }, ()=>next()) : null;
            reference.presenter.present(surface);
            reference.settle();
            const expected = reference.uploaded();
            for (const arm of arms)
            {
                arm.presenter.present(surface);
            }
            scheduled.splice(0).forEach(flush=>flush());
            for (const arm of arms)
            {
                assert.equal(arm.sent.length, frame + 1, 'room for every frame');
                assert.deepEqual(arm.sent.at(-1)?.pixels, expected,
                    JSON.stringify({ frame, piece, ...surface, palette: undefined }));
                // Shown a frame late, as an answer comes back, and the room
                // taken back by the keeper's sweep.
                if (arm.display.figures().held > 1)
                {
                    arm.display.shown();
                }
                arm.cache.idle(0);
            }
        }
        for (const arm of arms)
        {
            assert.equal(arm.presenter.diagnostics().unsent, 0, 'every frame found room');
            assert.equal(arm.sent.length, 120);
            arm.display.shown();
            arm.cache.idle(0);
            assert.equal(arm.cache.keeper.under(`frames-${piece}/`).bodies, 0,
                'every frame shown, none of their memory held');
        }
    }
});

test('with a GPU and no canvas the screen is still composed of every process\'s picture, and'
    + ' that is what the frames\' sink is handed', ()=>{
    // A page with no canvas of its own (a harness reading frames back) was
    // handed each process's picture in turn: a full-screen window of one
    // process flickered with the desktop of another.
    const gpu = createFakeDevice();
    /** @type {any[]} */
    const handed = [];
    const whole = { left: 0, top: 0, right: 8, bottom: 4 };
    const windows = [
        { processId: 2, rect: whole, visible: true },
        { processId: 1, rect: { left: -32000, top: -32000, right: -31990, bottom: -31996 },
            visible: true },
    ];
    const presenter = createPresenter({ scratches: roomy.api.scratch,
        device: gpu.device, queue: gpu.queue,
        presentTo: frame=>handed.push(frame), windows: ()=>windows, foreground: ()=>1 });
    /** @param {string} label */
    const surfaceOf = label=>({ texture: gpu.device.createTexture({ label,
        size: { width: 8, height: 4 }, format: 'rgba8unorm', usage: 0x1f }),
    width: 8, height: 4, format: 'rgba8unorm' });
    presenter.show({ surface: surfaceOf('desktop of 1'), frameIndex: 1, source: 1 });
    presenter.show({ surface: surfaceOf('frame of 2'), frameIndex: 2, source: 2 });
    presenter.show({ surface: surfaceOf('desktop of 1'), frameIndex: 3, source: 1 });
    assert.deepEqual(handed.map(frame=>frame.surface.label), ['composed', 'composed', 'composed']);
    const report = presenter.diagnostics();
    assert.equal(report.layered, 3);
    const layers = gpu.of('createCommandEncoder')
        .filter((/** @type {any} */ made)=>made.descriptor.label === 'layer');
    assert.equal(layers.length, 3);
    assert.equal(layers[2].descriptor, layers[0].descriptor);
    assert.equal(report.composed, 3);
    // The last composition: process 1's picture under, process 2's window over all of it.
    const copies = gpu.of('copyTextureToTexture').slice(-2);
    assert.deepEqual(copies.map((/** @type {any} */ copy)=>[copy.source.texture.descriptor?.label
        ?? copy.source.texture.label, copy.size.width, copy.size.height]),
    [['layer of process 1', 8, 4], ['layer of process 2', 8, 4]]);
});

test('a frame counted with no picture, a process\'s, is handed on as it is, nothing kept', ()=>{
    // The graphics worker's `count` mode presents no picture: kept as a
    // process's layer, its absent surface stopped the run at its first frame.
    const gpu = createFakeDevice();
    /** @type {any[]} */
    const handed = [];
    const presenter = createPresenter({ scratches: roomy.api.scratch,
        device: gpu.device, queue: gpu.queue,
        presentTo: frame=>handed.push(frame), windows: ()=>[], foreground: ()=>1 });
    presenter.show({ surface: null, frameIndex: 1, source: 3 });
    assert.equal(handed.length, 1);
    assert.equal(handed[0].surface, null);
    assert.equal(presenter.diagnostics().layered ?? 0, 0);
});

test('a process\'s windows over its GPU frame that has the screen are laid over every frame'
    + ' of it, and lifted', ()=>{
    // A program that ended in a message box over its full-screen GL picture:
    // the frame lives on the GPU, the box only in the desktop the process
    // composed, and the frame was shown alone - the box never seen.
    const gpu = createFakeDevice();
    /** @type {any[]} */
    const handed = [];
    const box = { left: 2, top: 1, right: 5, bottom: 3 };
    const windows = [
        { processId: 1, rect: box, visible: true },
        { processId: 1, rect: { left: 0, top: 0, right: 8, bottom: 4 }, visible: true },
    ];
    const ram = new Uint8Array(8 * 4 * 4).fill(0x22);
    const presenter = createPresenter({ scratches: roomy.api.scratch,
        device: gpu.device, queue: gpu.queue,
        presentTo: frame=>handed.push(frame), windows: ()=>windows, foreground: ()=>1 });
    const view = presenter.attach({ backend: ()=>null, source: 1,
        foldRuns: foldOver((address, length)=>ram.slice(address, address + length)) });
    /** @param {number} value */
    const frameOf = value=>{
        const texture = gpu.device.createTexture({ label: 'frame', size: { width: 8, height: 4 },
            format: 'bgra8unorm', usage: 0x1f });
        texture.bytes.fill(value);
        return { texture, width: 8, height: 4, format: 'bgra8unorm' };
    };
    /** Each pixel's first byte, row by row, of the picture last handed on. */
    const shown = ()=>{
        const bytes = handed.at(-1).surface.texture.bytes;
        return Array.from({ length: 4 }, (_row, y)=>Array.from({ length: 8 },
            (_pixel, x)=>bytes[(y * 8 + x) * 4].toString(16)).join(' '));
    };
    const desktop = { buffer: 0, width: 8, height: 4, pitch: 32, bitCount: 32, palette: null };

    presenter.show({ surface: frameOf(0x11), frameIndex: 1, source: 1 });
    assert.deepEqual(shown(), Array(4).fill('11 11 11 11 11 11 11 11'));
    view.overlay(desktop, [box]);
    const veiled = ['11 11 11 11 11 11 11 11', '11 11 22 22 22 11 11 11',
        '11 11 22 22 22 11 11 11', '11 11 11 11 11 11 11 11'];
    assert.deepEqual(shown(), veiled, 'shown at once, with no frame to carry it');
    presenter.show({ surface: frameOf(0x33), frameIndex: 2, source: 1 });
    assert.deepEqual(shown(), veiled.map(row=>row.replaceAll('11', '33')),
        'laid over the next frame too');
    view.overlay(null, []);
    assert.deepEqual(shown(), Array(4).fill('33 33 33 33 33 33 33 33'),
        'lifted, the frame kept is the frame as drawn');
    assert.ok(presenter.diagnostics().veiled >= 2);
    const laid = gpu.of('createTexture').filter(call=>/^(desktop|windows)/.test(
        call.descriptor.label));
    assert.equal(laid.length, 2);
    assert.ok(laid.every(call=>call.texture.destroyed), 'and what was laid over it given back');
});

test('of a desktop laid over a picture only the windows\' pixels are read and uploaded', ()=>{
    let state = 7;
    /** @param {number} n */
    const next = n=>{
        state = (Math.imul(state, 1664525) + 1013904223) | 0;
        return (state >>> 16) % n;
    };
    const ram = Uint8Array.from({ length: 8192 }, ()=>next(256));
    const palette = Array.from({ length: 256 }, (_, i)=>i * 0x10305 & 0xffffff);
    const [width, height] = [24, 16];
    for (let turn = 0; turn < 200; turn++)
    {
        const gpu = createFakeDevice();
        /** @type {any[]} */
        const handed = [];
        const presenter = createPresenter({ scratches: roomy.api.scratch, device: gpu.device,
            queue: gpu.queue, presentTo: frame=>handed.push(frame),
            windows: ()=>[{ processId: 1, visible: true,
                rect: { left: 0, top: 0, right: width, bottom: height } }] });
        const read = { bytes: 0 };
        const view = presenter.attach({ backend: ()=>null, source: 1,
            foldRuns: foldOver((address, length)=>{
                read.bytes += length;
                return ram.slice(address, address + length);
            }) });
        const texture = gpu.device.createTexture({ label: 'frame', size: { width, height },
            format: 'bgra8unorm', usage: 0x1f });
        texture.bytes.fill(0x55);
        presenter.show({ surface: { texture, width, height, format: 'bgra8unorm' },
            frameIndex: 1, source: 1 });
        const bitCount = [8, 16, 32][next(3)];
        const desktop = { buffer: next(64) * 4, width, height, bitCount,
            pitch: width * bitCount / 8 + next(3) * 4, palette: bitCount === 8 ? palette : null };
        const wanted = texture.bytes.slice();
        const whole = new Uint8Array(width * height * 4);
        for (let y = 0; y < height; y++)
        {
            expandRow(ram, width, bitCount, desktop.palette, whole,
                desktop.buffer + y * desktop.pitch, y * width * 4);
        }
        let pixels = 0;
        const rects = Array.from({ length: 1 + next(3) }, ()=>{
            const left = next(width);
            const top = next(height);
            const rect = { left, top, right: left + 1 + next(width - left),
                bottom: top + 1 + next(height - top) };
            pixels += (rect.right - rect.left) * (rect.bottom - rect.top);
            for (let y = rect.top; y < rect.bottom; y++)
            {
                const at = (y * width + rect.left) * 4;
                wanted.set(whole.subarray(at, at + (rect.right - rect.left) * 4), at);
            }
            return rect;
        });
        view.overlay(desktop, rects);
        const said = `turn ${turn}: ${bitCount} bits, ${JSON.stringify(rects)}`;
        assert.deepEqual(handed.at(-1).surface.texture.bytes, wanted, said);
        assert.equal(gpu.of('writeTexture').reduce((sum, call)=>sum + call.bytes.length, 0),
            pixels * 4, said);
        assert.equal(read.bytes, rects.reduce((sum, { left, top, right, bottom })=>
            sum + (bottom - top - 1) * desktop.pitch + (right - left) * bitCount / 8, 0), said);
        presenter.dispose();
    }
});

test('a guest surface is uploaded into its own process\'s texture, which goes with it', ()=>{
    const gpu = createFakeDevice();
    const presenter = createPresenter({ scratches: roomy.api.scratch, device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{} });
    /** A process's machine, showing a picture `side` texels square. */
    const machine = ()=>{
        const backend = createBackend({ scratches: testScratch, device: gpu.device,
            queue: gpu.queue, presentTo: frame=>presenter.show(frame), now: ()=>0 });
        const view = presenter.attach({ backend: ()=>backend,
            foldRuns: foldOver((_address, length)=>new Uint8Array(length)) });
        return { backend, view, show: (/** @type {number} */ side)=>{
            view.present({ buffer: 0x1000, width: side, height: side, pitch: side * 4,
                bitCount: 32, palette: null });
            presenter.flush();
        } };
    };
    const live = ()=>gpu.of('createTexture').filter(call=>!call.texture.destroyed)
        .map(call=>call.descriptor.size.width);
    const parent = machine();
    const child = machine();
    parent.show(4);
    child.show(8);
    parent.show(4);
    assert.deepEqual(live(), [4, 8], 'one each, not made again as they take turns');
    parent.show(16);
    assert.deepEqual(live(), [8, 16], 'another size gives the old one back');
    parent.view.detach();
    parent.backend.dispose();
    assert.deepEqual(live(), [8]);
    child.show(8);
    assert.deepEqual(live(), [8], 'and the process left draws on');
    const uploads = gpu.of('writeTexture');
    assert.ok(!uploads.at(-1).destination.texture.destroyed);
});

test('gate: a surface converted in a room of the run\'s cache, in a dirty one and in bytes of '
    + 'its own reaches the queue as the same bytes, frame after frame', async()=>{
    // A small cache, whose blocks a larger picture's room outgrows and is held anew in.
    const cache = await testCache({ budget: 1 << 16, segmentBytes: 1 << 15 });
    const held = createScratches(cache.space('scratch').hold);
    const dirty = createScratches((_key, length)=>({
        bytes: new Uint8Array(length + 4096).fill(0xcd).subarray(4096), release: ()=>{} }));
    let seed = 0xfeed;
    const next = ()=>{
        seed = (seed * 1103515245 + 12345) >>> 0;
        return seed >>> 8;
    };
    for (const piece of [undefined, 100])
    {
        const arms = [held, dirty].map(scratches=>harness({ piece,
            scratches: scratches.scratch }));
        /** @type {any[]} */
        const sent = [];
        /** @type {(() => void)[]} */
        const scheduled = [];
        const ram = new Uint8Array(0x10000);
        const display = heldDisplay(roomy.space('converted'), sent);
        const sending = createPresenter({
            scratches: roomy.api.scratch,
            foldRuns: foldOver((address, length)=>ram.slice(address, address + length)),
            schedule: flush=>scheduled.push(flush),
            display,
        });
        // One presenter, frame after frame, of surfaces that grow and shrink:
        // its room is reused, and a smaller picture after a larger one reads
        // nothing the larger one left.
        for (let frame = 0; frame < 120; frame++)
        {
            for (let at = 0; at < ram.length; at++)
            {
                ram[at] = next() & 0xff;
            }
            const bitCount = [8, 16, 32][next() % 3];
            const width = 1 + next() % 60;
            const height = 1 + next() % 40;
            const pitch = width * (bitCount >>> 3) + next() % 9;
            const palette = bitCount === 8 ? Array.from({ length: 256 }, ()=>next()) : null;
            const surface = { buffer: 0x400 + next() % 0x400, width, height, pitch, bitCount,
                palette };
            sending.present(surface);
            scheduled.splice(0).forEach(flush=>flush());
            assert.equal(sent.length, frame + 1);
            const expected = sent.at(-1).pixels;
            for (const arm of arms)
            {
                arm.ram.set(ram);
                arm.presenter.present(surface);
                arm.settle();
                assert.deepEqual(arm.uploaded(), expected,
                    JSON.stringify({ frame, bitCount, width, height, pitch, piece }));
            }
            display.shown();
        }
    }
    const figures = held.figures();
    assert.ok(figures.grows > 0 && figures.refused === 0, 'rooms held in the run\'s cache');
    assert.ok(figures.grows < 20, `grown a few times, not a frame (${figures.grows})`);
});

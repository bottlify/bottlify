/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the screen on the graphics thread: seeded programs of three processes - surfaces,
 * frames played there and drawn here, windows, windows over a picture, ramps, ends - with the
 * run's screen on this thread and with it across the link. The canvas is the same pixel for pixel
 * after every step.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { placeWindows, windowsReader, windowsWriter } from '../../../system/placed-windows.js';
import { testScratch } from '../../cache/testing.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { createPresenter } from '../webgpu/internal/presenter.js';
import { sharedNow } from './channel.js';
import { processDisplay, sendFrames } from './pictures.js';
import { screenHere } from './screen-here.js';
import { displayThere, giveCanvas, surfacesThere } from './screen-there.js';
import { openShown } from './shown.js';
import { foldOver } from '../webgpu/internal/fold-over.fixture.js';

/** @param {number} state @returns {(n: number) => number} the next whole number below n */
const random = state=>n=>{
    state = (Math.imul(state, 1664525) + 1013904223) | 0;
    return (state >>> 16) % n;
};

/**
 * A canvas whose bitmaps hold their pixels, and a queue that copies them in.
 *
 * @param {ReturnType<typeof createFakeDevice>} gpu
 */
const bitmapCanvas = gpu=>{
    /** @type {any} */ (gpu.queue).copyExternalImageToTexture = (/** @type {any} */ { source },
        /** @type {any} */ { texture })=>texture.bytes.set(source.bytes);
    return (/** @type {number} */ width, /** @type {number} */ height)=>{
        const texture = gpu.device.createTexture({ label: 'bitmap', size: { width, height },
            format: 'bgra8unorm', usage: 0x17 });
        const canvas = { width, height, getContext: ()=>({ canvas, configure(){},
            getCurrentTexture: ()=>texture }),
        transferToImageBitmap: ()=>({ width, height, bytes: texture.bytes.slice(), close(){} }) };
        return canvas;
    };
};

/** @param {any} memory */
const holdIn = memory=>(/** @type {string} */ _name, /** @type {number} */ length)=>{
    const at = memory.place(length);
    return { bytes: new Uint8Array(memory.memory.buffer, at, length),
        release: ()=>memory.give(at) };
};

/**
 * One program's presenter, its screen on this thread or across a link whose tells are played in
 * order, as the worker's are.
 *
 * @param {boolean} there
 * @param {boolean} [timed]  its display refreshes 60 times a second, by a clock that `pass` moves
 */
async function arm(there, timed = false){
    const gpu = createFakeDevice();
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    const placed = placeWindows(run);
    const writeWindows = windowsWriter(placed);
    /** @type {any[]} */
    const losses = [];
    /** @type {any} */
    let played = null;
    let presenter;
    /** What was told or posted to the worker, by name. @type {string[]} */
    const crossed = [];
    /** @type {any} */
    let way = null;
    /** What the worker posted of its screen. @type {any[]} */
    const seen = [];
    /** That clock, and what waits for a time of it. */
    let now = 1000;
    /** @type {{ at: number, then: () => void }[]} */
    const later = [];
    let busy = false;
    /** The frames the run's clock was told of. */
    let ticks = 0;
    /** Where the first process is told which of its pictures was taken. */
    let display = 0;
    if (there)
    {
        /** @type {((event: any) => void)[]} */
        const listeners = [];
        const scope = { addEventListener: (/** @type {string} */ _type, /** @type {any} */ take)=>
            listeners.push(take), removeEventListener(){},
        postMessage: (/** @type {any} */ data)=>seen.push(data) };
        /** @type {Record<string, any>} */
        const handlers = {};
        played = screenHere({ scope, opened: async()=>({ run,
            device: Object.assign(gpu.device, { queue: gpu.queue }) }),
        tell: (method, args)=>handlers.screen[method](...args), clockAt: ()=>({ tick(){
            ticks++;
        } }),
        tryCanvas: bitmapCanvas(gpu),
        timer: timed ? { now: ()=>now, after: (then, ms)=>void later.push({ at: now + ms, then }) }
            : undefined });
        const link = /** @type {any} */ ({
            closed: false,
            call: async(/** @type {string} */ _to, /** @type {string} */ method,
                /** @type {any[]} */ args)=>played.answers[method](...structuredClone(args)),
            tell(/** @type {string} */ _to, /** @type {string} */ method,
                /** @type {any[]} */ args)
            {
                crossed.push(method);
                played.answers[method](...structuredClone(args));
            },
        });
        way = { link, handlers };
        const worker = { postMessage: (/** @type {any} */ data)=>{
            crossed.push(data.type);
            listeners.forEach(take=>take({ data }));
        } };
        const { surfaces } = played.answers;
        played.answers.surfaces = async(/** @type {number} */ source)=>{
            display = await surfaces(source);
            return display;
        };
        assert.ok(await giveCanvas(worker, way, gpu.canvas,
            timed ? { at: 0, length: 64 } : null,
            { shown(){}, failed: message=>losses.push(message) }));
        presenter = createPresenter({
            display: await displayThere(run, worker, way, 1, placed, ()=>0,
                holdIn(run), detail=>losses.push(detail), ()=>gpu.device, bitmapCanvas(gpu)) });
    }
    else
    {
        const reader = windowsReader(placed);
        presenter = createPresenter({ scratches: testScratch,
            device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
            windows: ()=>reader.windows(), foreground: ()=>reader.foreground(),
            onPresentFailed: ({ message })=>losses.push(message) });
    }
    return { gpu, losses, run, crossed, seen, link: way, answers: played?.answers,
        lost: played?.lost, overwriting: played?.overwriting,
        played,
        ticks: ()=>ticks,
        /** Whether the thread is too busy for what waits. @param {boolean} so */
        late: so=>{
            busy = so;
        },
        /** How many things wait for their time. */
        waits: ()=>later.length,
        /** Time passes, and what waited for it is done. @param {number} ms */
        pass(ms){
            const until = now + ms;
            const first = ()=>(busy ? undefined : later.sort((a, b)=>a.at - b.at)[0]);
            while ((first()?.at ?? Infinity) <= until)
            {
                const next = /** @type {typeof later[0]} */ (later.shift());
                now = Math.max(now, next.at);
                next.then();
            }
            now = until;
        },
        /** The last picture handed over that was taken. */
        taken: ()=>openShown(/** @type {any} */ (run.memory.buffer), display).serial(),
        presenter, writeWindows,
        /** The presenter of a process in a worker of its own. @param {number} source */
        async apart(source){
            const shown = there ? await surfacesThere(run, way, source)
                : processDisplay(run, gpu.device, frame=>presenter.show(frame), source,
                    presenter.uploadLayer, presenter);
            /** @type {any} */
            const handlers = shown.handlers;
            const link = /** @type {any} */ ({ closed: false, tell(/** @type {string} */ _to,
                /** @type {string} */ method, /** @type {any[]} */ args)
            {
                handlers[method](...structuredClone(args));
            } });
            return createPresenter({ display: sendFrames(link, run.memory, shown.at, holdIn(run),
                detail=>losses.push(detail)) });
        },
        /**
         * A frame a device played, where devices are played.
         *
         * @param {any} frame @param {number} [at]  when the program presented it
         * @param {any} [on]  its device
         */
        frame: (frame, at = sharedNow(), on = undefined)=>(there ? played.put(frame, at, on)
            : presenter.show(frame)),
        figures: ()=>(there ? played.figures() : presenter.diagnostics()),
        close: ()=>run.close?.(),
    };
}

/**
 * @param {number} seed @param {boolean} there
 * @param {boolean} apart  the second process in a worker of its own
 */
async function play(seed, there, apart){
    const next = random(seed);
    const { gpu, losses, presenter, writeWindows, frame, figures, apart: presenterOf }
        = await arm(there);
    const ram = Uint8Array.from({ length: 16384 }, (_, i)=>i * 7 + (i >> 8));
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        now: ()=>0, presentTo: shown=>presenter.show({ ...shown, source: 1 }) });
    const view = presenter.attach({ backend: ()=>backend, source: 1,
        foldRuns: foldOver((address, length)=>ram.slice(address, address + length)) });
    /** @type {any[]} */
    const windows = [];
    /** @type {number | null} */
    let foreground = null;
    const surface = ()=>{
        const bitCount = [8, 16, 32][next(3)];
        const palette = Array.from({ length: 256 }, (_, i)=>i * 0x10203 & 0xffffff);
        return { buffer: next(32) * 64, width: 16, height: 8, bitCount,
            pitch: 16 * bitCount / 8 + next(2) * 4, palette: bitCount === 8 ? palette : null };
    };
    /** @param {number} k */
    const ramp = k=>({ red: Uint16Array.from({ length: 256 }, (_, i)=>(k ? 255 - i : i) * 257),
        green: Uint16Array.from({ length: 256 }, (_, i)=>(k ? i >> 1 : i) * 257),
        blue: Uint16Array.from({ length: 256 }, (_, i)=>i * (256 + k)) });
    // A process that ended does not draw again: the next one has a number of its own.
    const processes = [1, 2, 3];
    let numbered = 3;
    /** @param {number} source */
    const pictureOf = source=>{
        const [width, height] = [[16, 8], [16, 8], [12, 10]][next(3)];
        const texture = gpu.device.createTexture({ label: 'back buffer',
            size: { width, height }, format: 'bgra8unorm', usage: 0x17 });
        texture.bytes.fill(next(256));
        return { surface: { texture, width, height, format: 'bgra8unorm', label: 'frame' },
            frameIndex: 1, source };
    };
    const rectsIn = ()=>Array.from({ length: next(3) }, ()=>{
        const left = next(12);
        const top = next(6);
        return { left, top, right: left + 1 + next(16 - left), bottom: top + 1 + next(8 - top) };
    });
    /** The second process's, by its number: another's once it ended. @type {Map<number, any>} */
    const seconds = new Map();
    const secondView = async()=>{
        const [, source] = processes;
        if (!seconds.has(source))
        {
            const own = apart ? await presenterOf(source) : presenter;
            seconds.set(source, { own, view: own.attach({ backend: ()=>null, source,
                foldRuns: foldOver((/** @type {number} */ address, /** @type {number} */ length)=>
                    ram.slice(address, address + length)) }) });
        }
        return seconds.get(source).view;
    };
    const steps = {
        surface: ()=>view.present(surface()),
        frame: ()=>frame(pictureOf(processes[next(3)])),
        // Vulkan's, whose device is this thread's.
        drawnHere: ()=>presenter.show(pictureOf(1)),
        overlay(){
            const rects = rectsIn();
            view.overlay(rects.length ? surface() : null, rects);
        },
        async overlaySecond(){
            const rects = rectsIn();
            const desktop = rects.length ? surface() : null;
            (await secondView()).overlay(desktop, rects);
        },
        gamma: ()=>presenter.setGammaRamp(1, next(3) ? ramp(next(2)) : null),
        windows(){
            if (next(3) === 0)
            {
                windows.splice(next(windows.length || 1), 1);
            }
            else
            {
                const left = next(8) - 2;
                const top = next(5) - 1;
                windows.unshift({ processId: processes[next(3)], visible: next(4) > 0,
                    rect: { left, top, right: left + 4 + next(12), bottom: top + 3 + next(8) } });
            }
            foreground = [null, ...processes][next(4)];
            writeWindows(windows, foreground);
        },
        forget(){
            const slot = 1 + next(2);
            presenter.forget(processes[slot]);
            processes[slot] = ++numbered;
        },
    };
    const often = /** @type {(keyof typeof steps)[]} */ (['surface', 'surface', 'frame', 'frame',
        'frame', 'drawnHere', 'overlay', 'overlay', 'overlaySecond',
        'overlaySecond', 'gamma', 'windows', 'windows', 'forget']);
    /** @type {{ step: string, size: string, ramped: string, picture: string }[]} */
    const seen = [];
    let passes = 0;
    for (let k = 0; k < 60; k++)
    {
        const step = often[next(often.length)];
        await steps[step]();
        await new Promise(resolve=>setImmediate(resolve));
        // The fake device draws no pass: of a frame shown through a ramp, the ramp it was given.
        const drawn = gpu.of('draw').length;
        const ramped = drawn > passes ? gpu.of('writeBuffer').at(-1).bytes : [];
        passes = drawn;
        const { bytes } = gpu.screen.getCurrentTexture();
        seen.push({ step, size: `${gpu.canvas.width}x${gpu.canvas.height}`,
            ramped: Buffer.from(ramped).toString('base64'),
            picture: Buffer.from(bytes ?? []).toString('base64') });
    }
    const { composed, veiled, gammaShown } = figures();
    assert.deepEqual(losses, []);
    assert.deepEqual(presenter.diagnostics().sent, there ? { held: 0, refused: 0 } : null,
        'every picture handed over was taken, and its memory given back');
    for (const { own } of apart ? seconds.values() : [])
    {
        assert.deepEqual(own.diagnostics().sent, { held: 0, refused: 0 });
    }
    return { seen, met: { composed, veiled, gammaShown } };
}

test('the canvas is the same with the screen on this thread and on the graphics thread', async()=>{
    const met = { composed: 0, veiled: 0, gammaShown: 0 };
    for (let seed = 1; seed <= 40; seed++)
    {
        const here = await play(seed, false, false);
        const apart = await play(seed, false, true);
        const there = await play(seed, true, true);
        assert.deepEqual(apart.seen, here.seen, `seed ${seed}, its second process apart`);
        assert.deepEqual(there.seen, here.seen, `seed ${seed}`);
        for (const each of /** @type {(keyof typeof met)[]} */ (Object.keys(met)))
        {
            met[each] += there.met[each];
        }
    }
    assert.ok(Object.values(met).every(count=>count > 40), JSON.stringify(met));
});

/**
 * One frame's picture, of one value all over.
 *
 * @param {ReturnType<typeof createFakeDevice>} gpu @param {number} value @param {number} source
 */
const filled = (gpu, value, source)=>{
    const texture = gpu.device.createTexture({ label: 'back buffer',
        size: { width: 4, height: 2 }, format: 'bgra8unorm', usage: 0x17 });
    texture.bytes.fill(value);
    return { surface: { texture, width: 4, height: 2, format: 'bgra8unorm' }, frameIndex: value,
        source };
};

/** The one value the canvas has all over. @param {ReturnType<typeof createFakeDevice>} gpu */
const shownIn = gpu=>[...new Set(gpu.screen.getCurrentTexture().bytes)].join();

/**
 * A surface of a process as the engine's thread hands it over, of one value but for its alpha.
 *
 * @param {Awaited<ReturnType<typeof arm>>} at @param {number} value @param {number} source
 * @param {number} serial @param {number} presentedAt
 */
const handOver = ({ run, answers }, value, source, serial, presentedAt)=>{
    const place = run.place(32);
    new Uint8Array(run.memory.buffer, place, 32).fill(value);
    answers.surface(1, source, place, 32, 4, 2, 16, 'bgra8unorm', serial, presentedAt);
};

test('a process\'s frames and surfaces come by two ways, and the later presented stays', async()=>{
    // Vulkan's pictures and a surface's are uploaded into the same texture.
    for (const [first, second] of [['surface', 'frame'], ['frame', 'surface'],
        ['surface', 'surface']])
    {
        for (const apart of [false, true])
        {
            const there = await arm(true);
            /** @param {string} way @param {number} value @param {number} at */
            const give = (way, value, at)=>(way === 'frame'
                ? there.frame(filled(there.gpu, value, 1), at)
                : handOver(there, value, 1, value, at));
            // Presented second, it comes first.
            give(second, 9, 20);
            if (apart)
            {
                await Promise.resolve();
            }
            give(first, 5, 10);
            await Promise.resolve();
            assert.equal(shownIn(there.gpu), '9', `${first} before ${second}`);
            assert.equal(there.figures().unseen, 1, 'the one before it was never seen');
            give(first, 7, 30);
            await Promise.resolve();
            assert.equal(shownIn(there.gpu), '7', 'and the next is shown');
        }
    }
});

test('a process that ends with a frame waiting, or played late, does not come back', async()=>{
    const there = await arm(true);
    there.writeWindows([1, 2].map(processId=>({ processId, visible: true,
        rect: { left: 0, top: 0, right: 4, bottom: 2 } })), 1);
    there.frame(filled(there.gpu, 1, 1), 1);
    await Promise.resolve();
    there.frame(filled(there.gpu, 2, 2), 2);
    handOver(there, 3, 2, 1, 3);
    there.answers.forgetPicture(2);
    await Promise.resolve();
    there.frame(filled(there.gpu, 4, 2), 4);
    await Promise.resolve();
    assert.deepEqual(there.figures().layers, [1]);
    assert.equal(shownIn(there.gpu), '1');
    assert.deepEqual(there.gpu.errors, []);
});

test('the last picture of a process is shown though its way to hand them over ends', async()=>{
    const there = await arm(true);
    handOver(there, 6, 1, 1, 1);
    there.answers.surfacesGone(1);
    await Promise.resolve();
    assert.equal(shownIn(there.gpu), '6');
    assert.deepEqual(there.gpu.errors, []);
});

test('a canvas is not given to a worker whose browser would show nothing on it', async()=>{
    /** @type {string[]} */
    const asked = [];
    const here = screenHere({ scope: {}, opened: ()=>assert.fail(), tell: ()=>assert.fail(),
        tryCanvas: ()=>({ getContext: ()=>null }) });
    const call = async(/** @type {string} */ _to, /** @type {'takesCanvas'} */ method)=>{
        asked.push(method);
        return here.answers[method]();
    };
    const given = await giveCanvas({ postMessage: ()=>assert.fail('the canvas was sent') },
        { handlers: {}, link: /** @type {any} */ ({ call }) }, {}, null,
        { shown(){}, failed(){} });
    assert.equal(given, false);
    assert.deepEqual(asked, ['takesCanvas']);
});

test('no more than two bitmaps are under way, and the newest is never the one left out', async()=>{
    const gpu = createFakeDevice();
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    const at = run.place(64);
    /** @type {number[]} */
    const sent = [];
    const handlers = { screen: /** @type {any} */ ({}) };
    const closed = { count: 0 };
    const make = bitmapCanvas(gpu);
    const { screen } = await displayThere(run, { postMessage: (/** @type {any} */ picture)=>
        sent.push(picture.frameIndex) }, { handlers, link: /** @type {any} */ ({ closed: false,
        call: async()=>at, tell(){} }) }, 1, null, ()=>0, null, assert.fail,
    ()=>Object.assign(gpu.device, { queue: gpu.queue }),
    (width, height)=>{
        const canvas = make(width, height);
        const { transferToImageBitmap } = canvas;
        return Object.assign(canvas, { transferToImageBitmap: ()=>({ ...transferToImageBitmap(),
            close: ()=>closed.count++ }) });
    });
    [1, 2, 3, 4, 5].forEach(value=>screen.show(filled(gpu, value, 1)));
    assert.deepEqual(sent, [1, 2]);
    assert.deepEqual([closed.count, screen.figures().unseen], [2, 2], '3 and 4, given back');
    handlers.screen.taken();
    assert.deepEqual(sent, [1, 2, 5], 'the last goes though no other frame follows it');
    handlers.screen.taken();
    handlers.screen.taken();
    screen.show(filled(gpu, 6, 1));
    assert.deepEqual(sent, [1, 2, 5, 6]);
    // Two processes, each with its last one waiting; a third that ends takes its own with it.
    screen.show(filled(gpu, 7, 1));
    [[8, 1], [9, 2], [10, 3], [11, 2]].forEach(([value, source])=>
        screen.show(filled(gpu, value, source)));
    screen.forget(3);
    [0, 0, 0].forEach(()=>handlers.screen.taken());
    assert.deepEqual(sent, [1, 2, 5, 6, 7, 8, 11]);
    assert.equal(closed.count, 4, '9, which a newer one replaced, and 10');
});

test('the next device is watched as well, and three lost within a minute are the end', async()=>{
    const there = await arm(true);
    /** @type {((info: any) => void)[]} */
    const lose = [];
    const another = async()=>{
        const { device, queue } = createFakeDevice();
        return Object.assign(device, { queue, lost: new Promise(resolve=>{
            lose.push(resolve);
        }) });
    };
    await there.lost(another);
    for (const asked of [2, 3])
    {
        lose.at(-1)?.({ reason: 'unknown' });
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(lose.length, asked);
        assert.deepEqual(there.losses, []);
        assert.notEqual(there.figures(), null, 'there is a screen');
    }
    lose.at(-1)?.({ reason: 'unknown' });
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(lose.length, 3, 'no fourth is asked for');
    assert.match(there.losses.join(), /4 lost within 60 s.*no picture is shown from here on/);
    handOver(there, 5, 1, 1, 2);
    assert.equal(there.taken(), 1, 'one under way then is still given back');
    // From here on none crosses: this process's, a child's, Vulkan's, a box over a picture.
    const { crossed } = there;
    const before = crossed.length;
    const view = there.presenter.attach({ backend: ()=>null, source: 1,
        foldRuns: foldOver((_address, length)=>new Uint8Array(length)) });
    const surface = { buffer: 0, width: 4, height: 2, pitch: 16, bitCount: 32, palette: null };
    view.present(surface);
    await new Promise(resolve=>setImmediate(resolve));
    view.overlay(surface, [{ left: 0, top: 0, right: 2, bottom: 2 }]);
    there.presenter.show(filled(there.gpu, 6, 1));
    const child = await surfacesThere(there.run, there.link, 2);
    crossed.length = before;
    child.handlers.frame(0, 32, 4, 2, 16, 'bgra8unorm', 7);
    assert.equal(child.handlers.drain(), 7, 'its memory is the child\'s again');
    assert.deepEqual(crossed.slice(before), []);
    assert.equal(/** @type {any} */ (there.presenter.diagnostics()).lost, 5,
        'and the one under way');
    there.frame(filled(there.gpu, 7, 1), 9);
    assert.equal(there.figures().lost, 2, 'and what is played there is counted there');
    assert.equal(/** @type {any} */ (there.presenter.diagnostics()).lost, 6);
    assert.equal(there.losses.length, 2, 'said once');
});

test('a lost device costs the picture, not the screen: the next is on another device', async()=>{
    const there = await arm(true);
    there.answers.ramp([0, 1, 2].map(k=>Array.from({ length: 256 }, (_, i)=>i * (255 - k))));
    there.frame(filled(there.gpu, 1, 1), 1);
    await Promise.resolve();
    const next = createFakeDevice();
    const device = Object.assign(next.device, { queue: next.queue });
    /** @type {(device: any) => void} */
    let grant = ()=>{};
    const made = there.lost(()=>new Promise(resolve=>{
        grant = resolve;
    }));
    // Painted while there is none, and drawn on the lost one.
    handOver(there, 5, 1, 1, 2);
    there.frame(filled(there.gpu, 9, 1), 3, there.gpu.device);
    assert.equal(there.taken(), 0, 'its bytes are not given back before they are read');
    grant(device);
    await made;
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(there.taken(), 1);
    assert.deepEqual(next.of('writeTexture').map(call=>call.bytes[0]), [5]);
    assert.equal(next.of('draw').length, 1, 'through the ramp still set');
    assert.match(there.losses.join('; '), /^the GPU device was lost: [^;]*$/, 'of what it drew');
    there.frame(filled(there.gpu, 9, 1), 4, there.gpu.device);
    await Promise.resolve();
    assert.equal(next.of('draw').length, 1);
    await there.lost(async()=>{
        throw new Error('none');
    });
    assert.match(there.losses.join(), /no other GPU device for the canvas: .*none/);
});

test('a program that goes on presenting on a lost device: each frame counted, said once', async()=>{
    const there = await arm(true);
    const old = there.gpu.device;
    /** @param {number} value @param {number} at */
    const present = (value, at)=>there.frame(filled(there.gpu, value, 1), at, old);
    const lost = ()=>[there.figures()?.lost,
        /** @type {any} */ (there.presenter.diagnostics()).lost];
    present(1, 1);
    await Promise.resolve();
    assert.deepEqual(lost(), [0, 0]);
    const next = createFakeDevice();
    /** @type {(device: any) => void} */
    let grant = ()=>{};
    const made = there.lost(()=>new Promise(resolve=>{
        grant = resolve;
    }));
    assert.deepEqual(there.losses, [], 'no frame is lost yet');
    present(2, 2);
    present(3, 3);
    assert.deepEqual(lost(), [2, 2], 'while the screen is being made');
    grant(Object.assign(next.device, { queue: next.queue }));
    await made;
    assert.deepEqual([...there.gpu.screen.getCurrentTexture().bytes.subarray(0, 4)],
        [0, 0, 0, 0xff], 'black, where an empty canvas shows the page behind it');
    present(4, 4);
    there.frame(filled(there.gpu, 5, 1), 0, old);
    assert.deepEqual(lost(), [3, 3], 'and once it is, but one presented before those');
    assert.equal(there.figures().unseen, 1);
    assert.equal(there.losses.length, 1, there.losses.join());
    assert.match(there.losses[0], /GPU device was lost.*not shown from here on/);
    handOver(there, 6, 1, 1, 5);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(next.of('writeTexture').map(call=>call.bytes[0]), [6]);
    assert.equal(there.gpu.screen.getCurrentTexture().bytes[0], 6, 'what a window paints is seen');
    assert.deepEqual(lost(), [3, 3]);
});

test('the surfaces of a second process on the engine\'s thread are its own', async()=>{
    const there = await arm(true);
    const ram = new Uint8Array(64).fill(8);
    const second = there.presenter.attach({ backend: ()=>null, source: 2,
        foldRuns: foldOver((address, length)=>ram.slice(address, address + length)) });
    second.present({ buffer: 0, width: 4, height: 2, pitch: 16, bitCount: 32, palette: null });
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(there.figures().framesFrom, { 2: 1 });
    there.presenter.forget(2);
    assert.deepEqual(there.figures().layers, []);
});

test('a tool that asks is told each frame presented and reads what is seen, windows and all',
    async()=>{
        const there = await arm(true);
        const settled = ()=>new Promise(resolve=>{
            setTimeout(resolve, 5);
        });
        /** @type {number[][]} */
        const presented = [];
        there.link.handlers.screen.presented = (/** @type {number[]} */ ...told)=>
            presented.push(told);
        there.frame(filled(there.gpu, 1, 1));
        await settled();
        assert.deepEqual([presented, there.seen], [[], []], 'nothing where nobody asked');
        await there.answers.screenWatch();
        there.answers.screenRead(1, 0);
        await settled();
        there.frame(filled(there.gpu, 2, 1));
        const view = there.presenter.attach({ backend: ()=>null, source: 1,
            foldRuns: foldOver((_address, length)=>new Uint8Array(length).fill(9)) });
        await settled();
        view.overlay({ buffer: 0, width: 16, height: 8, pitch: 64, bitCount: 32, palette: null },
            [{ left: 0, top: 0, right: 2, bottom: 1 }]);
        there.answers.screenRead(2, 0);
        there.answers.screenRead(3, 2);
        for (const value of [3, 4, 5])
        {
            there.frame(filled(there.gpu, value, 1));
            await settled();
        }
        assert.deepEqual(presented.map(([count])=>count), [1, 2, 3, 4]);
        assert.deepEqual(there.seen.map(({ id, reason, presents, pixels })=>
            [id, reason, presents, pixels[0], pixels[8]]),
        [[1, undefined, 0, 1, 1], [2, undefined, 1, 9, 2], [3, undefined, 2, 9, 3],
            [3, undefined, 3, 9, 4]]);
    });

test('what is drawn into a presented picture after its present, in the same task, is not seen',
    async()=>{
        const { gpu, frame } = await arm(true);
        const picture = filled(gpu, 7, 1);
        const { texture } = picture.surface;
        frame(picture, 1);
        // The next frame's first part, sent before the task ends.
        const part = filled(gpu, 9, 1);
        const encoder = gpu.device.createCommandEncoder({ label: 'the next frame begun' });
        encoder.copyTextureToTexture({ texture: part.surface.texture },
            { texture }, { width: 4, height: 2 });
        gpu.queue.submit([encoder.finish()]);
        await Promise.resolve();
        assert.equal(shownIn(gpu), '7');
    });

test('of several frames of one process in a task the newest is shown, once', async()=>{
    const { gpu, frame, figures } = await arm(true);
    [1, 2, 3].forEach(value=>frame(filled(gpu, value, 1), value));
    assert.equal(gpu.of('getCurrentTexture').length, 0, 'none before the task ends');
    await Promise.resolve();
    assert.equal(gpu.of('getCurrentTexture').length, 1);
    assert.ok(gpu.screen.getCurrentTexture().bytes.every((/** @type {number} */ b)=>b === 3));
    const { shown, unseen } = figures();
    assert.deepEqual({ shown, unseen }, { shown: 1, unseen: 2 });
});

/**
 * A frame of a played device as its backend ends it: the screen adds to its commands, and is told
 * of it once they are submitted.
 *
 * @param {Awaited<ReturnType<typeof arm>>} on @param {any} picture @param {number} at
 */
const ended = ({ gpu, played }, picture, at)=>{
    const encoder = gpu.device.createCommandEncoder({ label: 'frame' });
    played.wrote(picture.surface.texture);
    played.finishing(encoder, picture.surface, picture.source, at, gpu.device);
    played.submitting(picture.source);
    gpu.queue.submit([encoder.finish()]);
    played.put({ ...picture, lent: true }, at, gpu.device);
};

/** A program's frames at so many a second, `count` of them, each in a task of its own.
 * @param {Awaited<ReturnType<typeof arm>>} on @param {number} hz @param {number} count
 * @param {number} from  the first one's number
 * @param {(value: number) => void} [each]  once it is taken */
const presents = async(on, hz, count, from, each)=>{
    for (let value = from; value < from + count; value++)
    {
        ended(on, filled(on.gpu, value % 250, 1), value);
        await Promise.resolve();
        each?.(value);
        on.pass(1000 / hz);
    }
};
const REFRESH = 1000 / 60;

test('a program no faster than its display has each frame shown as it is drawn, in its own submit',
    async()=>{
        for (const hz of [25, 50, 60, 64])
        {
            const on = await arm(true, true);
            const { gpu, figures, answers } = on;
            answers.refreshes(REFRESH);
            let submits = gpu.count('submit');
            await presents(on, hz, 200, 1, value=>{
                assert.equal(shownIn(gpu), String(value % 250), `${hz} a second, frame ${value}`);
                // The first finds the canvas not made ready yet.
                assert.equal(gpu.count('submit') - submits, value === 1 ? 2 : 1);
                submits = gpu.count('submit');
            });
            assert.deepEqual([figures().shown, figures().within, figures().unseen, on.waits()],
                [200, 199, 0, 0]);
            assert.deepEqual(gpu.errors, []);
        }
    });

test('of a faster program each refresh has a new picture, and little more than one', async()=>{
    for (const hz of [90, 100, 144, 181, 600])
    {
        const on = await arm(true, true);
        const { gpu, figures, ticks } = on;
        on.answers.refreshes(REFRESH);
        await presents(on, hz, 40, 1);
        const before = figures().shown;
        let last = 0;
        /** When the canvas got each picture. @type {number[]} */
        const at = [];
        let time = 0;
        await presents({ ...on, pass: ms=>{
            // A tenth of a millisecond at a time, to see when.
            for (let k = 0; k < ms * 10; k++)
            {
                on.pass(0.1);
                time += 0.1;
                if (figures().shown !== last)
                {
                    last = figures().shown;
                    at.push(time);
                }
            }
        } }, hz, hz, 41);
        const shown = figures().shown - before;
        assert.ok(shown >= 60 && shown <= 68, `${shown} of ${hz} in a second`);
        const gaps = at.slice(1).map((t, k)=>t - at[k]);
        assert.ok(Math.max(...gaps) <= REFRESH + 0.2, `${Math.max(...gaps)} ms at ${hz}`);
        on.pass(REFRESH);
        assert.equal(ticks(), 40 + hz, 'the meter counts what the program presented');
        assert.deepEqual(gpu.errors, []);
    }
});

test('the last frame before a pause is shown, and the first after it at once', async()=>{
    for (let count = 30; count < 36; count++)
    {
        const on = await arm(true, true);
        on.answers.refreshes(REFRESH);
        await presents(on, 181, count, 1);
        on.pass(REFRESH);
        assert.equal(shownIn(on.gpu), String(count));
        assert.equal(on.waits(), 0, 'nothing is waited for after it');
        on.pass(2000);
        await presents(on, 181, 1, 77, ()=>assert.equal(shownIn(on.gpu), '77'));
    }
});

test('a frame that waits for a timer that is late is not waited for by those after it', async()=>{
    const on = await arm(true, true);
    const { gpu, pass, answers, late } = on;
    answers.refreshes(REFRESH);
    // Some come together, as after a stall: the last of them waits.
    await presents(on, 200, 30, 1);
    late(true);
    let stood = 0;
    for (let value = 31; value < 60; value++)
    {
        // A little slower than the display, and the thread too busy for its timers.
        ended(on, filled(gpu, value, 1), value);
        await Promise.resolve();
        stood = shownIn(gpu) === String(value) ? 0 : stood + 1;
        assert.ok(stood <= 1, `${stood} frames came and the canvas stood, at ${value}`);
        pass(17);
    }
    late(false);
    pass(0);
    assert.equal(shownIn(gpu), '59');
});

test('before the page has measured its display every frame is shown', async()=>{
    const on = await arm(true, true);
    await presents(on, 500, 50, 1, value=>assert.equal(shownIn(on.gpu), String(value)));
    assert.equal(on.figures().unseen, 0);
});

test('a picture drawn over before its time is shown as it was presented', async()=>{
    // Copied as it is taken, or lent by a drawer that says before it writes.
    for (const lent of [false, true])
    {
        const on = await arm(true, true);
        const { gpu, frame, overwriting, pass } = on;
        on.answers.refreshes(REFRESH);
        await presents(on, 500, 40, 1);
        pass(2 * REFRESH);
        // Right after one that was shown.
        frame({ ...filled(gpu, 6, 1), lent }, 50);
        await Promise.resolve();
        pass(1);
        const picture = { ...filled(gpu, 7, 1), lent };
        const { texture } = picture.surface;
        frame(picture, 51);
        await Promise.resolve();
        assert.equal(shownIn(gpu), '6', 'it waits');
        const part = filled(gpu, 9, 1);
        const encoder = gpu.device.createCommandEncoder({ label: 'the next frame begun' });
        encoder.copyTextureToTexture({ texture: part.surface.texture }, { texture },
            { width: 4, height: 2 });
        lent && overwriting(texture);
        gpu.queue.submit([encoder.finish()]);
        pass(REFRESH);
        assert.equal(shownIn(gpu), '7', lent ? 'lent' : 'copied');
    }
});

test('a frame put on the canvas and not shown after all leaves the next one its copy', async()=>{
    const on = await arm(true, true);
    const { gpu, pass, frame, played } = on;
    ended(on, filled(gpu, 1, 1), 1);
    await Promise.resolve();
    pass(100);
    // Its commands went, and the frame itself is lost on its way.
    const picture = filled(gpu, 2, 1);
    const { texture } = picture.surface;
    const encoder = gpu.device.createCommandEncoder({ label: 'frame' });
    played.finishing(encoder, picture.surface, 1, 2, gpu.device);
    gpu.queue.submit([encoder.finish()]);
    // The next is drawn into the same texture.
    played.wrote(texture);
    texture.bytes.fill(3);
    frame({ ...picture, lent: true }, 3);
    await Promise.resolve();
    pass(100);
    assert.equal(shownIn(gpu), '3');
});

test('a window of another process, a veil or another size keeps a frame\'s own commands off the'
    + ' canvas', async()=>{
    for (const how of ['another process', 'a veil', 'another size'])
    {
        const on = await arm(true, true);
        const { gpu, pass, figures, writeWindows, answers, run } = on;
        ended(on, filled(gpu, 1, 1), 1);
        await Promise.resolve();
        pass(100);
        if (how === 'another process')
        {
            writeWindows([1, 2].map(processId=>({ processId, visible: true,
                rect: { left: 0, top: 0, right: 4, bottom: processId } })), 2);
        }
        else if (how === 'a veil')
        {
            answers.veil(1, 1, run.place(16), 16, 4, 2, [0, 0, 2, 2], 1);
        }
        else
        {
            gpu.canvas.width = 8;
        }
        ended(on, filled(gpu, 2, 1), 2);
        await Promise.resolve();
        assert.equal(figures().within, 0, how);
    }
});

test('a report says what the canvas was given, and the longest it stood with a frame to show',
    async()=>{
        const on = await arm(true, true);
        on.answers.refreshes(REFRESH);
        await presents(on, 181, 400, 1);
        const said = /** @type {any} */ (on.presenter.diagnostics()).canvas;
        const { shown, within, unseen } = on.figures();
        // As it was up to a second ago.
        assert.ok(said.shown > 60 && said.shown <= shown && said.within <= within);
        assert.ok(said.unseen > 120 && said.unseen <= unseen);
        assert.ok(said.stoodMs > 5 && said.stoodMs <= REFRESH, `${said.stoodMs} ms`);
        assert.deepEqual([said.stoodLong, said.refreshMs], [0, REFRESH]);
        // A thread that comes late to its timer, and no frame after: it is seen.
        on.late(true);
        ended(on, filled(on.gpu, 1, 1), 1000);
        await Promise.resolve();
        on.pass(1500);
        on.late(false);
        on.pass(0);
        await presents(on, 50, 60, 1001);
        const after = /** @type {any} */ (on.presenter.diagnostics()).canvas;
        assert.deepEqual([after.stoodLong, after.stoodMs >= 1500], [1, true]);
    });

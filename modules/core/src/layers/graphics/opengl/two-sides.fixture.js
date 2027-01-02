/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * OPENGL32 as a program meets it, over a memory of its own: with the context that draws itself,
 * or with the one whose calls cross the rings to a twin (`remote`). For the gates that hold the
 * two alike, and for what either keeps.
 */

import { setImmediate as turn } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { createOpengl } from './exports.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { createReceiver, createSender } from '../remote/channel.js';
import { CALLS_BYTES, REPLIES_BYTES, createRingMemory } from '../remote/ring.js';
import { playedOpengl, recordedOpengl } from '../remote/opengl.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { sharedGuest } from '../remote/lending.fixture.js';
import { createGpuRenderer } from './gpu.js';
import { markRun } from './mark-run.fixture.js';
import { glRun } from './run.fixture.js';
import { rustPlayer } from '../opengl-core/live/bridge.mjs';
import { createDevice } from '../opengl-core/live/device.mjs';
import { namesHeld } from '../opengl-core/live/named-text.fixture.js';
import { MODELS, coreOf, modelRoot, roomOf } from '../opengl-core/live/model.fixture.js';

export const HDC = 0x900d;
/** Where the program's client arrays lie. */
export const VERTICES = 0x8000;
/** Where the threads' TEBs lie, for eight at a time. */
const TEBS = 0x18000;
const QUIET_TURNS = 3;
/** A side at work longer than this has something that never ends. */
const SETTLED_MS = 60_000;
/** The TEB of a thread by its number. @param {number} thread */
export const tebOf = thread=>TEBS + (thread & 7) * 0x1000;

/**
 * The cache's `hold`, with what is held now kept in `held` by name.
 *
 * @param {Map<any, string>} held
 * @returns {any}
 */
const heldIn = held=>{
    /** @param {string} name @param {number} length @param {boolean} [whole] */
    const holds = (name, length, whole)=>{
        const hold = /** @type {any} */ (/** @type {any} */ (roomy.api.hold)(name, length,
            whole));
        const release = hold.release.bind(hold);
        hold.release = ()=>{
            held.delete(hold);
            release();
        };
        held.set(hold, name);
        return hold;
    };
    return holds;
};

/**
 * One side: OPENGL32 over a memory of its own, `remote` with its calls played across rings.
 *
 * @param {boolean} remote
 * @param {{ tebs?: boolean, told?: boolean, room?: { most: number },
 *     onDevice?: (gpu: any) => void,
 *     bitmap?: { hdc: number, bitmap: number, surface: any } }} [how]  whether threads
 *     have TEBs, and contexts so command rings; whether the device keeps what it is told
 *     (`gpu.calls`); the player's room, where that is Rust (`roomOf`); what is done to the device
 *     before anything is asked of it; the bitmap a memory DC has selected (`wgl-bitmap.js`
 *     BitmapSurface)
 */
export async function side(remote, how = {}){
    const { tebs = false, told: logged = false, room, onDevice, bitmap } = how;
    // The rings of contexts need more than the rest.
    const ramBytes = tebs ? 0x400000 : 0x80000;
    const shared = await sharedGuest({ ramBytes });
    const gpu = createFakeDevice({ quiet: !logged, occlusionSamples: ()=>7 });
    Object.assign(gpu.device, { queue: gpu.queue,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    const named = namesHeld(gpu.device);
    onDevice?.(gpu);
    const backend = createBackend({ scratches: testScratch, device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 });
    /** @type {string[]} */
    const said = [];
    const calling = { thread: 0 };
    /** Of every window. */
    const shape = { width: 16, height: 16 };
    /** Each device context is a window of its number, but those destroyed. */
    const destroyed = new Set();
    /** @type {((thread: { id: number, teb: number }) => void)[]} */
    const enders = [];
    /** What the program's own side holds, and the side that draws. @type {Map<any, string>} */
    const held = new Map();
    const heldThere = new Map();
    /** The engine's contexts in Rust, which hold stores in the run. @type {WeakRef<any>[]} */
    const models = [];
    /** @type {(() => void)[]} */
    const ends = [];
    /** Sends what is recorded, and whether any of it is still to be played. */
    let sends = ()=>{};
    let unplayed = ()=>false;
    let next = 0x20000;
    /** @type {Map<number, number[]>} */
    const freed = new Map();
    /** @type {Map<number, number>} */
    const sizes = new Map();
    const opengl = createOpengl({
        run: glRun,
        guest: shared.guest,
        holds: heldIn(remote ? heldThere : held),
        scratch: {
            allocate: bytes=>{
                const size = bytes + 63 & ~63;
                const at = freed.get(size)?.pop() ?? (next += size) - size;
                sizes.set(at, size);
                assert.ok(next < ramBytes, 'the memory holds the maps');
                return at;
            },
            free: at=>{
                const size = /** @type {number} */ (sizes.get(at));
                freed.set(size, [...freed.get(size) ?? [], at]);
            },
        },
        screen: ()=>({ width: 16, height: 16 }),
        present: ()=>{},
        backend: ()=>backend,
        createRenderer: createGpuRenderer,
        createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        divergence: (api, detail)=>said.push(detail),
        currentThread: ()=>calling.thread + 1,
        ...tebs ? { currentTeb: ()=>tebOf(calling.thread + 1) } : {},
        onThreadEnd: listener=>enders.push(listener),
        bitmapSurface: hdc=>(bitmap && hdc === bitmap.hdc ? bitmap : null),
        describeDrawable: hdc=>(hdc >>> 0 === 0 || destroyed.has(hdc >>> 0) ? null
            : bitmap && hdc === bitmap.hdc ? { key: `dc:${hdc}`, memory: true,
                width: bitmap.surface.width, height: bitmap.surface.height }
                : { key: `window:${hdc >>> 0}`, window: hdc >>> 0, ...shape, memory: false }),
        windowLives: window=>!destroyed.has(window),
        remote: !remote ? undefined : (factory, services)=>{
            const rings = { calls: createRingMemory({ capacity: CALLS_BYTES, align: 8 }),
                replies: createRingMemory({ capacity: REPLIES_BYTES, align: 8 }) };
            /** @type {ReturnType<typeof createReceiver> | null} */
            let receiver = null;
            const reading = { ...services, occlusionCounted: ()=>receiver?.counted(),
                borrower: /** @type {any} */ (shared).borrower, writeBack: shared.raw.setBytes };
            // In Rust as a program has it, or in JavaScript, which the tests alone do.
            const played = MODELS === 'both' ? rustPlayer({ ...reading, translator: 'build',
                run: roomOf(room), gpuDevice: gpu.device }, coreOf(), createDevice)
                : playedOpengl(factory, reading);
            receiver = createReceiver({ played: /** @type {any} */ (played), rings });
            const sender = createSender({ rings, lending: shared.lent });
            sends = sender.flush;
            unplayed = ()=>receiver?.unread() === true;
            ends.push(()=>{
                sender.close();
                receiver?.close();
            });
            const own = (/** @type {any} */ given)=>{
                const root = modelRoot(given);
                const create = root.CreateContext;
                root.CreateContext = (/** @type {any} */ options)=>{
                    const made = create(options);
                    models.push(new WeakRef(made));
                    return made;
                };
                return root;
            };
            // As `openglModel` has it: a bitmap's contexts are not the core's.
            Object.assign(own, { onBitmaps: factory });
            return recordedOpengl(MODELS ? own : factory,
                { ...services, holds: heldIn(held), markRun }, sender,
                shared.holdPages);
        },
    });
    const table = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        opengl.table);
    return {
        opengl, said, held, heldThere, shared, calling, gpu, destroyed, shape,
        /** The thread that calls as `calling.thread` ends. @param {number} thread */
        threadEnds: thread=>enders.forEach(told=>told({ id: thread + 1, teb: tebOf(thread + 1) })),
        /** How many blocks of the program's memory are taken now. */
        taken: ()=>sizes.size - [...freed.values()].reduce((sum, { length })=>sum + length, 0),
        stores: ()=>(MODELS ? models.map(one=>one.deref()).filter(one=>
            one && !one.destroyed && one.stats().bufferBytes > 0)
            : [...held.values()].filter(name=>name === 'gl/buffer')).length,
        /** @param {string} name @param {number[]} args */
        gl: async(name, ...args)=>table[name].handler(args.map(arg=>arg >>> 0)),
        /** @param {number} at @param {Uint8Array} bytes */
        write: (at, bytes)=>{
            shared.writing(at, bytes.length);
            shared.ram.set(bytes, at);
        },
        read: (/** @type {number} */ at, /** @type {number} */ length)=>
            [...shared.ram.subarray(at, at + length)],
        /**
         * Until the side that draws has played all it was sent and the device finished it, so in
         * `QUIET_TURNS` turns on end: what is given back by an answer is given back in the next.
         */
        settled: async()=>{
            const until = performance.now() + SETTLED_MS;
            for (let quiet = 0; quiet < QUIET_TURNS; quiet++)
            {
                sends();
                const busy = unplayed() || gpu.unfinished() > 0;
                gpu.finish();
                await turn();
                if (busy)
                {
                    quiet = -1;
                    assert.ok(performance.now() < until, `at work still after ${SETTLED_MS} ms: `
                        + `${unplayed() ? 'calls not played, ' : ''}${gpu.unfinished()} submits`);
                }
            }
        },
        end: ()=>{
            named.held();
            ends.forEach(end=>end());
        },
    };
}

/** @typedef {Awaited<ReturnType<typeof side>>} Side */

/** @param {Side} on */
export const begin = async on=>{
    assert.equal(await on.gl('wglSetPixelFormat', HDC, 9, 0), 1);
    assert.equal(await on.gl('wglMakeCurrent', HDC, await on.gl('wglCreateContext', HDC)), 1);
    on.write(VERTICES, new Uint8Array(Float32Array.from({ length: 36 }, (_, i)=>i % 5 / 4 - 0.5)
        .buffer));
};

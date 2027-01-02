/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * OPENGL32's own calls, by name, drawn by the Rust renderer on the page's GPU, and the window read
 * back: answered by the context that draws, or as a program has it, by
 * one that draws nothing, each call recorded and played (`remote/here.js`). A page loads
 * this file (`gl-depth-gate.mjs`).
 */

import { createOpengl } from '/src/layers/graphics/opengl/exports.js';
import { directRoot } from '/src/layers/graphics/opengl-core/live/direct.mjs';
import { glRun } from '/src/layers/graphics/opengl/run.fixture.js';
import { createBackend } from '/src/layers/graphics/webgpu/backend.js';
import { latePipelines } from '/src/layers/graphics/webgpu/late-pipelines.js';
import { namesHeld } from '/src/layers/graphics/opengl-core/live/named-text.fixture.js';
import { deviceRooms } from '/src/layers/graphics/device-rooms.fixture.js';
import { portOver } from '/src/layers/memory/pointers.fixture.js';
import { createMemory } from '@bottlify/cellar';
import { openglModel } from '/src/layers/graphics/parts/opengl-model.js';
import { bringPlayer, openglHere } from '/src/layers/graphics/remote/here.js';

const HDC = 0x900d;
/** A pixel format of two buffers, 24 bits of depth and 8 of stencil (`pixelformat.js`). */
const FORMAT = 9;
/** Where a call's bytes lie in the program's memory, and those it answers with. */
const BYTES = 0x1000;
const ANSWER = 0x8000;

/** @param {number} value  as a call's word */
const floatWord = value=>new Int32Array(new Float32Array([value]).buffer)[0];

const PROGRAM_BYTES = 0x40000;
/** Each device's pipelines as the graphics worker has them: those not made yet are drawn with once
 * they come. @type {WeakMap<object, ReturnType<typeof latePipelines>>} */
const LATE = new WeakMap();

/** How many of a device's came late. @param {any} device */
export const lateOf = device=>LATE.get(device)?.figures().late ?? 0;

/** @param {any} device @param {number} size  the window's side
 * @param {boolean} [whole]  by two contexts, as a program is answered */
export async function openGl(device, size, whole = false){
    await bringPlayer();
    if (!LATE.has(device))
    {
        LATE.set(device, latePipelines(device));
        /** @type {any} */ (globalThis).named = namesHeld(device).counts;
    }
    const { scratches, holds } = deviceRooms();
    const own = await createMemory({ memory: { hot: 64 << 20 } });
    // The program's addresses are the memory's own, as in a space.
    const at = own.place(PROGRAM_BYTES);
    const bytes = new Uint8Array(own.memory.buffer, at, PROGRAM_BYTES);
    /** @type {string[]} */
    const said = [];
    /** @type {any} */
    let surface = null;
    let scratch = at + 0x10000;
    let answered = 0;
    /** @type {any} */
    const given = { present(){}, run: glRun, guest: portOver(bytes, {}, 4, at), holds,
        divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>
            said.push(`${api}: ${detail}`),
        screen: ()=>({ width: size, height: size }),
        scratch: { allocate(/** @type {number} */ length){
            const room = scratch;
            scratch += length + 16 & ~15;
            return room;
        } },
        remote(/** @type {any} */ factory, /** @type {any} */ services){
            const backend = createBackend(/** @type {any} */ ({ scratches, device,
                queue: device.queue, presentTo: ()=>{} }));
            const { createSurface } = backend;
            backend.createSurface = (/** @type {any} */ asked)=>(surface = createSurface(asked));
            const all = { ...services, backend: ()=>backend };
            if (whole)
            {
                return openglHere(openglModel(own, factory), all, {
                    run: own, device, ram: new Uint8Array(own.memory.buffer), pointerSize: 4,
                    table: { frames: -1, frameCount: 0, base: 0, entryBytes: 4 },
                    holdPages: ()=>({ lend: -1 }) });
            }
            const memory = new WebAssembly.Memory({ initial: 1024, maximum: 32768, shared: true });
            let cursor = 131072;
            const run = { memory, give(){}, place(/** @type {number} */ length){
                const room = cursor;
                cursor += length + 15 & ~15;
                return room;
            } };
            return directRoot({ ...all, run }, device);
        } };
    /** @type {any} */
    const gl = createOpengl(given);
    /** @param {string} name @param {any[]} args  numbers, `{ f }` a float, `{ d }` a double,
     *     `{ bytes }` its bytes, `{ pointers }` where each of several lies,
     *     `{ answer }` room for so many, `at` after the first */
    const call = (name, args)=>{
        // What one call points at lies together.
        let next = BYTES;
        const put = (/** @type {ArrayLike<number>} */ values)=>{
            const place = next;
            bytes.set(values, place);
            next += values.length + 15 & ~15;
            return at + place;
        };
        return gl.table[name].handler(args.flatMap(arg=>{
            if (arg?.d !== undefined)
            {
                return [...new Int32Array(new Float64Array([arg.d]).buffer)];
            }
            if (arg?.bytes)
            {
                return put(arg.bytes);
            }
            if (arg?.pointers)
            {
                return put(new Uint8Array(Uint32Array.from(arg.pointers, put).buffer));
            }
            if (arg?.answer)
            {
                const on = arg.at ?? 0;
                answered = Math.max(answered, on + arg.answer);
                return at + ANSWER + on;
            }
            return arg?.f === undefined ? arg : floatWord(arg.f);
        }));
    };
    call('wglSetPixelFormat', [HDC, FORMAT, 0]);
    const context = call('wglCreateContext', [HDC]);
    call('wglMakeCurrent', [HDC, context]);

    /** @param {any[][]} calls @returns {Promise<{ pixels: number[], error: string,
     *     said: string[], answer: number[] }>}  rows from the bottom, RGBA; `answer`, the bytes
     *     the last call that gives some gave */
    const play = async(/** @type {any[][]} */ calls)=>{
        said.length = 0;
        answered = 0;
        /** The first call refused, and by what. */
        let error = '';
        let within = false;
        for (const [name, ...args] of calls)
        {
            await call(name, args);
            within = name === 'glBegin' || within && name !== 'glEnd';
            // Between glBegin and glEnd to ask is an error itself.
            const code = within ? 0 : call('glGetError', []);
            error ||= code && `${name}: 0x${code.toString(16)}`;
        }
        await call('glFinish', []);
        const pitch = Math.ceil(size * 4 / 256) * 256;
        const buffer = device.createBuffer({ size: pitch * size, usage: 9 });
        const list = device.createCommandEncoder();
        list.copyTextureToBuffer({ texture: surface.texture }, { buffer, bytesPerRow: pitch },
            [size, size]);
        device.queue.submit([list.finish()]);
        await buffer.mapAsync(1);
        const got = new Uint8Array(buffer.getMappedRange());
        const pixels = Array.from({ length: size }, (_, y)=>
            [...got.subarray((size - 1 - y) * pitch, (size - 1 - y) * pitch + size * 4)]).flat();
        buffer.destroy();
        return { pixels, error, said: [...said],
            answer: [...bytes.subarray(ANSWER, ANSWER + answered)] };
    };
    return Object.assign(play, {
        /** One call, and what it answers. @param {string} name @param {...any} args */
        call: (name, ...args)=>call(name, args),
        /** The bytes the last call that gives some gave. */
        answer: ()=>bytes.slice(ANSWER, ANSWER + answered) });
}

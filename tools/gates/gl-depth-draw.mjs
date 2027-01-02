/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * OPENGL32's own calls, by name, played by the Rust renderer on the page's GPU, and the window
 * read back. A page loads this file (`gl-depth-gate.mjs`).
 */

import { createOpengl } from '/src/layers/graphics/opengl/exports.js';
import { directRoot } from '/src/layers/graphics/opengl-core/live/direct.mjs';
import { glRun } from '/src/layers/graphics/opengl/run.fixture.js';
import { createBackend } from '/src/layers/graphics/webgpu/backend.js';
import { deviceRooms } from '/src/layers/cache/testing.fixture.js';
import { portOver } from '/src/layers/memory/pointers.fixture.js';

const HDC = 0x900d;
/** A pixel format of two buffers, 24 bits of depth and 8 of stencil (`pixelformat.js`). */
const FORMAT = 9;
/** Where a call's bytes lie in the program's memory, and those it answers with. */
const BYTES = 0x1000;
const ANSWER = 0x8000;

/** @param {number} value  as a call's word */
const floatWord = value=>new Int32Array(new Float32Array([value]).buffer)[0];

/** @param {any} device @param {number} size  the window's side */
export function openGl(device, size){
    const { scratches, holds } = deviceRooms();
    const bytes = new Uint8Array(0x40000);
    /** @type {string[]} */
    const said = [];
    /** @type {any} */
    let surface = null;
    let scratch = 0x10000;
    let answered = 0;
    /** @type {any} */
    const given = { present(){}, run: glRun, guest: portOver(bytes), holds,
        divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>
            said.push(`${api}: ${detail}`),
        screen: ()=>({ width: size, height: size }),
        scratch: { allocate(/** @type {number} */ length){
            const at = scratch;
            scratch += length + 16 & ~15;
            return at;
        } },
        remote(/** @type {any} */ _factory, /** @type {any} */ services){
            const memory = new WebAssembly.Memory({ initial: 1024, maximum: 32768, shared: true });
            let cursor = 131072;
            const run = { memory, give(){}, place(/** @type {number} */ length){
                const at = cursor;
                cursor += length + 15 & ~15;
                return at;
            } };
            const backend = createBackend(/** @type {any} */ ({ scratches, device,
                queue: device.queue, presentTo: ()=>{} }));
            const { createSurface } = backend;
            backend.createSurface = (/** @type {any} */ asked)=>(surface = createSurface(asked));
            return directRoot({ ...services, run, backend: ()=>backend }, device);
        } };
    /** @type {any} */
    const gl = createOpengl(given);
    /** @param {string} name @param {any[]} args  numbers, `{ f }` a float, `{ d }` a double,
     *     `{ bytes }` its bytes,
     *     `{ answer }` room for so many */
    const call = (name, args)=>gl.table[name].handler(args.flatMap(arg=>{
        if (arg?.d !== undefined)
        {
            return [...new Int32Array(new Float64Array([arg.d]).buffer)];
        }
        if (arg?.bytes)
        {
            bytes.set(arg.bytes, BYTES);
            return BYTES;
        }
        if (arg?.answer)
        {
            answered = arg.answer;
            return ANSWER;
        }
        return arg?.f === undefined ? arg : floatWord(arg.f);
    }));
    call('wglSetPixelFormat', [HDC, FORMAT, 0]);
    const context = call('wglCreateContext', [HDC]);
    call('wglMakeCurrent', [HDC, context]);

    /** @param {any[][]} calls @returns {Promise<{ pixels: number[], error: string,
     *     said: string[], answer: number[] }>}  rows from the bottom, RGBA; `answer`, the bytes
     *     the last call that gives some gave */
    return async calls=>{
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
}

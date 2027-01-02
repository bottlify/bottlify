/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program's memory past 4 GiB, as a gate: the same program draws the same, is answered
 * the same and finds the same in its memory wherever that lies, below 4 GiB or above it,
 * on contexts that draw themselves, through the graphics worker's calls, and through them by
 * the renderer in Rust, whose words are 32 bits.
 *
 * Seeded programs of the calls that hand OpenGL an address: client arrays and indices,
 * buffer data in and out, textures up and back, matrices and vectors, lists of names, and
 * what a query writes. Compared: every call the GPU is given, each answer, the error flag
 * after each call and the program's whole memory at the end.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOpengl } from './exports.js';
import { GL } from './constants.js';
import { glRun } from './run.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { playedAtOnce } from '../remote/direct3d.js';
import { playedOpengl, recordedOpengl } from '../remote/opengl.js';
import { PLAY } from '../remote/plays-opengl-rust.js';
import { sharedGuest } from '../remote/lending.fixture.js';
import { plain } from '../remote/plain.fixture.js';
import { createGpuRenderer } from './gpu.js';
import { MODELS, modelRoot } from '../opengl-core/live/model.fixture.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';

const RAM = 0x80000;
/** Where a call reads, and where one writes; past both, what the engine allocates. */
const GIVEN = 0x1000;
const TAKEN = 0x30000;
const HEAP = 0x50000;
const HDC = 0x900d;
const GL_CURRENT_COLOR = 0x0b00;
const GL_UNPACK_SKIP_ROWS = 0x0cf3;
const GL_PIXEL_MAP_R_TO_R = 0x0c76;
const GL_COMPILE_AND_EXECUTE = 0x1301;
const GL_TEXTURE_3D = 0x806f;
const GL_BGRA = 0x80e1;
const GL_READ_WRITE = 0x88ba;
const GL_CLIENT_VERTEX_ARRAY_BIT = 2;
const GL_V2F = 0x2a20;
const GL_C4UB_V2F = 0x2a22;

/** Where the memory lies: past 4 GiB, once where its first address has a low dword of zero. */
const BASES = [2 ** 32 + 0x10000000, 2 ** 33 - GIVEN];
/** The renderer in Rust places its arenas in the run. */
const RUST_ROOM = 64 << 20;
const SEEDS = 40;
const CALLS = 90;

/** @param {number} seed */
function random(seed){
    let state = seed * 2654435761 >>> 0 || 1;
    return (/** @type {number} */ below)=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) % below;
    };
}

/** The bits of a float, as a program pushes one. @param {number} value */
const float = value=>new Uint32Array(Float32Array.of(value).buffer)[0];

/**
 * A seeded program over memory at `base`, and all that came of it.
 *
 * @param {number} seed @param {number} base @param {'itself' | 'worker' | 'rust'} by
 */
async function run(seed, base, by){
    const next = random(seed);
    const gpu = createFakeDevice();
    const createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler',
        id: JSON.stringify(descriptor), descriptor });
    // As a device is, for the renderer that is handed the whole of it.
    Object.assign(gpu.device, { queue: gpu.queue, createSampler });
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    /** What the drawing side said it did not do. @type {string[]} */
    const said = [];
    const shared = await sharedGuest({ ramBytes: RAM, base, pointerSize: 8,
        cacheBytes: by === 'rust' ? RUST_ROOM : 0, putOut: by !== 'itself',
        unread: detail=>said.push(detail) });
    const view = new DataView(shared.ram.buffer, shared.ram.byteOffset, RAM);
    let heap = base + HEAP;
    /** @type {PromiseLike<unknown>[]} */
    const queued = [];
    const { table } = createOpengl(/** @type {any} */ ({
        run: glRun, guest: shared.guest, holds: roomy.api.hold,
        watchWrites: shared.watchWrites,
        scratch: { allocate: (/** @type {number} */ size)=>{
            const at = heap;
            heap += size + 15 & ~15;
            return at;
        } },
        screen: ()=>({ width: 16, height: 16 }), present: ()=>{},
        backend: ()=>backend,
        createRenderer: createGpuRenderer,
        keepsVertices: ()=>by !== 'rust',
        createSampler,
        frameQueued: (/** @type {any} */ settled)=>{
            queued.push(settled);
            return null;
        },
        remote: by === 'itself' ? undefined
            : (/** @type {any} */ factory, /** @type {any} */ services)=>{
                const given = { ...services, pointerSize: 8,
                    run: by === 'rust' ? shared.run : glRun, gpuDevice: gpu.device,
                    writeBack: services.guest.setBytes, borrower: shared.borrower,
                    divergence: (/** @type {string} */ detail)=>said.push(detail) };
                return recordedOpengl(MODELS && by === 'rust' ? (/** @type {any} */ own)=>
                    modelRoot(own, shared.run, true) : factory, services, playedAtOnce(by === 'rust'
                    ? PLAY.opengl(given) : playedOpengl(factory, given), shared),
                shared.holdPages);
            },
    }));
    /** Every call's answer and the error it left. @type {[string, any, number][]} */
    const answers = [];
    /** @param {string} name @param {number[]} args */
    const gl = (name, ...args)=>{
        const answer = /** @type {any} */ (table[name].handler(args));
        const place = typeof answer === 'number' && answer >= base && answer < base + RAM;
        if (name.startsWith('gl'))
        {
            answers.push([name, place && base > 0 ? answer - base : answer,
                Number(table.glGetError.handler([]))]);
        }
        return answer;
    };
    gl('wglSetPixelFormat', HDC, 1, 0);
    assert.equal(gl('wglMakeCurrent', HDC, gl('wglCreateContext', HDC)), 1);

    /** @param {number} at @param {number} bytes  bytes of the program's own, any */
    const filled = (at, bytes)=>{
        shared.writing(base + at, bytes);
        for (let i = 0; i < bytes; i++)
        {
            view.setUint8(at + i, next(256));
        }
        return base + at;
    };
    /** @param {number} at @param {number} count  small floats */
    const floats = (at, count)=>{
        shared.writing(base + at, count * 4);
        for (let i = 0; i < count; i++)
        {
            view.setFloat32(at + i * 4, next(33) / 16 - 1, true);
        }
        return base + at;
    };
    /** @param {number} at @param {number} count @param {number} below */
    const shorts = (at, count, below)=>{
        shared.writing(base + at, count * 2);
        for (let i = 0; i < count; i++)
        {
            view.setUint16(at + i * 2, next(below), true);
        }
        return base + at;
    };
    /** @param {number} at @param {number[]} values */
    const words = (at, values)=>{
        shared.writing(base + at, values.length * 4);
        values.forEach((value, i)=>view.setUint32(at + i * 4, value, true));
        return base + at;
    };
    const place = ()=>GIVEN + next(64) * 0x400;
    const answered = ()=>base + TAKEN + next(64) * 0x400;
    /** @param {number} at */
    const word = at=>view.getUint32(at - base, true);

    const names = base + TAKEN - 0x40;
    gl('glGenTextures', 2, names);
    const textures = [word(names), word(names + 4)];
    gl('glGenBuffersARB', 2, names);
    const buffers = [word(names), word(names + 4)];
    const lists = Number(gl('glGenLists', 4));
    for (const name of textures)
    {
        gl('glBindTexture', GL.TEXTURE_2D, name);
        gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            filled(GIVEN, 64));
    }
    gl('glEnable', GL.TEXTURE_2D);
    for (let list = 0; list < 4; list++)
    {
        gl('glNewList', lists + list, GL.COMPILE);
        gl('glColor4f', float(list / 4), 0, 0, float(1));
        gl('glEndList');
    }
    for (const name of buffers)
    {
        gl('glBindBufferARB', GL.ARRAY_BUFFER, name);
        gl('glBufferDataARB', GL.ARRAY_BUFFER, 512, floats(GIVEN, 128), GL.STATIC_DRAW);
    }
    gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);

    /** @type {(() => unknown)[]} */
    const calls = [
        ()=>gl('glVertexPointer', 2, GL.FLOAT, next(2) * 12, floats(place(), 64)),
        ()=>gl('glColorPointer', 4, GL.UNSIGNED_BYTE, next(2) * 8, filled(place(), 128)),
        ()=>gl('glTexCoordPointer', 2, GL.FLOAT, 0, floats(place(), 32)),
        ()=>gl('glInterleavedArrays', next(2) ? GL_V2F : GL_C4UB_V2F, 0, floats(place(), 64)),
        // An array in a buffer object: the pointer is a place in it, whatever the memory.
        ()=>{
            gl('glBindBufferARB', GL.ARRAY_BUFFER, buffers[next(2)]);
            gl('glVertexPointer', 2, GL.FLOAT, 0, next(4) * 8);
            gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);
        },
        ...[GL.VERTEX_ARRAY, GL.COLOR_ARRAY, GL.TEXTURE_COORD_ARRAY].map(array=>()=>
            gl(next(3) ? 'glEnableClientState' : 'glDisableClientState', array)),
        ()=>gl('glDrawArrays', GL.TRIANGLES, next(4), 6),
        ()=>gl('glDrawElements', GL.TRIANGLES, 6, GL.UNSIGNED_SHORT, shorts(place(), 6, 8)),
        ()=>gl('glDrawRangeElementsEXT', GL.TRIANGLES, 0, 7, 6, GL.UNSIGNED_SHORT,
            shorts(place(), 6, 8)),
        ()=>gl('glBindTexture', GL.TEXTURE_2D, textures[next(2)]),
        ()=>gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            filled(place(), 64)),
        ()=>gl('glTexSubImage2D', GL.TEXTURE_2D, 0, next(3), next(3), 2, 2, GL.RGBA,
            GL.UNSIGNED_BYTE, filled(place(), 16)),
        async()=>{
            gl('glBindBufferARB', GL.ARRAY_BUFFER, buffers[next(2)]);
            gl('glBufferSubDataARB', GL.ARRAY_BUFFER, next(32) * 4, 64, floats(place(), 16));
            await gl('glGetBufferSubDataARB', GL.ARRAY_BUFFER, next(32) * 4, 128, answered());
            gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);
        },
        ()=>gl('glLoadMatrixf', floats(place(), 16)),
        ()=>gl('glColor4fv', floats(place(), 4)),
        ()=>gl('glTexEnvfv', GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, floats(place(), 4)),
        ()=>{
            shared.writing(base + GIVEN, 4);
            [0, 1, 2, 3].forEach(i=>view.setUint8(GIVEN + i, next(4)));
            gl('glListBase', lists);
            gl('glCallLists', 4, GL.UNSIGNED_BYTE, base + GIVEN);
        },
        ()=>gl('glGetFloatv', next(2) ? GL.MODELVIEW_MATRIX : GL_CURRENT_COLOR, answered()),
        ()=>gl('glClear', GL.COLOR_BUFFER_BIT),
        ()=>{
            // Kept as the offset into the memory: where it lies is all that may differ.
            const at = answered();
            gl('glGetPointerv', GL.VERTEX_ARRAY_POINTER, at);
            const whole = shared.guest.ptr(at);
            answers.push(['the pointer', whole >= base + GIVEN ? whole - base : whole, 0]);
            shared.guest.setBytes(at, new Uint8Array(8));
        },
    ];
    // Of these each takes an address in a way of its own, or keeps it.
    calls.push(
        ()=>gl('glPixelMapfv', GL_PIXEL_MAP_R_TO_R, 4, floats(place(), 4)),
        ()=>gl('glPolygonStipple', filled(place(), 128)),
        ()=>gl('glVertexAttribPointerARB', 0, 2, GL.FLOAT, 0, next(2) * 12, floats(place(), 64)),
        ()=>gl('glEdgeFlagPointer', 0, filled(place(), 16)),
        ()=>gl('glIndexPointer', GL.FLOAT, 0, floats(place(), 16)),
        ()=>gl('glDrawElementsBaseVertex', GL.TRIANGLES, 6, GL.UNSIGNED_SHORT,
            shorts(place(), 6, 4), 2),
        ()=>gl('glDrawElementsInstanced', GL.TRIANGLES, 6, GL.UNSIGNED_SHORT,
            shorts(place(), 6, 8), 2),
        ()=>gl('glDrawArraysIndirect', GL.TRIANGLES, words(place(), [6, 1, next(2), 0])),
        ()=>gl('glTexImage3D', GL_TEXTURE_3D, 0, GL.RGBA, 2, 2, 2, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, filled(place(), 32)),
        ()=>gl('glTexSubImage3D', GL_TEXTURE_3D, 0, 0, 0, next(2), 2, 2, 1, GL.RGBA,
            GL.UNSIGNED_BYTE, filled(place(), 16)),
        ()=>{
            gl('glNewList', lists + next(4), next(2) ? GL.COMPILE : GL_COMPILE_AND_EXECUTE);
            gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
                filled(place(), 64));
            gl('glEndList');
        },
        ()=>{
            // A row length: read row by row, from past the start.
            gl('glPixelStorei', GL.UNPACK_ROW_LENGTH, 6);
            gl('glPixelStorei', GL_UNPACK_SKIP_ROWS, 1);
            gl('glTexSubImage2D', GL.TEXTURE_2D, 0, 0, 0, 4, 2, GL_BGRA, GL.UNSIGNED_BYTE,
                filled(place(), 96));
            gl('glPixelStorei', GL.UNPACK_ROW_LENGTH, 0);
            gl('glPixelStorei', GL_UNPACK_SKIP_ROWS, 0);
        },
        async()=>{
            gl('glBindBufferARB', GL.ARRAY_BUFFER, buffers[next(2)]);
            const at = Number(await gl('glMapBufferARB', GL.ARRAY_BUFFER, GL_READ_WRITE));
            assert.ok(at >= base + HEAP, 'the map is in the memory');
            floats(at - base + next(16) * 4, 16);
            await gl('glUnmapBufferARB', GL.ARRAY_BUFFER);
            gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);
        },
        ()=>gl('glPushClientAttrib', GL_CLIENT_VERTEX_ARRAY_BIT),
        ()=>gl('glPopClientAttrib'),
    );
    gl('glEnableClientState', GL.VERTEX_ARRAY);
    gl('glVertexPointer', 2, GL.FLOAT, 0, floats(GIVEN, 64));
    gl('glColorPointer', 4, GL.UNSIGNED_BYTE, 0, filled(GIVEN + 0x400, 64));
    gl('glTexCoordPointer', 2, GL.FLOAT, 0, floats(GIVEN + 0x800, 32));
    for (let call = 0; call < CALLS; call++)
    {
        await calls[next(calls.length)]();
    }
    await gl('wglSwapBuffers', HDC);
    await queued.at(-1);
    const texels = base + TAKEN;
    await gl('glGetTexImage', GL.TEXTURE_2D, 0, GL.RGBA, GL.UNSIGNED_BYTE, texels);
    // A getter that waits on the device answers later.
    for (const answer of answers)
    {
        answer[1] = await answer[1];
    }
    return { answers, said, asked: gpu.calls.map(call=>plain(call)),
        memory: shared.ram.slice(0, HEAP), draws: gpu.of('draw').length
            + gpu.of('drawIndexed').length };
}

/** Who draws, as a test's name says it. */
const BY = { itself: 'on contexts that draw themselves', worker: 'through the worker\'s calls',
    rust: 'by the renderer in Rust' };

for (const by of /** @type {const} */ (['itself', 'worker', 'rust']))
{
    test(`a program is drawn and answered the same past 4 GiB as below, ${BY[by]}`,
        { timeout: 120000 }, async()=>{
            let draws = 0;
            for (let seed = 1; seed <= SEEDS; seed++)
            {
                const below = await run(seed, 0, by);
                draws += below.draws;
                assert.deepEqual(below.said, [], `seed ${seed}`);
                for (const base of BASES)
                {
                    const past = await run(seed, base, by);
                    const where = `seed ${seed} at 0x${base.toString(16)}`;
                    assert.deepEqual(past.said, [], where);
                    assert.deepEqual(past.answers, below.answers, where);
                    assert.deepEqual(past.memory, below.memory, `${where}: the memory`);
                    assert.deepEqual(past.asked, below.asked, `${where}: the GPU's calls`);
                }
            }
            assert.ok(draws > SEEDS * 4, `${draws} draws compared`);
        });
}

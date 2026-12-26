/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program makes, draws with and deletes, over and over in one context, is given back: a
 * game that streams its level lives for hours in one. Through OPENGL32, drawn here or by a side
 * of its own: the holds in the bottle, the program's own memory, the device's objects and the
 * heap are after thousands what they were after hundreds.
 */

import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createOpengl } from './exports.js';
import { createGpuRenderer } from './gpu.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { sharedGuest } from '../remote/lending.fixture.js';
import { playedAtOnce } from '../remote/direct3d.js';
import { playedOpengl, recordedOpengl } from '../remote/opengl.js';
import { glRun } from './run.fixture.js';

setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc');

const WINDOW = 0x900d;
const NAME_AT = 0x1000;
const LIST_AT = 0x2000;
const TEXT_AT = 0x3000;
const DATA_AT = 0x10000;
const SAMPLES_PASSED = 0x8914;
const PROGRAM_FORMAT_ASCII = 0x8875;

const TEB_AT = 0x20000;

/**
 * A program under OPENGL32 and what is held for it.
 *
 * @param {boolean} remote
 * @param {{ id: number, ended: (thread: { id: number, teb: number }) => void } | null} [threads]
 *     the thread that calls, each with a TEB of its own, and who is told of one's end
 */
async function machine(remote, threads = null){
    const gpu = createFakeDevice({ quiet: true, empty: true });
    /** The device's textures and buffers not destroyed. */
    const onDevice = { createTexture: 0, createBuffer: 0 };
    for (const make of /** @type {const} */ (['createTexture', 'createBuffer']))
    {
        const made = gpu.device[make].bind(gpu.device);
        gpu.device[make] = (/** @type {any} */ descriptor)=>{
            const object = made(descriptor);
            const { destroy } = object;
            onDevice[make]++;
            object.destroy = ()=>{
                onDevice[make] -= object.destroyed ? 0 : 1;
                destroy();
            };
            return object;
        };
    }
    const backend = createBackend({ scratches: testScratch, device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 });
    let holds = 0;
    const shared = await sharedGuest({ ramBytes: 8 << 20 });
    const view = new DataView(shared.ram.buffer, shared.ram.byteOffset, shared.ram.length);
    let next = 4 << 20;
    /** @type {Map<number, number>} */
    const blocks = new Map();
    /** Those given back, by their length. @type {Map<number, number[]>} */
    const spare = new Map();
    /** @type {any} */
    let drawing = null;
    const opengl = createOpengl({
        run: glRun,
        guest: shared.guest,
        holds: (/** @type {string} */ name, /** @type {number} */ length)=>{
            const held = /** @type {any} */ (roomy.api.hold(name, length));
            const release = held.release.bind(held);
            holds++;
            held.release = ()=>{
                holds--;
                release();
            };
            return held;
        },
        scratch: { allocate: (/** @type {number} */ length)=>{
            const again = spare.get(length)?.pop();
            const at = again ?? next;
            next += again === undefined ? length + 15 & ~15 : 0;
            blocks.set(at, length);
            return at;
        }, free: (/** @type {number} */ at)=>{
            const length = blocks.get(at) ?? assert.fail(`0x${at.toString(16)} given back twice`);
            blocks.delete(at);
            spare.set(length, [...spare.get(length) ?? [], at]);
        } },
        ...threads ? {
            currentThread: ()=>threads.id,
            currentTeb: ()=>TEB_AT + threads.id % 8 * 0x1000,
            onThreadEnd: (/** @type {typeof threads.ended} */ listener)=>{
                threads.ended = listener;
            },
        } : {},
        screen: ()=>({ width: 16, height: 16 }),
        present: ()=>{},
        backend: ()=>backend,
        createRenderer: (/** @type {any} */ services)=>{
            drawing = createGpuRenderer(services);
            return drawing;
        },
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        remote: remote ? (/** @type {any} */ factory, /** @type {any} */ services)=>{
            /** @type {(counts: any) => void} */
            let hear = ()=>{};
            const played = /** @type {any} */ (playedOpengl(factory, { ...services,
                borrower: shared.borrower, writeBack: shared.raw.setBytes,
                occlusionCounted: ()=>queueMicrotask(()=>hear(played.counts())) }));
            const transport = /** @type {any} */ (playedAtOnce(played, shared));
            transport.hearCounts = (/** @type {typeof hear} */ listener)=>{
                hear = listener;
            };
            return recordedOpengl(factory, services, transport, shared.holdPages);
        } : undefined,
    });
    const table = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        opengl.table);
    /** @param {string} name @param {number[]} args */
    const gl = (name, ...args)=>table[name].handler(args);
    /** @param {number} at @param {number} value */
    const word = (at, value)=>{
        shared.writing(at, 4);
        view.setUint32(at, value, true);
    };
    const program = {
        gl,
        /** One name of a kind, asked for as `call`. @param {string} call */
        named(call){
            gl(call, 1, NAME_AT);
            return view.getUint32(NAME_AT, true);
        },
        /** @param {string} call @param {number} name */
        deleted(call, name){
            word(NAME_AT, name);
            gl(call, 1, NAME_AT);
        },
        /** @param {string} text */
        text(text){
            shared.writing(TEXT_AT, text.length + 1);
            shared.ram.set(new TextEncoder().encode(`${text}\0`), TEXT_AT);
            word(LIST_AT, TEXT_AT);
            return text.length;
        },
        triangle(){
            gl('glBegin', GL.TRIANGLES);
            [[0, 0], [1, 0], [0, 1]].forEach(([x, y])=>gl('glVertex2i', x, y));
            gl('glEnd');
        },
    };
    assert.equal(gl('wglSetPixelFormat', WINDOW, 1, 0), 1);
    const first = gl('wglCreateContext', WINDOW);
    assert.equal(gl('wglMakeCurrent', WINDOW, first), 1);
    /** The frame shown, and played to its end. */
    const swap = async()=>{
        await gl('wglSwapBuffers', WINDOW);
        await drawing.settled();
        await new Promise(resolve=>setImmediate(resolve));
    };
    const held = async()=>{
        for (let frame = 0; frame < 4; frame++)
        {
            await swap();
        }
        for (let turn = 0; turn < 4; turn++)
        {
            collect();
            await new Promise(resolve=>setTimeout(resolve));
        }
        return { heap: process.memoryUsage().heapUsed, holds, blocks: blocks.size,
            textures: onDevice.createTexture, buffers: onDevice.createBuffer };
    };
    return { program, first, swap, held, diagnostics: ()=>drawing.diagnostics() };
}

/** @typedef {Awaited<ReturnType<typeof machine>>['program']} Program */

/** A comment as long as a game's shader. */
const LONG = `// ${'as a game writes them '.repeat(100)}\n`;

/** @param {Program} p @param {number} type @param {string} source */
const compiled = ({ gl, text }, type, source)=>{
    const shader = gl('glCreateShader', type);
    text(source);
    gl('glShaderSource', shader, 1, LIST_AT, 0);
    gl('glCompileShader', shader);
    return shader;
};

/** Each kind of object made and drawn with: what deletes it. @type {Record<string, (p: Program, n: number) => () => void>} */
const KINDS = {
    texture({ gl, named, deleted, triangle }){
        const name = named('glGenTextures');
        gl('glEnable', GL.TEXTURE_2D);
        gl('glBindTexture', GL.TEXTURE_2D, name);
        gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
        gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 32, 32, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            DATA_AT);
        triangle();
        return ()=>deleted('glDeleteTextures', name);
    },
    'texture never drawn with'({ gl, named, deleted }){
        const name = named('glGenTextures');
        gl('glBindTexture', GL.TEXTURE_2D, name);
        gl('glCompressedTexImage2DARB', GL.TEXTURE_2D, 0, GL.COMPRESSED_RGBA_S3TC_DXT5_EXT,
            32, 32, 0, 1024, DATA_AT);
        return ()=>deleted('glDeleteTextures', name);
    },
    buffer({ gl, named, deleted }, n){
        const name = named('glGenBuffersARB');
        gl('glBindBufferARB', GL.ARRAY_BUFFER, name);
        gl('glBufferDataARB', GL.ARRAY_BUFFER, 4096, DATA_AT, GL.STATIC_DRAW);
        gl('glVertexPointer', 3, GL.FLOAT, 0, 0);
        gl('glEnableClientState', GL.VERTEX_ARRAY);
        gl('glDrawArrays', GL.TRIANGLES, 0, 3);
        gl('glDisableClientState', GL.VERTEX_ARRAY);
        if (n % 2 === 0)
        {
            // Deleted while it is mapped.
            gl('glMapBufferARB', GL.ARRAY_BUFFER, GL.WRITE_ONLY);
        }
        return ()=>deleted('glDeleteBuffersARB', name);
    },
    list({ gl, triangle }){
        const list = gl('glGenLists', 1);
        gl('glNewList', list, GL.COMPILE);
        triangle();
        gl('glBitmap', 32, 32, 0, 0, 0, 0, DATA_AT);
        gl('glEndList');
        gl('glCallList', list);
        return ()=>gl('glDeleteLists', list, 1);
    },
    program(p, n){
        const { gl, triangle } = p;
        const program = gl('glCreateProgram');
        const shaders = [compiled(p, GL.VERTEX_SHADER,
            `${LONG}// ${n}\nvoid main() { gl_Position = gl_Vertex; }`),
        compiled(p, GL.FRAGMENT_SHADER, `${LONG}void main() { gl_FragColor = vec4(${n}.0); }`)];
        shaders.forEach(shader=>gl('glAttachShader', program, shader));
        gl('glLinkProgram', program);
        gl('glUseProgram', program);
        triangle();
        gl('glUseProgram', 0);
        return ()=>{
            gl('glDeleteProgram', program);
            shaders.forEach(shader=>gl('glDeleteShader', shader));
        };
    },
    'assembly program'({ gl, named, deleted, text, triangle }){
        const name = named('glGenProgramsARB');
        gl('glBindProgramARB', GL.FRAGMENT_PROGRAM_ARB, name);
        gl('glProgramStringARB', GL.FRAGMENT_PROGRAM_ARB, PROGRAM_FORMAT_ASCII,
            text('!!ARBfp1.0\nMOV result.color, program.local[0];\nEND\n'), TEXT_AT);
        gl('glEnable', GL.FRAGMENT_PROGRAM_ARB);
        triangle();
        gl('glDisable', GL.FRAGMENT_PROGRAM_ARB);
        return ()=>deleted('glDeleteProgramsARB', name);
    },
    framebuffer({ gl, named, deleted, triangle }){
        const texture = named('glGenTextures');
        gl('glDisable', GL.TEXTURE_2D);
        gl('glBindTexture', GL.TEXTURE_2D, texture);
        gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 32, 32, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
        const renderbuffer = named('glGenRenderbuffers');
        gl('glBindRenderbuffer', GL.RENDERBUFFER, renderbuffer);
        gl('glRenderbufferStorage', GL.RENDERBUFFER, GL.DEPTH_COMPONENT24, 32, 32);
        const framebuffer = named('glGenFramebuffers');
        gl('glBindFramebuffer', GL.FRAMEBUFFER, framebuffer);
        gl('glFramebufferTexture2D', GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D,
            texture, 0);
        gl('glFramebufferRenderbuffer', GL.FRAMEBUFFER, GL.DEPTH_ATTACHMENT, GL.RENDERBUFFER,
            renderbuffer);
        triangle();
        gl('glBindFramebuffer', GL.FRAMEBUFFER, 0);
        return ()=>{
            deleted('glDeleteFramebuffers', framebuffer);
            deleted('glDeleteRenderbuffers', renderbuffer);
            deleted('glDeleteTextures', texture);
        };
    },
    query({ gl, named, deleted, triangle }){
        const name = named('glGenQueriesARB');
        gl('glBeginQueryARB', SAMPLES_PASSED, name);
        triangle();
        gl('glEndQueryARB', SAMPLES_PASSED);
        return ()=>deleted('glDeleteQueriesARB', name);
    },
};

/** Made and deleted before the first look, and between the two. */
const BEFORE = 2500;
const BETWEEN = 2000;
/**
 * The heap a deleted object may leave: 7 KB where a program's pipeline stayed, 4 KB where its
 * text did. The bind groups of a texture's fill a cache for the first four thousand.
 */
const LEFT = 1000;
const FILLS_A_CACHE = new Set(['texture']);

for (const remote of [false, true])
{
    for (const [kind, make] of Object.entries(KINDS))
    {
        test(`a ${kind} made, drawn with and deleted thousands of times leaves nothing, drawn ${
            remote ? 'by a side of its own' : 'here'}`, async()=>{
            const { program, swap, held, diagnostics } = await machine(remote);
            let made = 0;
            const turns = async(/** @type {number} */ count)=>{
                for (let k = 0; k < count; k++)
                {
                    const end = make(program, made++);
                    if (made % 10 === 0)
                    {
                        await swap();
                    }
                    end();
                }
                assert.equal(program.gl('glGetError'), GL.NO_ERROR);
            };
            await turns(BEFORE);
            const before = await held();
            await turns(BETWEEN);
            const { heap, ...after } = await held();
            const { heap: was, ...then } = before;
            assert.deepEqual(after, then, 'holds, the program\'s memory, the device\'s objects');
            if (!FILLS_A_CACHE.has(kind))
            {
                assert.ok(heap - was < LEFT * BETWEEN,
                    `${((heap - was) / BETWEEN).toFixed(0)} bytes of the heap each`);
            }
            const { draws, resident } = diagnostics();
            assert.ok(kind.includes('never') || draws >= made, 'each was drawn with');
            assert.ok(resident < 1000, `${resident} pipelines are kept`);
        });
    }
}

for (const remote of [false, true])
{
    test(`a context current on a thread that ended is another thread's to take and to delete, and`
        + ` a thousand such leave nothing, drawn ${remote ? 'by a side of its own' : 'here'}`,
    async()=>{
        const threads = { id: 1, ended: /** @type {(thread: { id: number, teb: number }) => void} */ (
            ()=>assert.fail('no one listens')) };
        const { program: { gl, triangle }, first, held } = await machine(remote, threads);
        let next = 2;
        /** A context left current on a thread that ends. */
        const left = ()=>{
            const context = gl('wglCreateContext', WINDOW);
            const thread = next += 2;
            threads.id = thread;
            assert.equal(gl('wglMakeCurrent', WINDOW, context), 1);
            triangle();
            threads.id = 1;
            assert.equal(gl('wglDeleteContext', context), 0, 'the thread runs and holds it');
            threads.ended({ id: thread, teb: TEB_AT + thread % 8 * 0x1000 });
            // Yet another thread's turn.
            threads.id = thread + 1;
            return context;
        };
        const taken = left();
        assert.equal(gl('wglMakeCurrent', WINDOW, taken), 1);
        triangle();
        assert.equal(gl('glGetError'), GL.NO_ERROR);
        const turns = (/** @type {number} */ count)=>{
            for (let turn = 0; turn < count; turn++)
            {
                assert.equal(gl('wglDeleteContext', left()), 1, 'no thread holds it');
            }
        };
        turns(200);
        threads.id = 1;
        assert.equal(gl('wglMakeCurrent', WINDOW, first), 1);
        const { heap: was, ...before } = await held();
        turns(1000);
        threads.id = 1;
        const { heap, ...after } = await held();
        assert.deepEqual(after, before);
        assert.ok(heap - was < LEFT * 1000, `${((heap - was) / 1000).toFixed(0)} bytes each`);
    });
}

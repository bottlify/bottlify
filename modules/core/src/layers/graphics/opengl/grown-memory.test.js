/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What an OpenGL context keeps in the run's memory while that grows. The memory has another
 * buffer at each length, and an engine counts each at its whole length while a view lives on it
 * (`cache/scratch.js`). So no buffer from before is to be alive once the memory has stood, held
 * by a view of anything of the context's: each owner's step here has a buffer of its own.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { bufferReaching } from '@bottlify/cellar';
import { GL } from './constants.js';
import { createGpuRenderer } from './gpu.js';
import { createOpenglRoot } from './root.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { RENEW_MS, createScratches } from '../../cache/scratch.js';
import { testScratch } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';

setFlagsFromString('--expose-gc');
/** @type {() => void} */
const collect = runInNewContext('gc');

const DXT5 = GL.COMPRESSED_RGBA_S3TC_DXT5_EXT;
const RGBA = [GL.RGBA, GL.UNSIGNED_BYTE];
/** @param {number} length @param {number} by */
const pattern = (length, by)=>Uint8Array.from({ length }, (_, k)=>k * by + 3 & 255);

const VERTEX = 'uniform mat4 m; uniform vec4 c; varying vec4 v; void main(){ v = c;'
    + ' gl_Position = m * gl_Vertex; }';
const FRAGMENT = 'varying vec4 v; void main(){ gl_FragColor = v; }';

/** What lies in rooms held. Each step keeps something, and answers what is to be the same after.
 * @type {Record<string, (gl: any) => (() => any) | Promise<() => any>>} */
const OWNERS = {
    'a level\'s texels': gl=>{
        gl.glBindTexture(GL.TEXTURE_2D, 1);
        gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 16, 16, 0, ...RGBA, pattern(1024, 5));
        return ()=>{
            gl.glBindTexture(GL.TEXTURE_2D, 1);
            return gl.glGetTexImage(GL.TEXTURE_2D, 0, ...RGBA);
        };
    },
    'a level\'s blocks': gl=>{
        gl.glBindTexture(GL.TEXTURE_2D, 2);
        gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, DXT5, 16, 16, 0, 256, pattern(256, 7));
        return ()=>{
            gl.glBindTexture(GL.TEXTURE_2D, 2);
            return gl.glGetCompressedTexImageARB(GL.TEXTURE_2D, 0);
        };
    },
    'a level written in part': gl=>{
        gl.glBindTexture(GL.TEXTURE_2D, 3);
        gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, DXT5, 16, 16, 0, 256, pattern(256, 9));
        gl.glTexSubImage2D(GL.TEXTURE_2D, 0, 4, 4, 4, 4, ...RGBA, pattern(64, 3));
        return ()=>{
            gl.glBindTexture(GL.TEXTURE_2D, 3);
            return gl.glGetTexImage(GL.TEXTURE_2D, 0, ...RGBA);
        };
    },
    'a rectangle of blocks that waits for its upload': async gl=>{
        gl.glBindTexture(GL.TEXTURE_2D, 5);
        gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, DXT5, 16, 16, 0, 256, pattern(256, 21));
        // Read, the level is the device's alone.
        await gl.glGetTexImage(GL.TEXTURE_2D, 0, ...RGBA);
        gl.glCompressedTexSubImage2DARB(GL.TEXTURE_2D, 0, 4, 4, 4, 4, DXT5, 16, pattern(16, 23));
        return ()=>{
            gl.glBindTexture(GL.TEXTURE_2D, 5);
            return gl.glGetTexImage(GL.TEXTURE_2D, 0, ...RGBA);
        };
    },
    'a buffer object': gl=>{
        gl.glBindBufferARB(GL.ARRAY_BUFFER, 1);
        gl.glBufferDataARB(GL.ARRAY_BUFFER, 4000, pattern(4000, 11), GL.STATIC_DRAW);
        return ()=>{
            gl.glBindBufferARB(GL.ARRAY_BUFFER, 1);
            return gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 0, 4000);
        };
    },
    'a buffer object made again in its room': gl=>{
        gl.glBindBufferARB(GL.ARRAY_BUFFER, 2);
        gl.glBufferDataARB(GL.ARRAY_BUFFER, 3600, pattern(3600, 13), GL.STATIC_DRAW);
        gl.glBufferDataARB(GL.ARRAY_BUFFER, 4000, pattern(4000, 17), GL.STATIC_DRAW);
        return ()=>{
            gl.glBindBufferARB(GL.ARRAY_BUFFER, 2);
            return gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 0, 4000);
        };
    },
    'a program\'s uniforms': gl=>{
        const program = gl.glCreateProgram();
        for (const [kind, text] of [[GL.VERTEX_SHADER, VERTEX], [GL.FRAGMENT_SHADER, FRAGMENT]])
        {
            const shader = gl.glCreateShader(kind);
            gl.glShaderSource(shader, [text]);
            gl.glCompileShader(shader);
            gl.glAttachShader(program, shader);
        }
        gl.glLinkProgram(program);
        gl.glUseProgram(program);
        const at = gl.glGetUniformLocation(program, 'c');
        gl.uniform(at, 1, [1, 2, 3, 4], 'f', 4);
        gl.glUseProgram(0);
        return ()=>[...gl.getUniform(program, at).values];
    },
    'a display list\'s bytes': gl=>{
        gl.glNewList(1, GL.COMPILE);
        gl.glBindTexture(GL.TEXTURE_2D, 4);
        gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 16, 16, 0, ...RGBA, pattern(1024, 19));
        gl.glEndList();
        return ()=>{
            gl.glCallList(1);
            return gl.glGetTexImage(GL.TEXTURE_2D, 0, ...RGBA);
        };
    },
    'a primitive in immediate mode': gl=>{
        gl.glBegin(GL.TRIANGLES);
        for (let k = 0; k < 300; k++)
        {
            gl.glVertex2f(k % 7 - 3, k % 5 - 2);
        }
        gl.glEnd();
        return ()=>null;
    },
    'a draw\'s indices in a buffer object': gl=>{
        gl.glEnableClientState(GL.VERTEX_ARRAY);
        gl.glBindBufferARB(GL.ARRAY_BUFFER, 1);
        gl.glVertexPointer(2, GL.FLOAT, 0, 0);
        gl.glBindBufferARB(GL.ELEMENT_ARRAY_BUFFER, 3);
        gl.glBufferDataARB(GL.ELEMENT_ARRAY_BUFFER, 12, Uint8Array.from([0, 0, 1, 0, 2, 0, 2, 0,
            1, 0, 3, 0]), GL.STATIC_DRAW);
        gl.glDrawElements(GL.TRIANGLES, 6, GL.UNSIGNED_SHORT, 0);
        gl.glDisableClientState(GL.VERTEX_ARRAY);
        return ()=>null;
    },
    // Last: a draw or a read after it has the device take it.
    'a level given empty and filled': gl=>{
        gl.glBindTexture(GL.TEXTURE_2D, 6);
        gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 16, 16, 0, ...RGBA, null);
        gl.glTexSubImage2D(GL.TEXTURE_2D, 0, 4, 4, 4, 4, ...RGBA, pattern(64, 27));
        return ()=>null;
    },
};

/** What lies in the run by itself, moved as frames are shown.
 * @type {typeof OWNERS} */
const PLACED = {
    'the matrices': gl=>{
        gl.glMatrixMode(GL.MODELVIEW);
        gl.glLoadMatrixf(Float32Array.from({ length: 16 }, (_, k)=>k + 1));
        gl.glPushMatrix();
        gl.glLoadIdentity();
        gl.glBegin(GL.TRIANGLES);
        [[0, 0], [1, 0], [0, 1]].forEach(([x, y])=>gl.glVertex2f(x, y));
        gl.glEnd();
        return ()=>{
            const now = [...gl.glGetFloatv(GL.MODELVIEW_MATRIX)];
            gl.glPopMatrix();
            const saved = [...gl.glGetFloatv(GL.MODELVIEW_MATRIX)];
            gl.glPushMatrix();
            gl.glLoadIdentity();
            return [now, saved];
        };
    },
};

/**
 * @param {import('node:test').TestContext} t @param {typeof OWNERS} owners
 * @param {number} swaps  frames shown once the memory stands
 * @param {number} grows  the pages the memory grows by after each step
 * @param {boolean} processor  whether the context draws on the processor, its levels all kept
 */
const walk = async(t, owners, swaps, grows, processor)=>{
    // Bare, with nothing of the cache's keeping views on it.
    const memory = new WebAssembly.Memory({ initial: 128, maximum: 1024, shared: true });
    // The first buffer of a doubling is Cellar's to keep, and what lies in it shares it: all here
    // lies past it.
    let next = bufferReaching(memory, 1).byteLength;
    memory.grow(8);
    const place = (/** @type {number} */ bytes)=>{
        const at = next;
        next += Math.ceil(bytes / 512) * 512;
        return at;
    };
    const scratches = createScratches((_key, length)=>{
        const at = place(length);
        return { bytes: new Uint8Array(memory.buffer, at, length), release: ()=>{}, memory };
    });
    const fake = createFakeDevice({ features: ['texture-compression-bc'], quiet: true });
    const backend = createBackend({ scratches: testScratch, device: fake.device,
        queue: fake.queue, presentTo: ()=>{} });
    const root = createOpenglRoot(/** @type {any} */ ({ run: { memory, place, give: ()=>{} },
        holds: scratches.hold, guest: portOver(new Uint8Array(0x10000)),
        backend: ()=>backend, createRenderer: createGpuRenderer, compressedTextures: true,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) }));
    const gl = /** @type {any} */ (root.CreateContext({ processor }));
    gl.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    if (owners !== PLACED)
    {
        // The matrices placed first, on a buffer no owner's step is told by.
        gl.glLoadIdentity();
        memory.grow(grows);
    }
    /** @type {[string, WeakRef<object>][]} */
    const before = [];
    /** @type {[string, () => any][]} */
    const kept = [];
    for (const [owner, step] of Object.entries(owners))
    {
        kept.push([owner, await step(gl)]);
        before.push([owner, new WeakRef(memory.buffer)]);
        memory.grow(grows);
    }
    // As any reader of the run does: Cellar keeps the one it answered last.
    bufferReaching(memory, memory.buffer.byteLength);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    const settle = async()=>{
        for (let swap = 0; swap < swaps; swap++)
        {
            root.Swap(gl);
        }
        await new Promise(done=>setTimeout(done));
        t.mock.timers.tick(2 * RENEW_MS);
        for (let turn = 0; turn < 3; turn++)
        {
            await new Promise(done=>setTimeout(done));
            collect();
        }
    };
    await settle();
    const alive = before.filter(([, buffer])=>buffer.deref()).map(([owner])=>owner);
    const roomsOf = ()=>{
        const { byName } = scratches.figures();
        return ['gl/blocks', 'gl/buffer', 'gl/rgba'].map(name=>byName[name]?.held ?? 0);
    };
    // Never given to the device, it goes with its texture.
    const rooms = [roomsOf()];
    gl.glDeleteTextures([6]);
    rooms.push(roomsOf());
    /** @type {[string, string][]} */
    const answers = [];
    for (const [owner, answer] of kept)
    {
        answers.push([owner, JSON.stringify(await answer())]);
    }
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    gl.glDeleteTextures([1, 2, 3, 4, 5]);
    gl.glDeleteBuffersARB([1, 2, 3]);
    // The one room S3TC is decoded in stays the context's.
    rooms.push(roomsOf());
    root.close();
    scratches.releaseAll();
    return { alive, answers, rooms };
};

/**
 * @param {import('node:test').TestContext} t @param {typeof OWNERS} owners
 * @param {number} swaps @param {boolean} [processor]
 */
const check = async(t, owners, swaps, processor = false)=>{
    t.mock.timers.enable({ apis: ['setInterval'] });
    const { alive, ...grown } = await walk(t, owners, swaps, 8, processor);
    assert.deepEqual(alive, []);
    const { answers, rooms } = await walk(t, owners, swaps, 0, processor);
    assert.deepEqual(grown, { answers, rooms });
    if (owners === OWNERS && !processor)
    {
        const texels = rooms.map(held=>held[2]);
        assert.deepEqual(texels.map(held=>held - texels[2]), [1, 0, 0], 'a level in a room');
    }
};

test('nothing a context keeps in rooms hangs on a buffer the memory had before it grew, its'
    + ' bytes as they were', t=>check(t, OWNERS, 0));

test('nor one that draws on the processor', t=>check(t, OWNERS, 0, true));

test('nor do its matrices, once two looks of the frames shown found the memory standing',
    t=>check(t, PLACED, 130));

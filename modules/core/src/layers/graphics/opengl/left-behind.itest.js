/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program made and deleted leaves nothing behind, on the side of the program and on the
 * side that draws, as a gate: objects of each kind are made, filled, drawn with and deleted, a
 * hundred and then ten thousand, and whole contexts with their objects; after both there is as
 * much in every `Map` and `Set` the engine made, as many rooms of the cache and of the program's
 * memory taken, as many live objects of the device's, and as large a heap. The maps are found by
 * where they were made: none has to be named here to be held to it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { queryObjects } from 'node:v8';

/** All the garbage there is, which a `gc()` leaves tens of megabytes of here. */
const collect = ()=>void queryObjects(WeakRef, { format: 'count' });

/** Every map and set made since, with where. @type {{ ref: WeakRef<any>, at: string }[]} */
let made = [];
for (const name of /** @type {const} */ (['Map', 'Set']))
{
    const Plain = /** @type {any} */ (globalThis[name]);
    const Counted = class extends Plain {
        /** @param {any[]} from */
        constructor(...from){
            super(...from);
            const line = /** @type {string} */ (new Error().stack).split('\n').slice(1)
                .find(one=>!one.includes('left-behind.itest.js')) ?? '';
            made.push({ ref: new WeakRef(this),
                at: line.replace(/^.*\/src\/|\)?$/g, '').trim() });
        }
    };
    Object.defineProperty(Counted, 'name', { value: name });
    /** @type {any} */ (globalThis)[name] = Counted;
}

// After the maps are counted, so that a module's own are too.
const { GL } = await import('./constants.js');
const { HDC, begin, side } = await import('./two-sides.fixture.js');
const { generationOf } = await import('../webgpu/internal/object-cache.js');
const { glRun } = await import('./run.fixture.js');

/** @typedef {import('./two-sides.fixture.js').Side} Side */

const DATA = 0x1000;
const NAMES = 0x7000;
const TEXT = 0x9000;
const VERTEX_SHADER = 'void main(){ gl_Position = gl_Vertex; }';
const FRAGMENT_SHADER = 'void main(){ gl_FragColor = vec4(1.0); }';
const ASSEMBLED = '!!ARBfp1.0\nMOV result.color, fragment.color;\nEND';

/** @param {Side} on @param {string} text */
const textAt = (on, text)=>{
    on.write(TEXT, new TextEncoder().encode(`${text}\0`));
    on.write(TEXT - 16, new Uint8Array(Uint32Array.of(TEXT).buffer));
    return TEXT - 16;
};
/** @param {Side} on */
const nameAt = on=>new DataView(Uint8Array.from(on.read(NAMES, 4)).buffer).getUint32(0, true);
/** @param {Side} on @param {string} kind */
const generated = async(on, kind)=>{
    await on.gl(`glGen${kind}`, 1, NAMES);
    return nameAt(on);
};
/** @param {Side} on */
const drawn = on=>on.gl('glDrawArrays', GL.TRIANGLES, 0, 3);

/**
 * One object of a kind made, filled, used and deleted.
 *
 * @type {Record<string, (on: Side) => Promise<any>>}
 */
const KINDS = {
    buffer: async on=>{
        const name = await generated(on, 'BuffersARB');
        await on.gl('glBindBufferARB', GL.ARRAY_BUFFER, name);
        await on.gl('glBufferDataARB', GL.ARRAY_BUFFER, 360, DATA, GL.STATIC_DRAW);
        await on.gl('glEnableClientState', GL.VERTEX_ARRAY);
        await on.gl('glVertexPointer', 3, GL.FLOAT, 0, 0);
        await drawn(on);
        await on.gl('glDeleteBuffersARB', 1, NAMES);
        await on.gl('glDisableClientState', GL.VERTEX_ARRAY);
    },
    'index buffer': async on=>{
        const name = await generated(on, 'BuffersARB');
        await on.gl('glBindBufferARB', GL.ELEMENT_ARRAY_BUFFER, name);
        await on.gl('glBufferDataARB', GL.ELEMENT_ARRAY_BUFFER, 12, 0, GL.STATIC_DRAW);
        await on.gl('glEnableClientState', GL.VERTEX_ARRAY);
        await on.gl('glVertexPointer', 3, GL.FLOAT, 0, 0x8000);
        await on.gl('glDrawElements', GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 0);
        await on.gl('glDeleteBuffersARB', 1, NAMES);
        await on.gl('glDisableClientState', GL.VERTEX_ARRAY);
    },
    'mapped buffer': async on=>{
        const name = await generated(on, 'BuffersARB');
        await on.gl('glBindBufferARB', GL.ARRAY_BUFFER, name);
        await on.gl('glBufferDataARB', GL.ARRAY_BUFFER, 64, DATA, GL.STATIC_DRAW);
        await on.gl('glMapBufferARB', GL.ARRAY_BUFFER, GL.READ_WRITE);
        await on.gl('glDeleteBuffersARB', 1, NAMES);
    },
    texture: async on=>{
        const name = await generated(on, 'Textures');
        await on.gl('glBindTexture', GL.TEXTURE_2D, name);
        await on.gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        await on.gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 8, 8, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, DATA);
        await on.gl('glEnable', GL.TEXTURE_2D);
        await on.gl('glBegin', GL.TRIANGLES);
        for (let k = 0; k < 3; k++)
        {
            await on.gl('glVertex2i', k & 1, k >> 1);
        }
        await on.gl('glEnd');
        await on.gl('glDeleteTextures', 1, NAMES);
        await on.gl('glDisable', GL.TEXTURE_2D);
    },
    'texture never drawn': async on=>{
        const name = await generated(on, 'Textures');
        await on.gl('glBindTexture', GL.TEXTURE_2D, name);
        await on.gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 8, 8, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, DATA);
        await on.gl('glDeleteTextures', 1, NAMES);
    },
    'texture drawn into': async on=>{
        const name = await generated(on, 'Textures');
        await on.gl('glBindTexture', GL.TEXTURE_2D, name);
        await on.gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 8, 8, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, 0);
        const framebuffer = await generated(on, 'Framebuffers');
        await on.gl('glBindFramebuffer', GL.FRAMEBUFFER, framebuffer);
        await on.gl('glFramebufferTexture2D', GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0,
            GL.TEXTURE_2D, name, 0);
        await on.gl('glClear', GL.COLOR_BUFFER_BIT);
        await on.gl('glDeleteFramebuffers', 1, NAMES);
        on.write(NAMES, new Uint8Array(Uint32Array.of(name).buffer));
        await on.gl('glDeleteTextures', 1, NAMES);
    },
    renderbuffer: async on=>{
        const name = await generated(on, 'Renderbuffers');
        await on.gl('glBindRenderbuffer', GL.RENDERBUFFER, name);
        await on.gl('glRenderbufferStorage', GL.RENDERBUFFER, GL.RGBA8, 8, 8);
        await on.gl('glDeleteRenderbuffers', 1, NAMES);
    },
    'display list': async on=>{
        const name = await on.gl('glGenLists', 1);
        await on.gl('glNewList', name, GL.COMPILE);
        await on.gl('glColor3f', 0, 0, 0);
        await on.gl('glEndList');
        await on.gl('glCallList', name);
        await on.gl('glDeleteLists', name, 1);
    },
    sampler: async on=>{
        const name = await generated(on, 'Samplers');
        await on.gl('glBindSampler', 0, name);
        await on.gl('glSamplerParameteri', name, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
        await on.gl('glDeleteSamplers', 1, NAMES);
    },
    'assembled program': async on=>{
        const name = await generated(on, 'ProgramsARB');
        await on.gl('glBindProgramARB', GL.FRAGMENT_PROGRAM_ARB, name);
        textAt(on, ASSEMBLED);
        await on.gl('glProgramStringARB', GL.FRAGMENT_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
            ASSEMBLED.length, TEXT);
        await on.gl('glEnable', GL.FRAGMENT_PROGRAM_ARB);
        await drawn(on);
        await on.gl('glDisable', GL.FRAGMENT_PROGRAM_ARB);
        await on.gl('glDeleteProgramsARB', 1, NAMES);
    },
    'GLSL program': async on=>{
        const program = await on.gl('glCreateProgram');
        for (const [kind, text] of /** @type {[number, string][]} */ ([
            [0x8b31, VERTEX_SHADER], [0x8b30, FRAGMENT_SHADER]]))
        {
            const shader = await on.gl('glCreateShader', kind);
            await on.gl('glShaderSource', shader, 1, textAt(on, text), 0);
            await on.gl('glCompileShader', shader);
            await on.gl('glAttachShader', program, shader);
            await on.gl('glDeleteShader', shader);
        }
        await on.gl('glLinkProgram', program);
        await on.gl('glUseProgram', program);
        await drawn(on);
        await on.gl('glUseProgram', 0);
        await on.gl('glDeleteProgram', program);
    },
    query: async on=>{
        const name = await generated(on, 'Queries');
        await on.gl('glBeginQuery', 0x8914, name);
        await drawn(on);
        await on.gl('glEndQuery', 0x8914);
        await on.gl('glDeleteQueries', 1, NAMES);
    },
    'vertex array object': async on=>{
        const name = await generated(on, 'VertexArrays');
        await on.gl('glBindVertexArray', name);
        await on.gl('glVertexPointer', 3, GL.FLOAT, 0, 0x8000);
        await on.gl('glDeleteVertexArrays', 1, NAMES);
    },
    'a context with objects not deleted': async on=>{
        const first = await on.gl('wglGetCurrentContext');
        const context = await on.gl('wglCreateContext', HDC);
        await on.gl('wglMakeCurrent', HDC, context);
        await on.gl('glBindBufferARB', GL.ARRAY_BUFFER, await generated(on, 'BuffersARB'));
        await on.gl('glBufferDataARB', GL.ARRAY_BUFFER, 360, DATA, GL.STATIC_DRAW);
        await on.gl('glEnableClientState', GL.VERTEX_ARRAY);
        await on.gl('glVertexPointer', 3, GL.FLOAT, 0, 0);
        await on.gl('glBindTexture', GL.TEXTURE_2D, await generated(on, 'Textures'));
        await on.gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        await on.gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 8, 8, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, DATA);
        await on.gl('glEnable', GL.TEXTURE_2D);
        await drawn(on);
        await generated(on, 'Samplers');
        await on.gl('glNewList', await on.gl('glGenLists', 1), GL.COMPILE);
        await on.gl('glColor3f', 0, 0, 0);
        await on.gl('glEndList');
        await on.gl('wglMakeCurrent', HDC, first);
        await on.gl('wglDeleteContext', context);
    },
    sync: async on=>on.gl('glDeleteSync', await on.gl('glFenceSync', 0x9117, 0)),
};

/**
 * How many of each are made before the count, and a third of it after: past what the caches of
 * what was made may hold - eight thousand groups of the device's (`object-cache.js`), a
 * thousand idle names of the run's cache - so that more is more kept and nothing filling up.
 */
const MANY = new Map([['texture', 9000], ['buffer', 9000], ['GLSL program', 1500],
    ['a context with objects not deleted', 150]]);
const OTHERS = 1500;
/** Entries more in the maps one place makes, of thousands made. */
const MOST_MORE = 100;
/**
 * What is kept on purpose up to a number, and swings below it: held to what it may come to and
 * not to what it grew by. The device's groups of bindings, two generations in each of two lists
 * of the two devices the tests here make; and the names let go of in the run's cache, a
 * thousand in each of its tables.
 */
const BOUNDED = [
    { at: /webgpu\/internal\/object-cache\.js/, most: 8 * generationOf('bind group') },
    { at: /system\/names-held\.js/, most: 4 * 1024 }];
/** @param {string} at @param {number} size @param {number} more */
const tooMany = (at, size, more)=>{
    const known = BOUNDED.find(one=>one.at.test(at));
    return known ? size > known.most : more > MOST_MORE;
};
/**
 * Bytes of the heap each, of all kinds together: up to 45 seen, code still being compiled among
 * them. What a kind leaves in small shows in the maps.
 */
const MOST_EACH = 80;

/** @param {Side} on @param {number} share @param {string[]} kinds */
const makeAll = async(on, share, kinds)=>{
    let count = 0;
    for (const kind of kinds)
    {
        const one = KINDS[kind];
        for (let k = 0; k < (MANY.get(kind) ?? OTHERS) * share; k++)
        {
            await one(on);
            count++;
            if (count % 16 === 0)
            {
                await on.gl('wglSwapBuffers', HDC);
                on.gpu.finish();
                await turn();
            }
        }
        assert.equal(await on.gl('glGetError'), GL.NO_ERROR, kind);
    }
    return count;
};

/** How much of everything there is now. @param {Side} on */
const leftNow = async on=>{
    await on.gl('wglSwapBuffers', HDC);
    for (let k = 0; k < 20; k++)
    {
        on.gpu.finish();
        await turn();
    }
    // What a turn let go of through a weak reference goes at a collection after it.
    for (let k = 0; k < 2; k++)
    {
        collect();
        await turn();
    }
    /** @type {Record<string, number>} */
    const entries = {};
    made = made.filter(({ ref, at })=>{
        const map = ref.deref();
        if (map !== undefined)
        {
            entries[at] = (entries[at] ?? 0) + map.size;
        }
        return map !== undefined;
    });
    // The count's own records of what is gone.
    await turn();
    collect();
    return { entries, heap: process.memoryUsage().heapUsed,
        rooms: on.held.size, roomsThere: on.heldThere.size, taken: on.taken(),
        pages: glRun.figures().pages.free };
};

for (const remote of [false, true])
{
    test(`what a program made and deleted leaves nothing behind, drawn ${remote ? 'by a twin'
        : 'here'}`, { timeout: 300_000 }, async t=>{
        const on = await side(remote);
        try
        {
            await begin(on);
            const kinds = Object.keys(KINDS);
            await makeAll(on, 1, kinds);
            const before = await leftNow(on);
            // A texture drawn with is in groups of the device's, whose number swings by
            // megabytes: the heap is weighed without.
            for (const some of [kinds.filter(kind=>kind !== 'texture'), ['texture']])
            {
                const count = await makeAll(on, 1 / 3, some);
                const { entries, heap, ...rooms } = await leftNow(on);
                const grown = Object.entries(entries).map(([at, size])=>
                    /** @type {[string, number]} */ ([at, size - (before.entries[at] ?? 0)]));
                const each = (heap - before.heap) / count;
                t.diagnostic(`${count} made: heap ${each.toFixed(1)} bytes each; ${grown.length}`
                    + ' places that make maps, the most more in one '
                    + `${Math.max(...grown.map(([, more])=>more))}`);
                assert.deepEqual(grown.filter(([at, more])=>tooMany(at, entries[at], more)), []);
                assert.deepEqual(rooms, { rooms: before.rooms, roomsThere: before.roomsThere,
                    taken: before.taken, pages: before.pages });
                assert.ok(some.length === 1 || each < MOST_EACH, `${each} bytes of the heap each`);
            }
        }
        finally
        {
            on.end();
        }
    });
}

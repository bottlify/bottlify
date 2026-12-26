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

import { grown, leftNow } from '../../../system/left-behind.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { GL } from './constants.js';
import { TESS } from './context-tessellation.js';
import { HDC, VERTICES, begin, side } from './two-sides.fixture.js';
import { generationOf } from '../webgpu/internal/object-cache.js';
import { glRun } from './run.fixture.js';

/** @typedef {import('./two-sides.fixture.js').Side} Side */

const DATA = 0x1000;
const NAMES = 0x7000;
const TEXT = 0x9000;
/** Each program's text is one no other had, and as long as a game's. */
let texts = 0;
const LONG = `// ${'as a game writes them '.repeat(20)}\n`;
const vertexText = ()=>`${LONG}// ${++texts}\nvoid main(){ gl_Position = gl_Vertex; }`;
const fragmentText = ()=>`${LONG}void main(){ gl_FragColor = vec4(${++texts}.0); }`;
const assembledText = ()=>`!!ARBfp1.0\n# ${LONG}ADD result.color, fragment.color, {${
    ++texts}};\nEND`;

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
/** Drawn out of the program's memory: with no array enabled nothing is. @param {Side} on @param {number} [mode] */
const drawnFromMemory = async(on, mode = GL.TRIANGLES)=>{
    await on.gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);
    await on.gl('glEnableClientState', GL.VERTEX_ARRAY);
    await on.gl('glVertexPointer', 3, GL.FLOAT, 0, VERTICES);
    await on.gl('glDrawArrays', mode, 0, 3);
    await on.gl('glDisableClientState', GL.VERTEX_ARRAY);
};
/** Drawn whatever arrays are enabled. @param {Side} on */
const triangle = async on=>{
    await on.gl('glBegin', GL.TRIANGLES);
    for (let k = 0; k < 3; k++)
    {
        await on.gl('glVertex2i', k & 1, k >> 1);
    }
    await on.gl('glEnd');
};
/**
 * @param {Side} on @param {number} program
 * @param {{ captured?: string[], stages?: [number, string][] }} [how]
 */
const linked = async(on, program, how = {})=>{
    const { captured = [], stages = [[GL.VERTEX_SHADER, vertexText()],
        [GL.FRAGMENT_SHADER, fragmentText()]] } = how;
    const shaders = [];
    for (const [kind, text] of stages)
    {
        const shader = await on.gl('glCreateShader', kind);
        await on.gl('glShaderSource', shader, 1, textAt(on, text), 0);
        await on.gl('glCompileShader', shader);
        await on.gl('glAttachShader', program, shader);
        shaders.push(shader);
    }
    for (const name of captured)
    {
        await on.gl('glTransformFeedbackVaryings', program, 1, textAt(on, name),
            GL.INTERLEAVED_ATTRIBS);
    }
    await on.gl('glLinkProgram', program);
    for (const shader of shaders)
    {
        await on.gl('glDetachShader', program, shader);
        await on.gl('glDeleteShader', shader);
    }
};
/** @param {Side} on @param {string} text */
const assembled = async(on, text)=>{
    textAt(on, text);
    await on.gl('glProgramStringARB', GL.FRAGMENT_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
        text.length, TEXT);
    await on.gl('glEnable', GL.FRAGMENT_PROGRAM_ARB);
    await triangle(on);
    await on.gl('glDisable', GL.FRAGMENT_PROGRAM_ARB);
};
/** A context of its own current on `hdc` for a triangle, then deleted. @param {Side} on @param {number} hdc */
const drawnOn = async(on, hdc)=>{
    const first = await on.gl('wglGetCurrentContext');
    const context = await on.gl('wglCreateContext', hdc);
    assert.equal(await on.gl('wglMakeCurrent', hdc, context), 1);
    await triangle(on);
    await on.gl('wglSwapBuffers', hdc);
    assert.equal(await on.gl('wglMakeCurrent', HDC, first), 1);
    assert.equal(await on.gl('wglDeleteContext', context), 1);
};
/** The programs whose text is given again, one a side. @type {WeakMap<Side, [number, number]>} */
const givenAgain = new WeakMap();
let window = 0xa000;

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
        await assembled(on, assembledText());
        await on.gl('glDeleteProgramsARB', 1, NAMES);
    },
    'GLSL program': async on=>{
        const program = await on.gl('glCreateProgram');
        await linked(on, program);
        await on.gl('glUseProgram', program);
        await triangle(on);
        await on.gl('glUseProgram', 0);
        await on.gl('glDeleteProgram', program);
    },
    query: async on=>{
        const name = await generated(on, 'Queries');
        await on.gl('glBeginQuery', 0x8914, name);
        await drawnFromMemory(on);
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
    'a program\'s text given again': async on=>{
        if (!givenAgain.has(on))
        {
            givenAgain.set(on, [await generated(on, 'ProgramsARB'),
                await on.gl('glCreateProgram')]);
        }
        const [assembly, program] = /** @type {[number, number]} */ (givenAgain.get(on));
        await on.gl('glBindProgramARB', GL.FRAGMENT_PROGRAM_ARB, assembly);
        await assembled(on, assembledText());
        await on.gl('glBindProgramARB', GL.FRAGMENT_PROGRAM_ARB, 0);
        await linked(on, program);
        await on.gl('glUseProgram', program);
        await triangle(on);
        await on.gl('glUseProgram', 0);
    },
    'programs of one stage in a pipeline': async on=>{
        const pipeline = await generated(on, 'ProgramPipelines');
        const programs = [];
        for (const [kind, stage, text] of /** @type {[number, number, string][]} */ ([
            [GL.VERTEX_SHADER, 1, `out gl_PerVertex { vec4 gl_Position; };\n${vertexText()}`
                .replace('gl_Vertex', 'vec4(gl_VertexID)')],
            [GL.FRAGMENT_SHADER, 2, `out vec4 colour;\n${fragmentText()}`
                .replace('gl_FragColor', 'colour')]]))
        {
            const program = await on.gl('glCreateShaderProgramv', kind, 1,
                textAt(on, `#version 410 core\n${text}`));
            await on.gl('glUseProgramStages', pipeline, stage, program);
            programs.push(program);
        }
        await on.gl('glBindProgramPipeline', pipeline);
        await drawnFromMemory(on);
        await on.gl('glBindProgramPipeline', 0);
        on.write(NAMES, new Uint8Array(Uint32Array.of(pipeline).buffer));
        await on.gl('glDeleteProgramPipelines', 1, NAMES);
        for (const program of programs)
        {
            await on.gl('glDeleteProgram', program);
        }
    },
    'transform feedback': async on=>{
        const program = await on.gl('glCreateProgram');
        await linked(on, program, { captured: ['gl_Position'] });
        const buffer = await generated(on, 'BuffersARB');
        await on.gl('glBindBufferBase', GL.TRANSFORM_FEEDBACK_BUFFER, 0, buffer);
        await on.gl('glBufferDataARB', GL.TRANSFORM_FEEDBACK_BUFFER, 64, 0, GL.STATIC_DRAW);
        await on.gl('glUseProgram', program);
        await on.gl('glBeginTransformFeedback', GL.TRIANGLES);
        await triangle(on);
        await on.gl('glEndTransformFeedback');
        await on.gl('glUseProgram', 0);
        await on.gl('glDeleteProgram', program);
        await on.gl('glDeleteBuffersARB', 1, NAMES);
    },
    'tessellation program': async on=>{
        const program = await on.gl('glCreateProgram');
        const core = (/** @type {string} */ text)=>`#version 410 core\n// ${++texts}\n${text}`;
        await linked(on, program, { stages: [
            [GL.VERTEX_SHADER, core('void main(){ gl_Position = vec4(gl_VertexID); }')],
            [TESS.TESS_CONTROL_SHADER, core(`layout(vertices = 3) out; void main(){
                gl_out[gl_InvocationID].gl_Position = gl_in[gl_InvocationID].gl_Position;
                gl_TessLevelOuter[0] = 1.0; gl_TessLevelOuter[1] = 1.0;
                gl_TessLevelOuter[2] = 1.0; gl_TessLevelInner[0] = 1.0; }`)],
            [TESS.TESS_EVALUATION_SHADER, core(`layout(triangles) in; void main(){
                gl_Position = gl_TessCoord.x * gl_in[0].gl_Position; }`)],
            [GL.FRAGMENT_SHADER, core('out vec4 c; void main(){ c = vec4(1.0); }')]] });
        await on.gl('glUseProgram', program);
        await on.gl('glPatchParameteri', TESS.PATCH_VERTICES, 3);
        await drawnFromMemory(on, TESS.PATCHES);
        await on.gl('glUseProgram', 0);
        await on.gl('glDeleteProgram', program);
    },
    'compute program': async on=>{
        const program = await on.gl('glCreateProgram');
        await linked(on, program, { stages: [[0x91b9, `#version 430
            layout(local_size_x = 1) in; layout(std430, binding = 0) buffer B { uint b[]; };
            void main(){ b[0] = ${++texts}u; }`]] });
        const buffer = await generated(on, 'BuffersARB');
        await on.gl('glBindBufferBase', 0x90d2, 0, buffer);
        await on.gl('glBufferDataARB', 0x90d2, 64, 0, GL.STATIC_DRAW);
        await on.gl('glUseProgram', program);
        await on.gl('glDispatchCompute', 1, 1, 1);
        await on.gl('glUseProgram', 0);
        await on.gl('glDeleteProgram', program);
        await on.gl('glDeleteBuffersARB', 1, NAMES);
    },
    window: async on=>{
        const hdc = ++window;
        assert.equal(await on.gl('wglSetPixelFormat', hdc, 9, 0), 1);
        await drawnOn(on, hdc);
        on.destroyed.add(hdc);
    },
    pbuffer: async on=>{
        const pbuffer = await on.gl('wglCreatePbufferARB', HDC, 9, 16, 16, 0);
        const hdc = await on.gl('wglGetPbufferDCARB', pbuffer);
        await drawnOn(on, hdc);
        assert.equal(await on.gl('wglReleasePbufferDCARB', pbuffer, hdc), 1);
        assert.equal(await on.gl('wglDestroyPbufferARB', pbuffer), 1);
    },
    'a context of a thread that ended': async on=>{
        const context = await on.gl('wglCreateContext', HDC);
        const { thread } = on.calling;
        on.calling.thread = ++window;
        assert.equal(await on.gl('wglMakeCurrent', HDC, context), 1);
        await triangle(on);
        on.threadEnds(on.calling.thread);
        on.calling.thread = thread;
        assert.equal(await on.gl('wglDeleteContext', context), 1);
    },
    sync: async on=>on.gl('glDeleteSync', await on.gl('glFenceSync', 0x9117, 0)),
};

/**
 * How many of each are made before the count, and a third of it after: past what the caches of
 * what was made may hold - eight thousand groups of the device's (`object-cache.js`), a
 * thousand idle names of the run's cache - so that more is more kept and nothing filling up.
 */
const PROGRAMS = ['assembled program', 'GLSL program', 'a program\'s text given again',
    'programs of one stage in a pipeline', 'transform feedback', 'tessellation program',
    'compute program'];
const MANY = new Map([['texture', 9000], ['buffer', 9000],
    ...PROGRAMS.map(kind=>/** @type {[string, number]} */ ([kind, 600])),
    ...['a context with objects not deleted', 'window', 'pbuffer',
        'a context of a thread that ended'].map(kind=>
        /** @type {[string, number]} */ ([kind, 150]))]);
const OTHERS = 1500;
/** Those no draw uses: any other that draws nothing reaches none of what a draw keeps. */
const NOT_DRAWN = new Set(['mapped buffer', 'texture never drawn', 'texture drawn into',
    'renderbuffer', 'display list', 'sampler', 'compute program', 'vertex array object', 'sync']);
/** Entries more in the maps one place makes, of thousands made. */
const MOST_MORE = 100;
/**
 * What is kept on purpose up to a number, and swings below it: held to what it may come to and
 * not to what it grew by. The device's groups of bindings, two generations in each of two lists
 * of the two devices the tests here make, and its pipelines; the numbers of what is destroyed till
 * the groups that name it are looked for; the names let go of in the run's
 * cache, a thousand in each of its tables, and four thousand of what a reader of Cellar's ended;
 * what draws' states came to, two thousand a table; and the modules and the checked shaders of
 * the pipelines kept.
 */
const BOUNDED = [
    { at: /webgpu\/internal\/object-cache\.js/,
        most: 8 * generationOf('bind group') + 16 * generationOf('pipeline') },
    { at: /webgpu\/internal\/bindings\.js/, most: generationOf('bind group') / 4 },
    { at: /system\/names-held\.js/, most: 4 * 1024 },
    { at: /^reader\.js/, most: 4 * 4096 },
    { at: /webgpu\/internal\/word-table\.js/, most: 8 * 1024 },
    { at: /webgpu\/internal\/shaders\.js/, most: 8192 },
    { at: /opengl\/glsl-check\.js/, most: 1024 }];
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
        const many = (MANY.get(kind) ?? OTHERS) * share;
        const { draws } = on.gpu.stats;
        for (let k = 0; k < many; k++)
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
        // Asked in the first round, a long one: the twin has draws of the last to play still.
        assert.ok(share < 1 || NOT_DRAWN.has(kind) || on.gpu.stats.draws - draws > many / 4,
            `${on.gpu.stats.draws - draws} draws of ${many} of the kind ${kind}`);
    }
    return count;
};

/** How much of everything there is now. @param {Side} on */
const everythingNow = async on=>{
    await on.gl('wglSwapBuffers', HDC);
    for (let k = 0; k < 20; k++)
    {
        on.gpu.finish();
        // Time and not turns alone: the twin plays what was deleted last when it is woken.
        await new Promise(resolve=>setTimeout(resolve, 2));
    }
    // Counted before the garbage is: a room given back by the collector alone waits minutes for
    // it on a worker in Safari.
    const rooms = { rooms: on.held.size, roomsThere: on.heldThere.size };
    return { ...await leftNow(), ...rooms,
        taken: on.taken(), pages: glRun.figures().pages.free };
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
            const before = await everythingNow(on);
            // A texture drawn with is in groups of the device's and a program in its pipelines,
            // whose number swings by megabytes: the heap is weighed without.
            const swings = ['texture', ...PROGRAMS];
            for (const some of [kinds.filter(kind=>!swings.includes(kind)), swings])
            {
                const count = await makeAll(on, 1 / 3, some);
                const { entries, heap, ...rooms } = await everythingNow(on);
                const more = grown(before.entries, entries, { most: MOST_MORE, bounded: BOUNDED });
                const each = (heap - before.heap) / count;
                t.diagnostic(`${count} made: heap ${each.toFixed(1)} bytes each, the most more in`
                    + ` one place ${more.largest}`);
                assert.deepEqual(more.grown, []);
                assert.deepEqual(rooms, { rooms: before.rooms, roomsThere: before.roomsThere,
                    taken: before.taken, pages: before.pages });
                assert.ok(some === swings || each < MOST_EACH, `${each} bytes of the heap each`);
            }
        }
        finally
        {
            on.end();
        }
    });
}

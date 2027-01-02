/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How many objects of a kind OpenGL in Rust has at once: as many as the memory holds, where a table
 * of a length would end a program that makes many, or what it draws. The kinds that do end are
 * listed, and say so.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';

process.env.BOTTLIFY_GL_MODELS = 'both';
const { begin, side } = await import('./two-sides.fixture.js');

const [NAME, OBJECTS] = [0x3000, 9000];
/** GL_SYNC_GPU_COMMANDS_COMPLETE. */
const SYNC_COMPLETE = 0x9117;

/** What makes one and answers its name. @typedef {(on: any) => Promise<number>} Make */
/** @param {string} call @param {string} [bind] @param {...number} target @returns {Make} */
const made = (call, bind, ...target)=>async on=>{
    await on.gl(call, 1, NAME);
    const name = new Uint32Array(Uint8Array.from(on.read(NAME, 4)).buffer)[0];
    bind && await on.gl(bind, ...target, name);
    return name;
};
/** @type {Readonly<Record<string, Make>>} */
const KINDS = Object.freeze({
    buffers: made('glGenBuffers', 'glBindBuffer', GL.ARRAY_BUFFER),
    'vertex arrays': made('glGenVertexArrays', 'glBindVertexArray'),
    framebuffers: made('glGenFramebuffers', 'glBindFramebuffer', GL.FRAMEBUFFER),
    renderbuffers: made('glGenRenderbuffers', 'glBindRenderbuffer', GL.RENDERBUFFER),
    'ARB programs': made('glGenProgramsARB', 'glBindProgramARB', GL.VERTEX_PROGRAM_ARB),
    samplers: made('glGenSamplers', 'glBindSampler', 0),
    queries: made('glGenQueriesARB'),
    'program pipelines': made('glGenProgramPipelines', 'glBindProgramPipeline'),
    shaders: on=>on.gl('glCreateShader', GL.VERTEX_SHADER),
    programs: on=>on.gl('glCreateProgram'),
    syncs: on=>on.gl('glFenceSync', SYNC_COMPLETE, 0),
    lists: async on=>{
        const name = await on.gl('glGenLists', 1);
        await on.gl('glNewList', name, GL.COMPILE);
        await on.gl('glEndList');
        return name;
    },
});
/** Those with an end, and where: it is said. @type {Readonly<Record<string, [number, Make]>>} */
const ENDED = Object.freeze({
    textures: [8191, made('glGenTextures', 'glBindTexture', GL.TEXTURE_2D)],
    'transform feedback objects': [4095,
        made('glGenTransformFeedbacks', 'glBindTransformFeedback', GL.TRANSFORM_FEEDBACK)],
});

for (const [kind, make] of Object.entries(KINDS))
{
    test(`${OBJECTS} ${kind} at once`, async t=>{
        const on = await side(true);
        t.after(()=>on.end());
        await begin(on);
        const names = new Set();
        for (let k = 0; k < OBJECTS; k++)
        {
            names.add(await make(on));
            k % 64 || await on.settled();
        }
        assert.equal(await on.gl('glGetError'), 0);
        assert.equal(names.size, OBJECTS);
        assert.ok(!names.has(0));
        assert.deepEqual(on.said, []);
    });
}

for (const [kind, [most, make]] of Object.entries(ENDED))
{
    test(`${kind} end at ${most}, which is said`, async t=>{
        const on = await side(true);
        t.after(()=>on.end());
        await begin(on);
        for (let k = 0; k < most; k++)
        {
            await make(on);
            k % 64 || await on.settled();
        }
        assert.equal(await on.gl('glGetError'), 0);
        assert.deepEqual(on.said, []);
        await make(on);
        assert.equal(await on.gl('glGetError'), GL.OUT_OF_MEMORY);
        assert.match(on.said.join(), new RegExp(`${kind} past ${most} at once`));
    });
}

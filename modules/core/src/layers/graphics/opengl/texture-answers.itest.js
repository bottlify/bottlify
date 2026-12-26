/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a draw asks of the textures it samples is kept until some texture changes. The gate:
 * seeded calls of two contexts that share their textures, and all the device is told, all
 * that is said lost or diverged, against the same calls with every kept answer out of date.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { TEX } from './formats.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { Level, TextureMap } from './objects.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { testCache } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { glRun } from './run.fixture.js';

/** A seeded generator of numbers in [0, 1) (mulberry32). @param {number} seed */
const seeded = seed=>()=>{
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const VERTEX = `#version 130
out vec4 at; void main() { at = gl_MultiTexCoord0; gl_Position = gl_Vertex; }`;
/** A shader pair for each kind of sampler, the last of two units at once. */
const FRAGMENTS = [
    'uniform sampler2D s; void main() { c = texture(s, at.xy); }',
    'uniform usampler2D s; void main() { c = vec4(texture(s, at.xy)); }',
    'uniform sampler2DShadow s; void main() { c = vec4(texture(s, at.xyz)); }',
    'uniform samplerCube s; void main() { c = texture(s, at.xyz); }',
    'uniform sampler2D s; uniform sampler2D t;'
        + ' void main() { c = texture(s, at.xy) + texture(t, at.yx); }',
].map(text=>`#version 130\nin vec4 at; out vec4 c; ${text}`);
const ASSEMBLED = `!!ARBfp1.0
TEMP texel;
TEX texel, fragment.texcoord[0], texture[0], 2D;
MOV result.color, texel;
END
`;

/** 2D textures 1 to 4, cube maps 5 and 6, a 2D texture and its view 7 and 8. */
const [FLAT, CUBES, TEXTURES] = [[1, 2, 3, 4, 7, 8], [5, 6], 8];
const DXT1 = GL.COMPRESSED_RGB_S3TC_DXT1_EXT;
/** Uncompressed formats: how they are told, with the bytes of a texel. */
const FORMATS = /** @type {const} */ ([
    [GL.RGBA, GL.RGBA, GL.UNSIGNED_BYTE, 4], [GL.RGBA, GL.RGBA, GL.UNSIGNED_BYTE, 4],
    [TEX.RGBA8UI, TEX.RGBA_INTEGER, GL.UNSIGNED_BYTE, 4],
    [TEX.DEPTH_COMPONENT32F, GL.DEPTH_COMPONENT, GL.FLOAT, 4],
]);

/** @typedef {[number, string, ...any[]]} Step  which context, the call and its arguments */

/**
 * `length` calls that change textures, how they are bound and what is drawn into, and draws.
 *
 * @param {() => number} random @param {number} length
 * @returns {Step[]}
 */
function steps(random, length){
    const pick = (/** @type {readonly any[]} */ list)=>list[Math.floor(random() * list.length)];
    const texels = (/** @type {number} */ size)=>new Uint8Array(size).fill(random() * 256);
    const side = ()=>pick([8, 8, 8, 4, 16]);
    const face = ()=>GL.TEXTURE_CUBE_MAP_POSITIVE_X + pick([0, 1, 2, 3, 4, 5]);
    const bind = ()=>(random() < 0.75 ? ['glBindTexture', GL.TEXTURE_2D, pick(FLAT)]
        : ['glBindTexture', GL.TEXTURE_CUBE_MAP, pick(CUBES)]);
    const image = (/** @type {number} */ target)=>{
        const [internal, format, type, bytes] = pick(FORMATS);
        const [size, level] = pick([[8, 0], [8, 0], [4, 1], [4, 1], [2, 2], [side(), 0]]);
        return ['glTexImage2D', target, level, internal, size, size, 0, format, type,
            texels(size * size * bytes)];
    };
    /** @type {Record<string, () => any[]>} */
    const makers = {
        bind, bindAgain: bind,
        unit: ()=>['glActiveTextureARB', GL.TEXTURE0 + pick([0, 1])],
        image: ()=>image(GL.TEXTURE_2D),
        cubeImage: ()=>image(face()),
        blocks: ()=>pick([['glCompressedTexImage2DARB', GL.TEXTURE_2D, 0, DXT1, 8, 8, 0, 32,
            texels(32)], ['glCompressedTexImage2DARB', GL.TEXTURE_2D, 1, DXT1, 4, 4, 0, 8,
            texels(8)]]),
        compress: ()=>['glTexImage2D', GL.TEXTURE_2D, 0, DXT1, 8, 8, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, texels(256)],
        blocksInto: ()=>['glCompressedTexSubImage2DARB', GL.TEXTURE_2D, 0, 4, 0, 4, 4, DXT1, 8,
            texels(8)],
        into: ()=>['glTexSubImage2D', GL.TEXTURE_2D, pick([0, 0, 1]), 1, 1, 2, 2, GL.RGBA,
            GL.UNSIGNED_BYTE, texels(16)],
        copyInto: ()=>['glCopyTexSubImage2D', GL.TEXTURE_2D, 0, pick([0, 2]), 0, 0, 0, 4, 4],
        copy: ()=>['glCopyTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA8, 0, 0, 8, 8, 0],
        mipmaps: ()=>['glGenerateMipmap', GL.TEXTURE_2D],
        range: ()=>['glTexParameteri', GL.TEXTURE_2D, ...pick([[GL.TEXTURE_BASE_LEVEL, 0],
            [GL.TEXTURE_BASE_LEVEL, 0], [GL.TEXTURE_BASE_LEVEL, 1], [GL.TEXTURE_MAX_LEVEL, 0],
            [GL.TEXTURE_MAX_LEVEL, 1], [GL.TEXTURE_MAX_LEVEL, 1000]])],
        filter: ()=>['glTexParameteri', pick([GL.TEXTURE_2D, GL.TEXTURE_CUBE_MAP]),
            GL.TEXTURE_MIN_FILTER, pick([GL.LINEAR, GL.NEAREST, GL.NEAREST_MIPMAP_NEAREST])],
        swizzle: ()=>['glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_SWIZZLE_R,
            pick([GL.RED, GL.RED, GL.BLUE, GL.ONE])],
        compare: ()=>['glTexParameteri', GL.TEXTURE_2D, TEX.TEXTURE_COMPARE_MODE,
            pick([GL.NONE, TEX.COMPARE_REF_TO_TEXTURE])],
        sampler: ()=>['glBindSampler', pick([0, 1]), pick([0, 1])],
        samplerState: ()=>['samplerParameter', 1, GL.TEXTURE_MIN_FILTER,
            [pick([GL.LINEAR, GL.NEAREST])]],
        remake: ()=>['remake', pick(FLAT)],
        target: ()=>['bindFramebuffer', GL.FRAMEBUFFER, pick([0, 0, 1])],
        attach: ()=>['framebufferTexture', GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0,
            GL.TEXTURE_2D, pick(FLAT), 0],
        depth: ()=>['framebufferTexture', GL.FRAMEBUFFER, GL.DEPTH_ATTACHMENT,
            GL.TEXTURE_2D, pick([0, 0, ...FLAT]), 0],
        depthMask: ()=>['glDepthMask', pick([0, 1])],
        program: ()=>['use', pick([0, 0, 1, 1, 2, 3, 4, 5, 5])],
        assembled: ()=>[pick(['glEnable', 'glDisable']), GL.FRAGMENT_PROGRAM_ARB],
        cap: ()=>[pick(['glEnable', 'glEnable', 'glDisable']),
            pick([GL.TEXTURE_2D, GL.TEXTURE_CUBE_MAP])],
        read: ()=>['glGetTexImage', GL.TEXTURE_2D, 0, GL.RGBA, GL.UNSIGNED_BYTE],
        present: ()=>['present'],
    };
    const kinds = Object.keys(makers);
    let who = 0;
    /** @type {Step[]} */
    const made = [];
    for (let k = 0; k < length; k++)
    {
        who = random() < 0.1 ? 1 - who : who;
        made.push(/** @type {Step} */ ([who, ...(random() < 0.4 ? ['draw']
            : makers[pick(kinds)]())]));
    }
    return made;
}

/** How often a level or a parameter of any texture was looked up. */
let questions = 0;
{
    const { get } = TextureMap.prototype;
    TextureMap.prototype.get = function(/** @type {any} */ key){
        questions++;
        return get.call(this, key);
    };
}

/**
 * The calls made, and all that came of them: `asked`, the look-ups each made.
 *
 * @param {Step[]} calls
 * @param {{ stale?: boolean, compressed?: boolean, rest?: 'as ever' | 'never' | 'always' }} options
 *     `stale`: every answer kept of a texture out of date before each call; `rest`: when the
 *     levels that hold nothing are put to rest (`TextureLevels`), always before each call
 */
async function run(calls, { stale = false, compressed = true, rest = 'as ever' } = {}){
    const cache = await testCache({ budget: 32 << 20 });
    const gpu = createFakeDevice({ features: compressed ? ['texture-compression-bc'] : [] });
    const backend = createBackend({ scratches: name=>cache.api.scratch(name), device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{} });
    /** @type {string[]} */
    const said = [];
    const renderer = createGpuRenderer({ backend,
        createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        compressedTextures: compressed, holds: cache.api.hold,
        texelCache: /** @type {any} */ (cache.api.owner('texels')),
        divergence: (detail, severity)=>{ said.push(`${severity}: ${detail}`); } });
    const bytes = new Uint8Array(0x1000);
    bytes.set(new TextEncoder().encode(ASSEMBLED), 0x100);
    const contexts = [0, 1].map(()=>{
        const context = /** @type {any} */ (createGlContext({ run: glRun, holds: cache.api.hold,
            memory: { guest: portOver(bytes) }, gpu: renderer,
            divergence: (/** @type {any[]} */ ...detail)=>{ said.push(detail.join(' ')); } }));
        context.attach({ width: 16, height: 16, doubleBuffered: true, depthBits: 24 });
        return context;
    });
    contexts[1].shareLists(contexts[0]);
    contexts[0].glGenTextures(TEXTURES);
    contexts[0].glBindTexture(GL.TEXTURE_2D, 7);
    contexts[0].glTexStorage2D(GL.TEXTURE_2D, 2, GL.RGBA8, 8, 8);
    contexts[0].glTextureView(8, GL.TEXTURE_2D, 7, GL.RGBA8, 1, 1, 0, 1);
    contexts[0].glGenSamplers(1);
    contexts[0].glGenProgramsARB(1);
    const programs = FRAGMENTS.map(text=>{
        const [gl] = contexts;
        const program = gl.glCreateProgram();
        for (const [type, source] of [[GL.VERTEX_SHADER, VERTEX], [GL.FRAGMENT_SHADER, text]])
        {
            const shader = gl.glCreateShader(type);
            gl.glShaderSource(shader, [source]);
            gl.glCompileShader(shader);
            gl.glAttachShader(program, shader);
        }
        gl.glLinkProgram(program);
        assert.deepEqual(gl.glGetProgramiv(program, GL.LINK_STATUS), [1],
            gl.glGetProgramInfoLog(program));
        gl.glUseProgram(program);
        const second = gl.glGetUniformLocation(program, 't');
        if (second >= 0)
        {
            gl.uniform(second, 1, [1], 'i', 1);
        }
        gl.glUseProgram(0);
        return program;
    });
    for (const gl of contexts)
    {
        gl.glGenFramebuffers(1);
        gl.glBindProgramARB(GL.FRAGMENT_PROGRAM_ARB, 1);
        gl.glProgramStringARB(GL.FRAGMENT_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB,
            ASSEMBLED.length, 0x100);
        gl.glEnable(GL.TEXTURE_2D);
        assert.equal(gl.glGetError(), GL.NO_ERROR);
    }
    const { shareGroup } = contexts[0];
    const restNow = shareGroup.rest;
    if (rest !== 'as ever')
    {
        shareGroup.rest = ()=>{};
    }
    let resting = 0;
    const unused = new TextureMap();
    const unusedLevel = new Level({ width: 1, height: 1, internalFormat: DXT1,
        baseFormat: GL.RGB });
    /** @type {any[]} */
    const answers = [];
    /** @type {number[]} */
    const asked = [];
    for (const [who, name, ...args] of calls)
    {
        const gl = contexts[who];
        if (stale)
        {
            // In every way that is counted: one no longer counted is still caught.
            unused.set(0, 0);
            unused.delete(0);
            unused.clear();
            unusedLevel.compressed = null;
        }
        if (rest === 'always')
        {
            shareGroup.textures.objects.forEach((/** @type {any} */ texture)=>
                texture.mayRest());
            restNow();
            shareGroup.textures.objects.forEach((/** @type {any} */ { levels })=>{
                resting += levels.near?.filter((/** @type {any} */ level)=>
                    typeof level === 'number').length ?? 0;
            });
        }
        const before = questions;
        if (name === 'draw')
        {
            gl.glBegin(GL.TRIANGLES);
            for (const [x, y] of [[-1, -1], [1, -1], [0, 1]])
            {
                gl.glTexCoord4f(x, y, 0, 1);
                gl.glVertex4f(x, y, 0, 1);
            }
            gl.glEnd();
        }
        else if (name === 'use')
        {
            gl.glUseProgram(programs[args[0] - 1] ?? 0);
        }
        else if (name === 'remake')
        {
            gl.glDeleteTextures(args);
            gl.glBindTexture(GL.TEXTURE_2D, args[0]);
        }
        else if (name === 'present')
        {
            renderer.present(gl);
            await renderer.settled();
        }
        else
        {
            // Copied: a later call may read into the same room.
            answers.push(structuredClone(await gl[name](...args)));
        }
        asked.push(questions - before);
        answers.push(gl.glGetError());
    }
    for (const gl of contexts)
    {
        renderer.present(gl);
        await renderer.settled();
    }
    const stats = renderer.diagnostics();
    for (const gl of contexts)
    {
        gl.destroy();
    }
    return { told: gpu.calls.map(describe), said, answers, asked, stats, resting };
}

/**
 * All a call to the device says, its objects by what they were made from. A linked program's
 * number in a label, and an assembly program's load, count on through the process: left out.
 *
 * @param {any} value
 */
const describe = value=>JSON.stringify(value, (key, field)=>{
    if (field && typeof field === 'object' && key !== '' && typeof field.kind === 'string'
        && field.kind !== 'view')
    {
        return { [field.kind]: field.descriptor };
    }
    return key === 'label' && typeof field === 'string'
        ? field.replace(/\|g\d+/, '|g').replace(/\b([vf]p\d+)\.\d+/g, '$1')
        : ArrayBuffer.isView(field) ? Array.from(/** @type {any} */ (field)) : field;
});

/** Where two texts part, with a little of each around it. @param {string} a @param {string} b */
const parting = (a, b)=>{
    let at = 0;
    while (at < a.length && a[at] === b[at])
    {
        at++;
    }
    return `...${a.slice(Math.max(0, at - 160), at + 80)}\n...${b.slice(Math.max(0, at - 160),
        at + 80)}`;
};

for (const compressed of [true, false])
{
    test('what is kept of a texture between draws is what asking it afresh would answer, '
        + `${compressed ? 'with' : 'without'} compressed textures`, { timeout: 600000 }, async()=>{
        const totals = { draws: 0, uploads: 0, swizzled: 0 };
        /** @type {Set<string>} */
        const heard = new Set();
        for (let seed = 1; seed <= 60; seed++)
        {
            const calls = steps(seeded(seed), 200);
            const kept = await run(calls, { compressed });
            const afresh = await run(calls, { compressed, stale: true });
            const at = kept.told.findIndex((told, k)=>told !== afresh.told[k]);
            assert.equal(at, -1, `seed ${seed}, device call ${at}: `
                + parting(kept.told[at] ?? '', afresh.told[at] ?? ''));
            assert.equal(kept.told.length, afresh.told.length, `seed ${seed}`);
            assert.deepEqual(kept.said, afresh.said, `seed ${seed}`);
            assert.deepEqual(kept.answers, afresh.answers, `seed ${seed}`);
            totals.draws += kept.stats.draws;
            totals.uploads += kept.stats.uploads;
            // An assembly program's texel, remapped by its texture's swizzle.
            totals.swizzled += kept.told.filter(told=>/let texel\d+ = textureSample/.test(told))
                .length;
            kept.said.forEach(text=>heard.add(text));
        }
        assert.ok(totals.draws > 3000 && totals.uploads > 1000 && totals.swizzled > 20,
            JSON.stringify(totals));
        // The cases a kept answer could get wrong were met.
        for (const met of ['through a depth (shadow) sampler', 'its framebuffer draws into',
            'with its comparison on'])
        {
            assert.ok([...heard].some(text=>text.includes(met)), met);
        }
    });
}

test('a draw that samples what the one before did looks up nothing of its textures', async()=>{
    const texels = new Uint8Array(256);
    /** @type {Step[]} */
    const calls = [];
    for (const [unit, name] of [[1, 1], [0, 2]])
    {
        calls.push([0, 'glActiveTextureARB', GL.TEXTURE0 + unit],
            [0, 'glBindTexture', GL.TEXTURE_2D, name],
            [0, 'glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR],
            [0, 'glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 8, 8, 0, GL.RGBA, GL.UNSIGNED_BYTE,
                texels]);
    }
    for (const program of [5, 1])
    {
        calls.push([0, 'use', program], [0, 'draw'], [0, 'draw']);
    }
    // An assembled program samples what is bound, the fixed unit off.
    calls.push([0, 'use', 0], [0, 'glEnable', GL.FRAGMENT_PROGRAM_ARB],
        [0, 'glDisable', GL.TEXTURE_2D], [0, 'draw'], [0, 'draw'],
        [0, 'glTexSubImage2D', GL.TEXTURE_2D, 0, 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE,
            new Uint8Array(4)], [0, 'draw'], [0, 'draw']);
    const { asked, stats } = await run(calls);
    const drawn = calls.flatMap(([, name], k)=>(name === 'draw' ? [asked[k]] : []));
    assert.ok(drawn[0] > 0, 'the first asks');
    assert.deepEqual(drawn.filter((unused, k)=>k % 2 === 1), [0, 0, 0, 0], drawn.join());
    const unwritten = await run(calls.filter(([, name])=>name !== 'glTexSubImage2D'));
    assert.equal(stats.uploads, unwritten.stats.uploads + 1, 'and texels written since go up');
});

for (const compressed of [true, false])
{
    test('levels put to rest before every call are what they are where none ever is, '
        + `${compressed ? 'with' : 'without'} compressed textures`, { timeout: 600000 }, async()=>{
        let rested = 0;
        for (let seed = 101; seed <= 140; seed++)
        {
            const calls = steps(seeded(seed), 200);
            const awake = await run(calls, { compressed, rest: 'never' });
            const resting = await run(calls, { compressed, rest: 'always' });
            const at = awake.told.findIndex((told, k)=>told !== resting.told[k]);
            assert.equal(at, -1, `seed ${seed}, device call ${at}: `
                + parting(awake.told[at] ?? '', resting.told[at] ?? ''));
            assert.equal(awake.told.length, resting.told.length, `seed ${seed}`);
            assert.deepEqual(resting.said, awake.said, `seed ${seed}`);
            assert.deepEqual(resting.answers, awake.answers, `seed ${seed}`);
            assert.equal(awake.resting, 0);
            rested += resting.resting;
        }
        assert.ok(rested > 10_000, `${rested} levels seen at rest`);
    });
}

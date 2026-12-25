/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import { setFlagsFromString } from 'node:v8';
import { GL } from './constants.js';
import { TEX } from './formats.js';
import { createGlContext } from './context.js';
import { createGpuRenderer } from './gpu.js';
import { levelKey } from './objects.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { glRun } from './run.fixture.js';

// V8 books what an inlined function makes on its caller, where a bind's would go unseen.
setFlagsFromString('--no-turbo-inlining');
setFlagsFromString('--no-maglev-inlining');

/**
 * A fixed-function frame as an old title draws it - a mipmapped texture on a
 * lit, fogged triangle list from client arrays in guest memory - through the
 * whole OpenGL path over a quiet device: the front end, the recording and the
 * renderer. Frames of `draws` draws, presented.
 */
function scene(){
    const fake = createFakeDevice({ quiet: true });
    const backend = createBackend({ scratches: testScratch,
        device: fake.device, queue: fake.queue, presentTo: ()=>{} });
    const renderer = createGpuRenderer({ backend,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    const guest = new Uint8Array(0x80000);
    let free = 0x40000;
    const gl = /** @type {any} */ (createGlContext({
        run: glRun, holds: roomy.api.hold, gpu: renderer, memory: {
            guest: portOver(guest),
            allocate: (/** @type {number} */ size)=>{
                const at = free;
                free += (size + 16) & ~15;
                return at;
            },
            free: ()=>{},
        } }));
    gl.attach({ width: 64, height: 64, doubleBuffered: true, depthBits: 24 });
    // Six vertices: position (3 floats) and texture coordinate (2), interleaved.
    const vertices = new Float32Array(guest.buffer, 0x1000, 30);
    for (let n = 0; n < 6; n++)
    {
        vertices.set([n % 3, (n >> 1) % 2, 0.5, n * 0.25, 1 - n * 0.125], n * 5);
    }
    const texture = gl.glGenTextures(1)[0] ?? 1;
    gl.glBindTexture(GL.TEXTURE_2D, texture);
    for (let level = 0; level <= 4; level++)
    {
        gl.glTexImage2D(GL.TEXTURE_2D, level, GL.RGBA, 16 >> level, 16 >> level, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, 0x8000);
    }
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR_MIPMAP_LINEAR);
    gl.glEnable(GL.TEXTURE_2D);
    gl.glEnable(GL.LIGHTING);
    gl.glEnable(GL.LIGHT0);
    gl.glEnable(GL.FOG);
    gl.glEnable(GL.DEPTH_TEST);
    gl.glEnableClientState(GL.VERTEX_ARRAY);
    gl.glEnableClientState(GL.TEXTURE_COORD_ARRAY);
    gl.glVertexPointer(3, GL.FLOAT, 20, 0x1000);
    gl.glTexCoordPointer(2, GL.FLOAT, 20, 0x100c);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    /** What the program sets before a draw. */
    const between = { set: /** @type {(turn: number) => void} */ (()=>{}) };
    /** @param {number} draws */
    const frame = async draws=>{
        for (let n = 0; n < draws; n++)
        {
            between.set(n);
            gl.glDrawArrays(GL.TRIANGLES, 0, 6);
        }
        renderer.present(gl);
        await renderer.settled();
    };
    return { gl, frame, between, guest, stats: fake.stats };
}

/** What a bind goes through. */
const BINDS = new Set(['textureFor', 'sizedTextureFor', 'firstLevelOf', 'levelAt',
    'surfaceTopOf', 'hasBase', 'fitsLevel', 'uploadsFor', 'fallbackKey']);

/**
 * What a draw leaves for the collector in the OpenGL layer's own functions,
 * by file and line, over frames after warming: the sampling heap profiler,
 * collected objects included.
 *
 * @param {number} frames @param {number} draws @param {ReturnType<typeof scene>} [run]
 */
async function garbagePerDraw(frames, draws, run = scene()){
    const { frame, stats } = run;
    for (let n = 0; n < 20; n++)
    {
        await frame(draws);
    }
    const before = stats.draws;
    const writes = stats.textureWrites;
    const session = new Session();
    session.connect();
    await session.post('HeapProfiler.enable');
    await session.post('HeapProfiler.startSampling', { samplingInterval: 512,
        includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
    for (let n = 0; n < frames; n++)
    {
        await frame(draws);
    }
    const { profile } = await session.post('HeapProfiler.stopSampling');
    session.disconnect();
    /** @type {Map<string, number>} */
    const sites = new Map();
    let total = 0;
    let binds = 0;
    /** @param {any} node @param {boolean} inBind */
    const walk = (node, inBind)=>{
        const { url, lineNumber, functionName } = node.callFrame;
        // A map iterator's pairs can be charged to the built-in below the bind.
        const bound = inBind || (url.endsWith('/opengl/gpu.js') && BINDS.has(functionName));
        if (bound)
        {
            binds += node.selfSize;
        }
        if (url.includes('/graphics/opengl/') && !url.endsWith('.test.js') && node.selfSize > 0)
        {
            const site = `${url.split('/opengl/')[1]}:${lineNumber + 1} ${functionName}`;
            sites.set(site, (sites.get(site) ?? 0) + node.selfSize);
            total += node.selfSize;
        }
        for (const child of node.children)
        {
            walk(child, bound);
        }
    };
    walk(profile.head, false);
    const drawn = stats.draws - before;
    // A present draws once more, the frame copied out.
    assert.equal(drawn, frames * (draws + 1), 'every draw reached the device');
    assert.equal(stats.textureWrites, writes, 'the texture was already resident');
    return { perDraw: total / (frames * draws), perBind: binds / (frames * draws),
        sites: [...sites].sort((a, b)=>b[1] - a[1]) };
}

const WINDOWS = 5;
/** A few samples; an empty object a bind reads as 35. A boxed number does not show here. */
const MOST_A_BIND = 8;

/** @param {ReturnType<typeof scene>} run @param {import('node:test').TestContext} t */
async function checkBinds(run, t){
    // The least of a few windows: V8's own tables for code it compiles, objects of up to 40 KB,
    // are charged to whatever ran then, in one window; what a bind makes is in every one.
    let perBind = Infinity;
    for (let window = 0; window < WINDOWS && perBind >= MOST_A_BIND; window++)
    {
        perBind = Math.min(perBind, (await garbagePerDraw(20, 100, run)).perBind);
    }
    assert.ok(run.stats.textureWrites > 0, 'the texture went to the device');
    t.diagnostic(`${perBind.toFixed(1)} bytes per bind`);
    assert.ok(perBind < MOST_A_BIND, `${perBind.toFixed(1)} bytes per bind`);
}

for (const sized of [false, true])
{
    const base = sized ? 1 : 0;
    test(`binding a resident ${sized ? 'RGBA16F' : 'RGBA'} texture from level ${base} makes `
        + 'nothing per draw', async t=>{
        const run = scene();
        const { gl } = run;
        const [name] = gl.glGenTextures(1);
        gl.glBindTexture(GL.TEXTURE_2D, name);
        // A single level is complete with this filter, even with no level zero.
        gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_BASE_LEVEL, base);
        gl.glTexImage2D(GL.TEXTURE_2D, base, sized ? TEX.RGBA16F : GL.RGBA, 16, 16, 0,
            GL.RGBA, GL.UNSIGNED_BYTE, 0x8000);
        assert.equal(gl.glGetError(), GL.NO_ERROR);
        assert.equal(gl.isTextureComplete(GL.TEXTURE_2D), true);
        await checkBinds(run, t);
    });
}

test('binding a resident cube with a partial mip keeps its first face and makes nothing '
    + 'per draw', async t=>{
    const run = scene();
    const { gl } = run;
    const cube = GL.TEXTURE_CUBE_MAP;
    gl.glDisable(GL.TEXTURE_2D);
    gl.glEnable(cube);
    gl.glBindTexture(cube, gl.glGenTextures(1)[0]);
    gl.glTexParameteri(cube, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    /** @param {number} face @param {number} level @param {number} side */
    const give = (face, level, side)=>gl.glTexImage2D(GL.TEXTURE_CUBE_MAP_POSITIVE_X + face,
        level, GL.RGBA, side, side, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0x8000);
    for (let face = 0; face < 6; face++)
    {
        give(face, 0, 16);
    }
    // Without face zero, the first face given sets the shape. The other stays dirty.
    give(5, 1, 8);
    give(2, 1, 4);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    assert.equal(gl.isTextureComplete(cube), true);
    await checkBinds(run, t);
    assert.deepEqual([...gl.side.textureBoundAt(0, cube).dirty.keys()], [levelKey(1, 2)]);
});

/** @param {ReturnType<typeof scene>} run @param {[number, string][]} sources */
function useProgram({ gl }, sources){
    const program = gl.glCreateProgram();
    for (const [kind, source] of sources)
    {
        const shader = gl.glCreateShader(kind);
        gl.glShaderSource(shader, [source]);
        gl.glCompileShader(shader);
        gl.glAttachShader(program, shader);
    }
    gl.glLinkProgram(program);
    assert.deepEqual(gl.glGetProgramiv(program, GL.LINK_STATUS), [1],
        gl.glGetProgramInfoLog(program));
    gl.glUseProgram(program);
    return program;
}

/** Uniforms, the current colour and normal, and a texture. */
const SHADERS = /** @type {[number, string][]} */ ([
    [GL.VERTEX_SHADER, `uniform vec4 moved; uniform mat4 bones[4]; varying vec4 tint;
void main(){
    gl_Position = bones[1] * (gl_Vertex + moved);
    tint = gl_Color + vec4(gl_Normal, 1.0);
}`],
    [GL.FRAGMENT_SHADER, `uniform sampler2D map; uniform vec4 shade; varying vec4 tint;
void main(){ gl_FragColor = texture2D(map, tint.xy) * shade; }`]]);

/** Programs of GL_ARB_vertex_program and GL_ARB_fragment_program, a parameter in each. */
const ASSEMBLED = /** @type {[number, string][]} */ ([
    [GL.VERTEX_PROGRAM_ARB, `!!ARBvp1.0
PARAM moved = program.env[2]; PARAM mvp[4] = { state.matrix.mvp }; TEMP at;
ADD at, vertex.position, moved;
DP4 result.position.x, mvp[0], at; DP4 result.position.y, mvp[1], at;
DP4 result.position.z, mvp[2], at; DP4 result.position.w, mvp[3], at;
MOV result.color, vertex.color; MOV result.texcoord[0], vertex.texcoord[0];
END`],
    [GL.FRAGMENT_PROGRAM_ARB, `!!ARBfp1.0
PARAM shade = program.local[1]; TEMP texel;
TEX texel, fragment.texcoord[0], texture[0], 2D;
MUL result.color, texel, shade;
END`]]);

/** @param {ReturnType<typeof scene>} run */
function assemble({ gl, guest }){
    gl.glGenProgramsARB(2);
    ASSEMBLED.forEach(([target, text], k)=>{
        guest.set(new TextEncoder().encode(text), 0x20000);
        gl.glBindProgramARB(target, k + 1);
        gl.glProgramStringARB(target, GL.PROGRAM_FORMAT_ASCII_ARB, text.length, 0x20000);
        gl.glEnable(target);
    });
}

/** The scene drawn into two colour textures and a depth buffer.
 * @param {ReturnType<typeof scene>} run */
function intoObject({ gl }){
    const colours = gl.glGenTextures(2);
    const [bound] = gl.glGetIntegerv(GL.TEXTURE_BINDING_2D);
    gl.bindFramebuffer(GL.FRAMEBUFFER, gl.glGenFramebuffers(1)[0], false);
    for (let k = 0; k < 2; k++)
    {
        gl.glBindTexture(GL.TEXTURE_2D, colours[k]);
        gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 64, 64, 0, GL.RGBA, GL.UNSIGNED_BYTE, null);
        gl.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0 + k, GL.TEXTURE_2D,
            colours[k], 0);
    }
    const [depth] = gl.glGenRenderbuffers(1);
    gl.bindRenderbuffer(GL.RENDERBUFFER, depth, false);
    gl.glRenderbufferStorageMultisample(GL.RENDERBUFFER, 0, GL.DEPTH_COMPONENT24, 64, 64);
    gl.glFramebufferRenderbuffer(GL.FRAMEBUFFER, GL.DEPTH_ATTACHMENT, GL.RENDERBUFFER, depth);
    gl.glDrawBuffers([GL.COLOR_ATTACHMENT0, GL.COLOR_ATTACHMENT0 + 1]);
    gl.glBindTexture(GL.TEXTURE_2D, bound);
}

/** Values a program sets, handed over in the one array a ring's reader has. */
const GIVEN = new Float32Array(16);

/** Each kind of draw, made of the scene. @type {[string, (run: ReturnType<typeof scene>) => void][]} */
const DRAWS = [
    ['textured, lit and fogged', ()=>{}],
    ['of its own matrix', ({ gl, between })=>{
        between.set = turn=>{
            gl.glLoadIdentity();
            gl.glTranslatef(turn, 0, 0);
        };
    }],
    ['into a framebuffer object', intoObject],
    ['into buffers blended and masked each by its own', run=>{
        const { gl } = run;
        intoObject(run);
        gl.glEnablei(GL.BLEND, 0);
        gl.glBlendFuncSeparatei(1, GL.ONE, GL.ONE, GL.ONE, GL.ONE);
        gl.glColorMaski(1, true, false, true, false);
    }],
    ['under a GLSL program', run=>{
        useProgram(run, SHADERS);
    }],
    ['under a GLSL program, a uniform and a matrix set before each', run=>{
        const { gl, between } = run;
        const program = useProgram(run, SHADERS);
        const shade = gl.glGetUniformLocation(program, 'shade');
        const bones = gl.glGetUniformLocation(program, 'bones[1]');
        between.set = turn=>{
            GIVEN[0] = turn;
            gl.uniform(shade, 1, GIVEN, 'f', 4);
            gl.uniformMatrix(bones, 1, 0, GIVEN, 4, 4);
        };
    }],
    ['of a uniform block, its buffer bound at another range before each', run=>{
        const { gl, between } = run;
        useProgram(run, [[GL.VERTEX_SHADER, `#extension GL_ARB_uniform_buffer_object : enable
layout(std140) uniform Moved { vec4 by; };
void main(){ gl_Position = gl_Vertex + by; }`],
        [GL.FRAGMENT_SHADER, 'void main(){ gl_FragColor = vec4(1.0); }']]);
        const [name] = gl.glGenBuffersARB(1);
        gl.glBindBufferARB(GL.UNIFORM_BUFFER, name);
        gl.glBufferDataARB(GL.UNIFORM_BUFFER, 1024, 0x1000, GL.STATIC_DRAW);
        between.set = turn=>gl.glBindBufferRange(GL.UNIFORM_BUFFER, 0, name, turn % 4 * 256, 16);
    }],
    ['under ARB programs', assemble],
    ['under ARB programs, a parameter of each set before it', run=>{
        const { gl, between } = run;
        assemble(run);
        const given = [0, 0, 0, 1];
        between.set = turn=>{
            given[0] = turn;
            gl.glProgramEnvParameter4fARB(GL.VERTEX_PROGRAM_ARB, 2, given);
            gl.glProgramLocalParameter4fARB(GL.FRAGMENT_PROGRAM_ARB, 1, given);
        };
    }],
];

/** What sampling and the compiler's own tables leave in the least of a few windows. */
const MOST_A_DRAW = 64;

for (const [name, prepare] of DRAWS)
{
    test(`a draw ${name} leaves nothing for the collector in the OpenGL layer`, async t=>{
        const run = scene();
        prepare(run);
        assert.equal(run.gl.glGetError(), GL.NO_ERROR);
        let least = Infinity;
        /** @type {[string, number][]} */
        let sites = [];
        for (let window = 0; window < WINDOWS && least >= MOST_A_DRAW; window++)
        {
            const made = await garbagePerDraw(20, 100, run);
            if (made.perDraw < least)
            {
                ({ perDraw: least, sites } = made);
            }
        }
        t.diagnostic(`${least.toFixed(1)} bytes a draw`);
        assert.ok(least < MOST_A_DRAW, `${least.toFixed(1)} bytes a draw:\n${
            sites.slice(0, 12).map(([site, bytes])=>`${bytes / 2000} ${site}`).join('\n')}`);
    });
}

// A level load writes rectangles of textures between draws: the rectangle's way to the device
// (the levels written, their areas, the request a part) fills records again, made once.
test('a sub-image written between frames goes to the device making nothing on its way', async()=>{
    const fake = createFakeDevice({ quiet: true });
    const backend = createBackend({ scratches: testScratch, device: fake.device,
        queue: fake.queue, presentTo: ()=>{} });
    const renderer = createGpuRenderer({ backend,
        createSampler: (/** @type {any} */ descriptor)=>({ descriptor }),
        texelCache: roomy.api.owner('texels'), divergence: ()=>{} });
    const gl = /** @type {any} */ (createGlContext({ run: glRun, holds: roomy.api.hold,
        memory: { guest: portOver(new Uint8Array(0x10000)) }, gpu: renderer }));
    gl.attach({ width: 64, height: 32, doubleBuffered: true, depthBits: 24 });
    gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, 1);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 64, 64, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(64 * 64 * 4));
    gl.glEnable(GL.TEXTURE_2D);
    const texels = new Uint8Array(8 * 8 * 4);
    const frame = async(/** @type {number} */ n)=>{
        gl.glTexSubImage2D(GL.TEXTURE_2D, 0, n & 31, 8, 8, 8, GL.RGBA, GL.UNSIGNED_BYTE, texels);
        gl.glBegin(GL.TRIANGLES);
        gl.glVertex2f(0, 0);
        gl.glVertex2f(8, 0);
        gl.glVertex2f(8, 8);
        gl.glEnd();
        renderer.present(gl);
        await renderer.settled();
    };
    for (let n = 0; n < 200; n++)
    {
        await frame(n);
    }
    const uploads = fake.stats.textureWrites;
    const session = new Session();
    session.connect();
    await session.post('HeapProfiler.enable');
    await session.post('HeapProfiler.startSampling', { samplingInterval: 32,
        includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
    const frames = 500;
    for (let n = 0; n < frames; n++)
    {
        await frame(n);
    }
    const { profile } = await session.post('HeapProfiler.stopSampling');
    session.disconnect();
    assert.ok(fake.stats.textureWrites - uploads >= frames, 'a rectangle a frame went up');
    const way = new Set(['uploadDirty', 'uploadRows', 'uploadWritten', 'uploadAreas',
        'areasOf', 'areaRequest', 'send']);
    let bytes = 0;
    /** @param {any} node */
    const walk = node=>{
        if (node.callFrame.url.endsWith('/opengl/gpu.js') && way.has(node.callFrame.functionName))
        {
            bytes += node.selfSize;
        }
        node.children.forEach(walk);
    };
    walk(profile.head);
    assert.ok(bytes / frames < 16, `${(bytes / frames).toFixed(1)} bytes a rectangle`);
});

/** What takes the state's fractions into a draw's uniforms, and sets them. */
const FRACTIONS = /(uniformsOf|readState|alphaReferenceOf|setColour|texEnv|glPolygonMode|keepUnits)$/;

test('state of fractions that changes between draws makes no number on its way into their'
    + ' uniforms', async t=>{
    const run = scene();
    const { gl, between } = run;
    gl.glDisable(GL.LIGHTING);
    gl.glTexEnvi(GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, GL.BLEND);
    const colour = new Float32Array(4);
    const one = new Float32Array(1);
    between.set = n=>{
        colour.fill((n % 97) / 97);
        one[0] = colour[0];
        gl.glColor4fv(colour);
        gl.glTexEnvfv(GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, colour);
        gl.glFogfv(GL.FOG_DENSITY, one);
        gl.glPolygonMode(GL.FRONT_AND_BACK, n % 9 === 0 ? GL.LINE : GL.FILL);
        // Off and on, so that a fraction and a whole number are met in turn.
        (n % 4 === 0 ? gl.glDisable : gl.glEnable)(GL.ALPHA_TEST);
        gl.glAlphaFuncv(GL.GREATER, one);
    };
    /** @type {[string, number][]} */
    let sites = [];
    let least = Infinity;
    for (let window = 0; window < WINDOWS && least > 0; window++)
    {
        const made = (await garbagePerDraw(20, 100, run)).sites
            .filter(([site])=>FRACTIONS.test(site));
        const sum = made.reduce((all, [, bytes])=>all + bytes, 0);
        [least, sites] = sum < least ? [sum, made] : [least, sites];
    }
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    t.diagnostic(`${(least / 2000).toFixed(1)} bytes per draw`);
    // A few samples of 512 bytes at the most, over two thousand draws.
    assert.ok(least < 4000, JSON.stringify(sites));
});

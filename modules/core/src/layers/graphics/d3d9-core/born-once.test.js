/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Nothing is compiled for a frame whose draws were all made before: a program that draws the same
 * with other numbers - a stencil reference, a clip plane, a fog colour, a level bias - and goes
 * between its targets has every module and pipeline by its second frame.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { readyPipelines } from '../webgpu/ready-pipelines.js';
import { D3DRS } from '../d3d9/constants.js';
import { commandSlot } from '../d3d9/commands.js';
import { spentLine } from './adapter.mjs';
import { createHere } from './live/twin.fixture.mjs';

const word = new DataView(new ArrayBuffer(4));
/** @param {number} value */
const float = value=>{
    word.setFloat32(0, value, true);
    return word.getUint32(0, true);
};
/** @param {string} name @param {number[]} args */
const record = (name, ...args)=>[commandSlot(name), (args.length + 2) * 4, ...args];
const state = (/** @type {number} */ id, /** @type {number} */ value)=>
    record('SetRenderState', id, value);

/** vs_2_0: dcl_position v0, dcl_texcoord v1; mov oPos, v0; mov oT0, v1. */
const VERTEX = Uint32Array.of(0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000, 0x0200001f,
    0x80000005, 0x900f0001, 0x02000001, 0xc00f0000, 0x90e40000, 0x02000001, 0xe00f0000,
    0x90e40001, 0xffff);
/** ps_2_0: oC0 = tex2D(s0, t0) * c0, or plus it. @param {number} op */
const pixelOf = op=>Uint32Array.of(0xffff0200, 0x0200001f, 0x80000000, 0xb00f0000, 0x0200001f,
    0x90000000, 0xa00f0800, 0x03000042, 0x800f0000, 0xb0e40000, 0xa0e40800, 0x03000000 | op,
    0x800f0000, 0x80e40000, 0xa0e40000, 0x02000001, 0x800f0800, 0x80e40000, 0xffff);
const [ADD, MULTIPLY] = [2, 5];
const DECLARATION = new Uint8Array(Uint32Array.of(0, 2, 0xc0000, 0x50001).buffer);
const [VS, PS, OTHER_PS, LAYOUT, BUFFER, FLOATS, COLOURS] = [501, 502, 503, 504, 505, 506, 507];
const TEXTURES = [601, 602, 603];
const A8R8G8B8 = 21;
const A16B16G16R16F = 113;

/** @param {string} [translator]  the build, and its pipelines are kept and made ahead */
function device(translator){
    const gpu = createFakeDevice();
    const ready = readyPipelines(gpu.device, { turn: async()=>{} });
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { translator });
    const shaders = ()=>{
        probe.createVertexShader(VS, VERTEX);
        probe.createPixelShader(PS, pixelOf(MULTIPLY));
        probe.createPixelShader(OTHER_PS, pixelOf(ADD));
        probe.createVertexDeclaration(LAYOUT, DECLARATION);
    };
    probe.setDefaultSurfaces(1, 2);
    shaders();
    probe.createVertexBuffer(BUFFER, 80, 520, 0, 0);
    TEXTURES.forEach((id, k)=>probe.createTexture(id, 8, 8, k === 1 ? 1 : 4, 0, A8R8G8B8, 1));
    probe.createRenderTarget(COLOURS, 64, 64, A8R8G8B8);
    probe.createRenderTarget(FLOATS, 64, 64, A16B16G16R16F);
    /** @param {number[][]} calls */
    const play = calls=>{
        const bytes = new Uint8Array(Uint32Array.from(calls.flat()).buffer);
        probe.input.set(bytes);
        assert.equal(probe.replay(bytes.length), calls.length);
    };
    const made = ()=>['createShaderModule', 'createRenderPipeline', 'createRenderPipelineAsync',
        'createComputePipeline', 'createBindGroupLayout', 'createPipelineLayout']
        .map(name=>`${name} ${gpu.count(name)}`);
    return { gpu, ready, probe, play, made, shaders, unmake(){
        play([record('SetVertexShader', 0), record('SetPixelShader', 0),
            record('SetVertexDeclaration', 0)]);
        probe.releaseVertexShader(VS);
        probe.releasePixelShader(PS);
        probe.releasePixelShader(OTHER_PS);
        probe.releaseVertexDeclaration(LAYOUT);
    } };
}

/** The draws of a scene, each what it sets and by which numbers: these alone change by frame.
 * @param {() => number} next */
function sceneOf(next){
    const int = (/** @type {number} */ below)=>Math.floor(next() * below);
    const pick = (/** @type {readonly any[]} */ list)=>list[int(list.length)];
    const draws = Array.from({ length: 40 }, ()=>({
        target: pick([1, 1, COLOURS, FLOATS]), texture: pick(TEXTURES), shaded: next() < 0.7,
        pixel: pick([PS, OTHER_PS]), portal: next() < 0.4, clipped: next() < 0.4,
        fogged: next() < 0.3, blended: next() < 0.4, tested: next() < 0.3, decal: next() < 0.2,
        filter: pick([1, 2]), cull: 1 + int(3) }));
    return ()=>[record('BeginScene'), ...draws.flatMap(one=>[
        record('SetRenderTarget', 0, one.target),
        record('SetTexture', 0, one.texture),
        record('SetStreamSource', 0, BUFFER, 0, 20),
        record('SetVertexDeclaration', one.shaded ? LAYOUT : 0),
        ...one.shaded ? [] : [record('SetFVF', 0x102)],
        record('SetVertexShader', one.shaded ? VS : 0),
        record('SetPixelShader', one.shaded ? one.pixel : 0),
        record('SetPixelShaderConstantF', 0, 0, 1, ...Array.from({ length: 4 }, ()=>float(next()))),
        record('SetSamplerState', 0, 5, one.filter), record('SetSamplerState', 0, 8, float(next())),
        state(D3DRS.CULLMODE, one.cull),
        state(D3DRS.STENCILENABLE, Number(one.portal)), state(D3DRS.STENCILREF, int(256)),
        state(D3DRS.STENCILFUNC, one.portal ? 3 : 8),
        state(D3DRS.CLIPPLANEENABLE, Number(one.clipped)),
        record('SetClipPlane', 0, 0, ...Array.from({ length: 4 }, ()=>float(next() - 0.5))),
        state(D3DRS.FOGENABLE, Number(one.fogged)), state(D3DRS.FOGTABLEMODE, 3),
        state(D3DRS.FOGCOLOR, int(2 ** 24)), state(D3DRS.FOGSTART, float(next())),
        state(D3DRS.ALPHABLENDENABLE, Number(one.blended)), state(D3DRS.SRCBLEND, 5),
        state(D3DRS.DESTBLEND, 6), state(D3DRS.BLENDFACTOR, int(2 ** 32)),
        state(D3DRS.ALPHATESTENABLE, Number(one.tested)), state(D3DRS.ALPHAFUNC, 5),
        state(D3DRS.ALPHAREF, int(256)), state(D3DRS.TEXTUREFACTOR, int(2 ** 32)),
        state(D3DRS.DEPTHBIAS, float(one.decal ? -0.00002 : 0)),
        record('DrawPrimitive', 5, 0, 2),
    ]), record('EndScene')];
}

for (const seed of [1, 2, 3])
{
    test(`seed ${seed}: 300 frames of the same draws compile nothing after the second`, ()=>{
        const { gpu, probe, play, made } = device();
        const frame = sceneOf(random(seed));
        /** @type {string[][]} */
        const after = [];
        for (let k = 0; k < 300; k++)
        {
            play(frame());
            probe.flush();
            after.push(made());
        }
        assert.ok(probe.stats.pipelineCreates > 15, `${probe.stats.pipelineCreates} pipelines`);
        const grew = after.findIndex((one, k)=>k > 1 && one.join() !== after[1].join());
        assert.equal(grew, -1, `frame ${grew}: ${after[grew]} for ${after[1]}`);
        assert.deepEqual(gpu.errors, []);
        probe.destroy();
    });

    test(`seed ${seed}: shaders and declarations made anew compile nothing anew`, ()=>{
        const { gpu, probe, play, made, shaders, unmake } = device();
        const frame = sceneOf(random(seed));
        play(frame());
        probe.flush();
        const before = made();
        for (let k = 0; k < 3; k++)
        {
            unmake();
            probe.flush();
            shaders();
            play(frame());
            probe.flush();
        }
        assert.deepEqual(made(), before);
        assert.deepEqual(gpu.errors, []);
        probe.destroy();
    });
}

test('of the shaders let go of the last 1,024 texts are kept, and no more', ()=>{
    const { gpu, probe, play } = device();
    /** A shader of its own text, drawn by and let go of. @param {number} which */
    const drawn = which=>{
        const text = pixelOf(ADD).slice(0, -1);
        probe.createPixelShader(900, Uint32Array.of(text[0],
            // def c9: which of them it is.
            0x05000051, 0xa00f0009, float(which), 0, 0, 0, ...text.slice(1, -3),
            0x03000002, 0x800f0000, 0x80e40000, 0xa0e40009, 0x02000001, 0x800f0800, 0x80e40000,
            0xffff));
        const before = gpu.count('createRenderPipeline');
        play([record('BeginScene'), record('SetRenderTarget', 0, 1),
            record('SetTexture', 0, TEXTURES[0]), record('SetStreamSource', 0, BUFFER, 0, 20),
            record('SetVertexDeclaration', LAYOUT), record('SetVertexShader', VS),
            record('SetPixelShader', 900), record('DrawPrimitive', 5, 0, 2),
            record('SetPixelShader', 0), record('EndScene')]);
        probe.flush();
        probe.releasePixelShader(900);
        return gpu.count('createRenderPipeline') - before;
    };
    const MADE = 1100;
    for (let k = 1; k <= MADE; k++)
    {
        assert.equal(drawn(k), 1, `shader ${k}`);
    }
    assert.equal(drawn(MADE), 0, 'the last');
    assert.equal(drawn(1), 1, 'and the first, let go of long ago');
    assert.deepEqual(gpu.errors, []);
    probe.destroy();
});

test('a depth bias is a pipeline by the steps it comes to, whichever number says them', ()=>{
    const { gpu, probe, play } = device();
    const STEP = 2 ** -24;
    /** @param {number} bias */
    const drawn = bias=>{
        const before = gpu.count('createRenderPipeline');
        play([record('BeginScene'), record('SetRenderTarget', 0, 1),
            record('SetStreamSource', 0, BUFFER, 0, 20), record('SetFVF', 0x102),
            state(D3DRS.DEPTHBIAS, float(bias)), record('DrawPrimitive', 5, 0, 2),
            record('EndScene')]);
        probe.flush();
        const made = gpu.of('createRenderPipeline').slice(before);
        // Steps, or a great many of them held to so much.
        return made.map((/** @type {any} */ { descriptor: { depthStencil: one } })=>
            (one.depthBiasClamp ? one.depthBiasClamp / STEP : one.depthBias));
    };
    assert.deepEqual(drawn(0), [0]);
    // The first is asked for with what finds out whether the GPU holds a bias to a number.
    drawn(0.5);
    assert.deepEqual(drawn(0.25 * STEP), [1], 'less than a step is one');
    for (let k = 1; k <= 100; k++)
    {
        assert.deepEqual(drawn(k / 100 * STEP), [], `${k} hundredths of it`);
    }
    assert.deepEqual([drawn(-3 * STEP), drawn(-3.2 * STEP), drawn(-4 * STEP)], [[-3], [], [-4]]);
    assert.deepEqual(gpu.errors, []);
    probe.destroy();
});

test('a bias is held to its number as soon as the GPU is known to, in a draw made before too',
    async()=>{
        const { gpu, probe, play } = device();
        const { createBuffer } = gpu.device;
        gpu.device.createBuffer = (/** @type {any} */ descriptor)=>{
            const made = createBuffer.call(gpu.device, descriptor);
            if (descriptor.size === 512)
            {
                // Both pairs of pixels the trial draws, as of a GPU that clamps either sign.
                const words = new Uint32Array(128);
                words[64] = words[1] = 0xffffffff;
                made.mapAsync = async()=>undefined;
                made.getMappedRange = ()=>words.buffer;
            }
            return made;
        };
        const drawn = ()=>{
            const before = gpu.count('createRenderPipeline');
            play([record('BeginScene'), record('SetRenderTarget', 0, 1),
                record('SetStreamSource', 0, BUFFER, 0, 20), record('SetFVF', 0x102),
                state(D3DRS.DEPTHBIAS, float(0.25)), record('DrawPrimitive', 5, 0, 2),
                record('EndScene')]);
            probe.flush();
            // Without the trial's own two.
            return gpu.of('createRenderPipeline').slice(before)
                .map((/** @type {any} */ { descriptor })=>descriptor)
                .filter((/** @type {any} */ { vertex })=>vertex.entryPoint !== 'vertex')
                .map((/** @type {any} */ { depthStencil })=>depthStencil.depthBiasClamp);
        };
        assert.deepEqual(drawn(), [0]);
        await new Promise(resolve=>setImmediate(resolve));
        assert.deepEqual(drawn(), [0.25]);
        assert.deepEqual(drawn(), []);
        probe.destroy();
    });

test('the report says which pipelines were asked for last, of what and at which frame', ()=>{
    const { probe, play } = device();
    const lately = ()=>/pipelines lately: ([^;]*)/.exec(spentLine())?.[1].split(', ') ?? [];
    /** @param {number} cull @param {boolean} shaded */
    const drawn = (cull, shaded)=>play([record('BeginScene'), record('SetRenderTarget', 0, 1),
        record('SetTexture', 0, TEXTURES[0]), record('SetStreamSource', 0, BUFFER, 0, 20),
        ...shaded ? [record('SetVertexDeclaration', LAYOUT), record('SetVertexShader', VS),
            record('SetPixelShader', PS)] : [record('SetFVF', 0x102)],
        state(D3DRS.CULLMODE, cull), record('DrawPrimitive', 5, 0, 2), record('EndScene')]);
    drawn(1, false);
    drawn(1, true);
    const shown = Number(/a frame shown (\d+)/.exec(spentLine())?.[1] ?? 0);
    assert.match(lately().at(-2) ?? '', new RegExp(`^textured with \\w+ and 2 modules at frame ${
        shown}$`));
    // A shader of the program's is said by what names its bytecode, in any run and build.
    const both = `^[\\da-f]{16}-\\w+ with [\\da-f]{16}-\\w+ and`;
    assert.match(lately().at(-1) ?? '', new RegExp(`${both} 2 modules at frame ${shown}$`));
    drawn(2, true);
    assert.match(lately().at(-1) ?? '', new RegExp(`${both} 0 modules at frame ${shown}$`));
    const before = lately();
    drawn(2, true);
    assert.deepEqual(lately(), before, 'what was there is not said');
    for (const blend of [1, 2, 3, 4, 5, 6, 7, 8, 9])
    {
        play([state(D3DRS.ALPHABLENDENABLE, 1), state(D3DRS.SRCBLEND, blend)]);
        drawn(2, true);
    }
    assert.equal(lately().length, 10);
    probe.destroy();
});

test('another build and another machine have the pipelines made before the first draw', async()=>{
    const first = device('build 1');
    const frames = [1, 2, 3].map(seed=>sceneOf(random(seed)));
    const played = (/** @type {typeof first} */ run)=>{
        frames.forEach(frame=>{
            run.play(frame());
            run.probe.flush();
        });
        run.probe.destroy();
        assert.deepEqual(run.gpu.errors, []);
        return run.ready.figures();
    };
    /** A run that begins with what another kept. @param {Uint8Array | null} bytes */
    const after = async bytes=>{
        const run = device('build 2');
        void run.ready.begin(bytes);
        for (let turn = 0; run.ready.figures().making > 0; turn++)
        {
            assert.ok(turn < 1000, `${run.ready.figures().making} are never made`);
            await new Promise(done=>setImmediate(done));
        }
        return played(run);
    };
    const { asked } = played(first);
    assert.ok(asked > 40, `${asked} pipelines`);
    const next = await after(first.ready.kept());
    assert.deepEqual([next.asked, next.ready, next.refused], [asked, asked, 0]);
    // Recipes alone have all of them: the program's shaders and the fixed stages alike.
    const given = await after(first.ready.recipes());
    // But for two that find out what the GPU does with a depth bias: ours, asked once a device.
    assert.deepEqual([given.asked, given.ready, given.refused], [asked, asked - 2, 0]);
});

test('a shader of version 1 over a flat texture and over a cube is two texts, by two names', ()=>{
    const { gpu, ready, probe, play } = device('a build');
    // ps_1_1: tex t0; mov r0, t0. It says no kind: it reads the one that is bound.
    const [OLD, CUBE] = [700, 701];
    probe.createPixelShader(OLD, Uint32Array.of(0xffff0101, 0x42, 0xb00f0000, 1, 0x800f0000,
        0xb0e40000, 0xffff));
    probe.createCubeTexture(CUBE, 8, 1, 0, A8R8G8B8, 1);
    for (const texture of [TEXTURES[0], CUBE, TEXTURES[0]])
    {
        play([record('BeginScene'), record('SetRenderTarget', 0, 1),
            record('SetTexture', 0, texture), record('SetStreamSource', 0, BUFFER, 0, 20),
            record('SetVertexDeclaration', LAYOUT), record('SetVertexShader', VS),
            record('SetPixelShader', OLD), record('DrawPrimitive', 5, 0, 2), record('EndScene')]);
    }
    probe.flush();
    const { pipelines } = JSON.parse(new TextDecoder().decode(ready.recipes()));
    const names = pipelines.map((/** @type {any} */ [key])=>JSON.parse(key).fragment.module);
    assert.equal(new Set(names).size, 2, names.join(' '));
    const texts = gpu.of('createShaderModule').map((/** @type {any} */ one)=>one.descriptor.code)
        .filter((/** @type {string} */ code)=>code.includes('fn ps_main'));
    assert.ok(texts.some((/** @type {string} */ code)=>code.includes('texture_cube'))
        && texts.some((/** @type {string} */ code)=>code.includes('texture_2d')));
    assert.deepEqual(gpu.errors, []);
    probe.destroy();
});

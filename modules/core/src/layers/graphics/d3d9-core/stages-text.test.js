/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { commandSlot } from '../d3d9/commands.js';
import { createHere } from './live/twin.fixture.mjs';

const XYZ_TEX1 = 0x102;
const [COLOROP, ARG1, ARG2, ALPHAOP, CONSTANT] = [1, 2, 3, 4, 32];
const [TEXTURE_FACTOR, FOG_ENABLE, FOG_MODE, FOG_COLOUR] = [60, 28, 35, 34];
const [CURRENT, TEXTURE, FACTOR] = [1, 2, 3];
/** What an operation is in the text, D3DTOP by number. @type {Record<number, string>} */
const OPERATIONS = { 2: 'a', 3: 'b', 4: 'a*b', 5: '2.0*a*b', 6: '4.0*a*b', 7: 'a+b',
    8: 'fma(a,vec4f(1.0),vec4f(-0.5))+b', 10: 'a-b', 11: 'a+b-a*b', 12: 'mix(b,a,input.color.a)',
    14: 'mix(b,a,tint.a)', 16: 'mix(b,a,current.a)', 18: 'a+a.a*b', 20: 'a+(1.0-a.a)*b',
    25: 'c+a*b', 26: 'mix(b,a,c)' };

/** @param {string} name @param {number[]} args */
const record = (name, ...args)=>
    [commandSlot(name), (args.length + 2) * 4, ...args];
const float = (/** @type {number} */ value)=>
    new Uint32Array(Float32Array.of(value).buffer)[0];

/** The pixels' text of each pipeline a run of commands makes. @param {number[][]} calls */
function texts(calls){
    const gpu = createFakeDevice();
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true });
    for (const id of [7, 8, 9])
    {
        probe.createTexture(id, 4, 4, 1, 0, 21, 1);
    }
    const words = Uint32Array.from(calls.flat());
    probe.input.set(new Uint8Array(words.buffer));
    const objects = calls.filter(one=>one[0] === commandSlot('SetTexture'))
        .map(one=>7 + one[2]);
    assert.equal(probe.replay(words.byteLength, objects), calls.length);
    probe.flush();
    assert.deepEqual(gpu.errors, []);
    const made = gpu.of('createRenderPipeline')
        .map((/** @type {any} */ one)=>one.descriptor.fragment.module.descriptor.code);
    probe.destroy();
    return made;
}
const quad = record('DrawPrimitiveUP', 5, 2, 1, 20, ...[-1, 1].flatMap(x=>
    [-1, 1].flatMap(y=>[float(x), float(y), 0, float(0.25), float(0.5)])));
const stage = (/** @type {number[]} */ ...args)=>record('SetTextureStageState', ...args);
const begin = [record('SetFVF', XYZ_TEX1), record('SetTexture', 0, 0)];

test('a pixel does the operations its draw\'s stages name, and no other', ()=>{
    for (const chained of [false, true])
    {
        const more = chained ? [1, 2].flatMap(i=>[stage(i, COLOROP, 2), stage(i, ARG1, CURRENT),
            stage(i, ALPHAOP, 2), stage(i, ALPHAOP + 1, CURRENT)]) : [];
        for (const [op, text] of Object.entries(OPERATIONS))
        {
            const [code] = texts([...begin, ...more, stage(0, COLOROP, Number(op)),
                stage(0, ARG1, TEXTURE), stage(0, ARG2, FACTOR), stage(0, ALPHAOP, 2),
                stage(0, ALPHAOP + 1, CURRENT), quad]);
            const made = code.slice(code.indexOf('fn stages('));
            assert.ok(made.includes(`color=saturate(${text});`), `${op}: ${made}`);
            assert.equal(made.split('color=saturate(').length - 1, chained ? 3 : 1);
            // The second argument alone is what SELECTARG2 reads.
            assert.equal(made.includes('let a=tex[1];'), op !== '3', made);
        }
    }
});

test('a colour or a constant of the stages is a number still, and an operation a shader', ()=>{
    const same = texts([...begin, stage(0, COLOROP, 4), stage(0, ARG2, FACTOR), quad,
        record('SetRenderState', TEXTURE_FACTOR, 0x80402010), quad,
        stage(0, CONSTANT, 0x11223344), quad]);
    assert.equal(same.length, 1);
    const fogged = texts([...begin, quad, record('SetRenderState', FOG_ENABLE, 1), quad,
        record('SetRenderState', FOG_COLOUR, 0xff00ff), quad,
        record('SetRenderState', FOG_MODE, 3), quad, stage(0, COLOROP, 7), quad,
        record('SetRenderState', FOG_ENABLE, 0), stage(0, COLOROP, 4), quad]);
    assert.equal(fogged.length, 4);
    assert.equal(new Set(fogged).size, 4);
});

/** ps_2_0: oC0 = tex2D(s1, t0). */
const SAMPLING = Uint32Array.of(0xffff0200, 0x0200001f, 0x80000000, 0xb00f0000, 0x0200001f,
    0x90000000, 0xa00f0801, 0x03000042, 0x800f0000, 0xb0e40000, 0xa0e40801, 0x02000001, 0x800f0800,
    0x80e40000, 0xffff);

test('a level bias under a pixel shader is a number of the draw\'s, and a read adds it', ()=>{
    const gpu = createFakeDevice();
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true });
    probe.createTexture(7, 4, 4, 1, 0, 21, 1);
    probe.createPixelShader(8, SAMPLING);
    const bias = (/** @type {number} */ to)=>record('SetSamplerState', 1, 8, float(to));
    const calls = [record('SetFVF', XYZ_TEX1), record('SetPixelShader', 0),
        record('SetTexture', 1, 1), quad, bias(-1), quad, bias(2.5), quad, bias(0), quad];
    const words = Uint32Array.from(calls.flat());
    probe.input.set(new Uint8Array(words.buffer));
    assert.equal(probe.replay(words.byteLength, [8, 7]), calls.length);
    probe.flush();
    const made = gpu.of('createRenderPipeline')
        .map((/** @type {any} */ one)=>one.descriptor.fragment.module.descriptor.code);
    assert.deepEqual(made.map((/** @type {string} */ code)=>
        code.includes('textureSampleBias(tex1,samp1,s0.xy,bank.sampling[1].bias)')), [false, true]);
    const sent = gpu.of('writeBuffer').map((/** @type {any} */ call)=>
        new Uint32Array(call.bytes.slice().buffer)).map((/** @type {Uint32Array} */ all)=>[...all]);
    for (const one of [-1, 2.5])
    {
        assert.ok(sent.some((/** @type {number[]} */ all)=>all.includes(float(one))), `${one}`);
    }
    assert.deepEqual(gpu.errors, []);
    probe.destroy();
});

/**
 * A device whose commands are played as a program's, and what its pipelines ask for counted.
 *
 * @param {object} [options]
 */
function playing(options){
    const gpu = createFakeDevice();
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true, ...options });
    return { gpu, probe, play: (/** @type {number[][]} */ ...calls)=>{
        const words = Uint32Array.from(calls.flat());
        probe.input.set(new Uint8Array(words.buffer));
        const objects = calls.filter(one=>one[0] === commandSlot('SetTexture')).map(()=>7);
        assert.equal(probe.replay(words.byteLength, objects), calls.length);
        probe.flush();
    } };
}
const CULL = 22;

test('an address mode WebGPU has not is a number of the draw\'s, and a read goes by it', ()=>{
    const gpu = createFakeDevice();
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true });
    probe.createTexture(7, 4, 4, 1, 0, 21, 1);
    probe.createPixelShader(8, SAMPLING);
    const set = (/** @type {number} */ state, /** @type {number} */ to)=>
        record('SetSamplerState', 1, state, to);
    const calls = [record('SetFVF', XYZ_TEX1), record('SetPixelShader', 0),
        record('SetTexture', 1, 1), quad, set(1, 5), quad, set(1, 4), set(4, 0xff00ff00), quad,
        set(4, 0), quad, set(1, 1), set(4, 0x80ffffff), quad];
    const words = Uint32Array.from(calls.flat());
    probe.input.set(new Uint8Array(words.buffer));
    assert.equal(probe.replay(words.byteLength, [8, 7]), calls.length);
    probe.flush();
    assert.deepEqual(gpu.errors, []);
    // Once mirrored and with a colour at its end it is read by numbers; black needs none.
    assert.deepEqual(gpu.of('createRenderPipeline')
        .map((/** @type {any} */ one)=>one.descriptor.fragment.module.descriptor.code)
        .map((/** @type {string} */ code)=>[code.includes('abs(s0.xy)'),
            code.includes('bank.sampling[1].border,false || (s0.x < 0.0)'),
            code.includes('vec4f(0.0),false || (s0.x < 0.0)')]),
    [[false, false, false], [true, false, false], [true, true, false], [false, false, true]]);
    probe.destroy();
});

test('a program of version 1 reads a cube and then a volume, each by its own layout', ()=>{
    const gpu = createFakeDevice();
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true });
    probe.createCubeTexture(7, 4, 1, 0, 21, 1);
    probe.createVolumeTexture(9, 4, 4, 4, 1, 0, 21, 1);
    // ps_1_1: tex t0; mov r0, t0
    probe.createPixelShader(8, Uint32Array.of(0xffff0101, 66, 0xb00f0000, 1, 0x800f0000,
        0xb0e40000, 0xffff));
    const calls = [record('SetFVF', XYZ_TEX1), record('SetPixelShader', 0),
        record('SetTexture', 0, 1), quad, record('SetTexture', 0, 2), quad];
    const words = Uint32Array.from(calls.flat());
    probe.input.set(new Uint8Array(words.buffer));
    assert.equal(probe.replay(words.byteLength, [8, 7, 9]), calls.length);
    probe.flush();
    assert.deepEqual(gpu.errors, []);
    assert.deepEqual(gpu.of('createBindGroupLayout').flatMap((/** @type {any} */ one)=>
        one.descriptor.entries.flatMap((/** @type {any} */ entry)=>
            entry.texture?.viewDimension ?? [])).filter((/** @type {string} */ kind)=>
        kind !== '2d'), ['cube', '3d']);
    probe.destroy();
});

test('a shader\'s module is there for the next pipeline of it, however long after', t=>{
    t.mock.timers.enable({ apis: ['Date'] });
    const now = t.mock.method(performance, 'now', ()=>Date.now());
    const { gpu, probe, play } = playing();
    play(record('SetFVF', XYZ_TEX1), quad);
    const made = gpu.count('createShaderModule');
    t.mock.timers.tick(3_600_000);
    play(quad);
    play(record('SetRenderState', CULL, 1), quad);
    assert.equal(gpu.count('createRenderPipeline'), 2);
    assert.equal(gpu.count('createShaderModule'), made, 'an hour later');
    assert.equal(probe.stats.moduleEvictions, 0);
    assert.deepEqual(gpu.errors, []);
    probe.destroy();
    now.mock.restore();
});

/** D3DTOP_MODULATE and the three after. */
const [A, B, C, D] = [4, 5, 6, 7];
/** The text of the vertices of the same draws. */
const verticesText = ()=>{
    const { gpu, probe, play } = playing();
    probe.createTexture(7, 4, 4, 1, 0, 21, 1);
    play(...begin, quad);
    probe.destroy();
    return gpu.of('createRenderPipeline')[0].descriptor.vertex.module.descriptor.code;
};

test('past the room for modules the one asked for longest ago goes, and no other', ()=>{
    // Room for the vertices' and three of the pixels', by what the first of each are.
    const sizes = [A, B, C].map(op=>texts([...begin, stage(0, COLOROP, op), quad])[0].length);
    const { gpu, probe, play } = playing({ moduleBytes: 4 * 400_000 + 1000
        + 100 * (verticesText().length + sizes.reduce((sum, one)=>sum + one, 0)) });
    probe.createTexture(7, 4, 4, 1, 0, 21, 1);
    play(record('SetFVF', XYZ_TEX1));
    let made = gpu.count('createShaderModule');
    /** The modules made for a pipeline of an operation. @param {number} op @param {number} cull */
    const madeFor = (op, cull)=>{
        play(record('SetTexture', 0, 0), stage(0, COLOROP, op),
            record('SetRenderState', CULL, cull), quad);
        const before = made;
        made = gpu.count('createShaderModule');
        return made - before;
    };
    assert.equal(madeFor(A, 1), 2, 'the vertices\' and the pixels\'');
    assert.deepEqual([madeFor(B, 1), madeFor(C, 1)], [1, 1]);
    assert.equal(madeFor(A, 2), 0, 'asked for again');
    assert.equal(probe.stats.moduleEvictions, 0);
    assert.equal(madeFor(D, 1), 1);
    assert.equal(probe.stats.moduleEvictions, 1);
    assert.deepEqual([madeFor(A, 3), madeFor(C, 2), madeFor(D, 2)], [0, 0, 0], 'all but one');
    assert.equal(madeFor(B, 2), 1, 'which went');
    assert.deepEqual(gpu.errors, []);
    probe.destroy();
});

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { D3DRS } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { edge, frame, record, word } from './d3d9-scenes.mjs';

const vs = Uint32Array.of(0xfffe0200,
    0x0200001f, 0x80000000, 0x900f0000, 0x0200001f, 0x80000005, 0x900f0001,
    0x02000001, 0xc00f0000, 0x90e40000, 0x02000001, 0xe00f0000, 0x90e40001, 65535);
/** @param {any} op */
const ps = op=>Uint32Array.of(0xffff0200, 0x0200001f, 0x80000000, 0xb00f0000,
    0x0200001f, 0x90000000, 0xa00f0800, 0x03000000 | op, 0x800f0000, 0xb0e40000, 0xa0e40800,
    0x02000001, 0x800f0800, 0x80e40000, 65535);
const draw = record('DrawPrimitiveUP', 5, 2, 1, 20, ...[
    -1, 1, 0.1, 0, 0, 1, 1, 0.1, 1, 0, -1, -1, 0.1, 0, 1, 1, -1, 0.1, 1, 1,
].map(word));
/** @param {number} key @param {number} value */
const state = (key, value)=>record('SetSamplerState', 0, key, value);
/** @param {any} hr */
function ok(hr){
    if (hr !== 0)
    {
        throw new Error('D3D9 sampler setup, HRESULT ' + hr);
    }
}
/** @param {any} device @param {Uint8Array} ram @param {number} base @param {any} rust */
export function samplerScenes(device, ram, base, rust){
    const /** @type {any} */ vertex = {}, /** @type {any} */ sample = {},
        /** @type {any} */ level = {}, owner = {};
    ok(device.CreateVertexShader(vs, vertex));
    ok(device.CreatePixelShader(ps(66), sample));
    ok(device.CreatePixelShader(ps(95), level));
    ok(device.CreateTexture(8, 8, 4, 0, 21, 1, owner));
    rust.createVertexShader(811, vs);
    rust.createPixelShader(812, ps(66));
    rust.createPixelShader(813, ps(95));
    rust.createTexture(814, 8, 8, 4, 0, 21, 1);
    const { texture } = /** @type {any} */ (owner);
    for (let i = 0; i < 4; i++)
    {
        /** @type {any} */
        const lock = {};
        ok(texture.LockRect(i, lock, null, 0));
        const size = 8 >> i;
        const bytes = new Uint8Array(size * lock.Pitch);
        for (let y = 0; y < size; y++)
        {
            for (let x = 0; x < size; x++)
            {
                bytes.set([i*64, y*24, x*24, 255], y*lock.Pitch+x*4);
            }
        }
        ram.set(bytes, lock.pBits - base);
        ok(texture.UnlockRect(i));
        rust.uploadTexture(814, i, bytes, lock.Pitch);
    }
    /** @param {string} name @param {any} asked */
    function scene(name, asked){
        const { lod = 0, min = 1, mip = 1, max = 0, explicit = false, bound = true,
            bias = 0 } = /** @type {any} */ (asked);
        const id = bound ? 814 : 0;
        const shader = explicit ? 813 : 812;
        return { ...frame(name, record('SetFVF', 0x102), record('SetVertexShader', 811),
            record('SetPixelShader', shader), record('SetTexture', 0, id),
            state(1, 3), state(2, 3), state(5, 1), state(6, min), state(7, mip), state(9, max),
            state(10, 4), state(8, word(bias)), draw, state(8, 0), record('SetTexture', 0, 0),
            record('SetPixelShader', 0), record('SetVertexShader', 0)),
        ids: [811, shader, id, 0, 0, 0],
        objects: [vertex.shader, explicit ? level.shader : sample.shader,
            bound ? texture : null, null, null, null],
        prepare(){
            texture.SetLOD(lod);
            rust.setLOD(814, lod);
        } };
    }
    const outside = record('DrawPrimitiveUP', 5, 2, 1, 20, ...[
        -1, 1, 0.1, -0.5, -0.5, 1, 1, 0.1, 1.5, -0.5,
        -1, -1, 0.1, -0.5, 1.5, 1, -1, 0.1, 1.5, 1.5,
    ].map(word));
    /** @param {string} name */
    function fixed(name, { lod = 0, mip = 1, max = 0, mode = 1, bias = 0, filter = 1 }){
        return { ...frame(name, record('SetFVF', 0x102), record('SetTexture', 0, 814),
            state(1, mode), state(2, mode), state(4, 0xff876543), state(5, filter),
            state(6, filter), state(7, mip), state(8, word(bias)), state(9, max), outside,
            state(4, 0), state(8, 0), state(9, 0), record('SetTexture', 0, 0)),
        ids: [814, 0], objects: [texture, null],
        prepare(){
            texture.SetLOD(lod);
            rust.setLOD(814, lod);
        } };
    }
    return [scene('lod-implicit', { lod: 1 }), scene('lod-explicit', { lod: 1, explicit: true }),
        scene('lod-maxmip', { max: 2 }), scene('lod-no-mips', { max: 2, lod: 1, mip: 0 }),
        scene('lod-no-aniso', { min: 3, mip: 0 }), scene('unbound-sampler', { bound: false }),
        // A read of its own level takes it from a far part of the picture: 5 is past the last.
        ...[1, 2, 5].flatMap(bias=>[scene('bias-implicit-' + bias, { bias: bias + 3 }),
            scene('bias-explicit-' + bias, { bias, explicit: true })]),
        fixed('fixed-mip-level', { max: 2, lod: 1 }),
        fixed('fixed-no-mip', { max: 2, lod: 1, mip: 0 }),
        fixed('fixed-mip-bias', { bias: 6 }),
        ...[1, 2, 3, 4, 5].map(mode=>fixed('fixed-address-' + mode, { mode })),
        fixed('fixed-linear-mirror', { mode: 2, filter: 2 }),
        ...transformScenes(device, rust, texture, vertex.shader, sample.shader),
        ...footprintScenes(device, ram, base, rust, vertex.shader, sample.shader)];
}

/**
 * The red/green ramp identifies both sampled coordinates. Keep z, w and y
 * distinct so dividing a shader output by the COUNT component is visible.
 *
 * @param {any} device @param {any} rust @param {any} texture @param {any} vertex
 * @param {any} sample
 */
function transformScenes(device, rust, texture, vertex, sample){
    const shaders = new Map([[0, null], [811, vertex], [812, sample]]);
    const legacy = Uint32Array.of(0xfffe0101,
        31, 0x80000000, 0x900f0000, 31, 0x80000005, 0x900f0001,
        1, 0xc00f0000, 0x90e40000, 1, 0xe00f0000, 0x90e40001, 1, 0xe00f0001, 0x90e40001, 65535);
    /** @type {any} */
    const vs11 = {};
    ok(device.CreateVertexShader(legacy, vs11));
    rust.createVertexShader(818, legacy);
    shaders.set(818, vs11.shader);
    for (const [id, tokens] of [
        [819, [0xffff0101, 64, 0xb00f0000, 1, 0x800f0000, 0xb0e40000, 65535]],
        [820, [0xffff0200, 0x0200001f, 0x80000000, 0xb00f0003,
            0x02000001, 0x800f0800, 0xb0e40003, 65535]],
        [815, [0xffff0101, 66, 0xb00f0000, 1, 0x800f0000, 0xb0e40000, 65535]],
        [816, [0xffff0104, 66, 0x800f0000, 0xb0e40000, 65535]],
        // texld r0, t0_dw.xyw; and texcrd r0.rgb, t0.xyw; phase; texld r0, r0_dz
        [821, [0xffff0104, 66, 0x800f0000, 0xbaf40000, 65535]],
        [822, [0xffff0104, 64, 0x80070000, 0xb0f40000, 0xfffd,
            66, 0x800f0000, 0x89e40000, 65535]],
        [817, [0xffff0103, 66, 0xb00f0000, 67, 0xb00f0001, 0xb0e40000,
            1, 0x800f0000, 0xb0e40001, 65535]],
    ])
    {
        /** @type {any} */
        const out = {};
        const code = Uint32Array.from(/** @type {any} */ (tokens));
        ok(device.CreatePixelShader(code, out));
        rust.createPixelShader(id, code);
        shaders.set(/** @type {any} */ (id), out.shader);
    }
    /** @param {number} stage @param {number} sx @param {number} tx @param {number} q */
    const matrix = (stage, sx, tx, q)=>record('SetTransform', 16+stage, 1,
        ...[sx, 0, 0, 0, 0, 1, 0, 0, tx, 0, q, 0, 0, 0, 0, 1].map(word));
    /** @param {number} i @param {number} k @param {number} v */
    const tss = (i, k, v)=>record('SetTextureStageState', i, k, v);
    /** @param {string} name @param {number} vsId @param {number} psId @param {number} flags */
    function scene(name, vsId, psId, flags, { w = 2, screen = false } = {}){
        const bump = psId === 817;
        const stage = bump ? 1 : 0;
        const vertices = [[-1, 1], [1, 1], [-1, -1], [1, -1]].flatMap(([x, y])=>{
            const pos = screen ? [(x+1)*edge/2, (1-y)*edge/2, 0.1, 1] : [x, y, 0.1];
            const q = vsId === 818 ? 1.5 + x*0.5 : w;
            return [...pos, x > 0 ? 0.93 : 0.15, y > 0 ? 0.21 : 0.87, 0.5, q].map(word);
        });
        const layout = screen ? 0x20104 : vsId ? 0x20102 : 0x102;
        const geometry = vsId || screen
            ? record('DrawPrimitiveUP', 5, 2, 1, vertices.length, ...vertices) : draw;
        return { ...frame('transform-'+name, record('SetFVF', layout),
            record('SetVertexShader', vsId), record('SetPixelShader', psId),
            record('SetTexture', 0, 814), record('SetTexture', 1, bump ? 814 : 0),
            state(1, 3), state(2, 3), state(5, 1), state(6, 1), state(7, 0), state(9, 0),
            tss(stage, 11, 0), tss(stage, 24, flags), matrix(stage, 0.5, 0.25, 2),
            geometry, matrix(stage, 1, 0, 1), tss(stage, 24, 0), tss(stage, 11, stage),
            record('SetTexture', 0, 0), record('SetTexture', 1, 0),
            record('SetPixelShader', 0), record('SetVertexShader', 0)),
        ids: [vsId, psId, 814, bump ? 814 : 0, 0, 0, 0, 0],
        objects: [shaders.get(vsId), shaders.get(psId), texture, bump ? texture : null,
            null, null, null, null],
        prepare(){
            texture.SetLOD(0);
            rust.setLOD(814, 0);
        } };
    }
    /**
     * A shifted view and normal-only input distinguish generation from
     * passthrough. Also exercise the texture matrix and a high PS input.
     *
     * @param {string} name @param {number} mode @param {number} psId
     */
    function camera(name, mode, psId, { normalize = false, flags = 0, scale = 1,
        withUV = false, withNormal = true } = {})
    {
        const index = psId === 820 ? 3 : 0;
        const layout = 2 | (withNormal ? 16 : 0) | (withUV ? 256 : 0);
        const data = [[2, -2], [-2, -2], [0, 2]].flatMap(([x, y])=>[
            x, y, 0.125, ...(withNormal ? [0.71, 0.27, 0.63] : []),
            ...(withUV ? [0.2, 0.9] : []),
        ].map(word));
        /** @param {number} kind @param {number} sx @param {number} shift */
        const turn = (kind, sx, shift)=>record('SetTransform', kind, 1,
            ...[sx, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, shift, shift, 0, 1].map(word));
        /** @param {any} value */
        const normalizeState = value=>record('SetRenderState', D3DRS.NORMALIZENORMALS, value);
        const sampleId = psId === 819 || psId === 820 ? 0 : 814;
        return { ...frame('camera-'+name, record('SetFVF', layout), record('SetPixelShader', psId),
            record('SetTexture', 0, sampleId), state(1, 3), state(2, 3), state(5, 1), state(6, 1),
            turn(256, scale, 0.2), turn(2, 1, 0.2), normalizeState(Number(normalize)),
            tss(index, 11, mode << 16 | index), tss(index, 24, flags), matrix(index, 0.5, 0.25, 2),
            record('DrawPrimitiveUP', 5, 1, 1, data.length * 4 / 3, ...data),
            matrix(index, 1, 0, 1), tss(index, 24, 0), tss(index, 11, index), normalizeState(0),
            turn(256, 1, 0), turn(2, 1, 0), record('SetTexture', 0, 0),
            record('SetPixelShader', 0)),
        ids: [psId, sampleId, 0, 0],
        objects: [shaders.get(psId), sampleId ? texture : null, null, null] };
    }
    return [
        scene('fixed-count2', 0, 0, 2),
        scene('fixed-count3-project', 0, 0, 0x103),
        scene('fixed-count4-zero', 0, 0, 0x104),
        scene('fixed-count1-project', 0, 0, 0x101),
        scene('xyzrhw-fixed', 0, 0, 0x103, { screen: true }),
        scene('fixed-ps11', 0, 815, 0x103),
        scene('fixed-ps13-bump', 0, 817, 0x103),
        scene('fixed-ps20', 0, 812, 0x103),
        scene('vs-fixed', 811, 0, 0x102),
        scene('vs-ps11-count2', 811, 815, 0x102),
        scene('vs-ps11-no-count', 811, 815, 0x100),
        scene('vs-ps11-zero', 811, 815, 0x103, { w: 0 }),
        scene('vs11-ps11-varying-w', 818, 815, 0x102),
        scene('vs11-ps13-bump', 818, 817, 0x102),
        scene('vs-ps14', 811, 816, 0x102),
        scene('vs-ps14-dw', 818, 821, 0),
        scene('vs-ps14-dz', 818, 822, 0),
        scene('vs-ps20', 811, 812, 0x102),
        camera('position', 2, 819),
        camera('normal', 1, 819),
        camera('reflect', 3, 819),
        camera('sphere', 4, 819),
        camera('normal-inverse', 1, 819, { scale: 1.5 }),
        camera('normal-normalized', 1, 819, { normalize: true, scale: 1.5 }),
        camera('normal-fallback', 1, 819, { withNormal: false }),
        camera('normal-high-input', 1, 820, { withUV: true }),
        camera('normal-fixed', 1, 0, { withUV: true }),
        camera('normal-projected', 1, 0, { flags: 0x103, withUV: true }),
        camera('normal-ps11', 1, 815, { flags: 0x103, withUV: true }),
        camera('normal-ps20', 1, 812, { flags: 0x103, withUV: true }),
    ];
}

/**
 * An oblique footprint crosses multiple texels along U but stays under one
 * along V. A constant colour per level would hide the footprint error.
 *
 * @param {any} device @param {any} ram @param {number} base @param {any} rust
 * @param {any} vertex @param {any} sample
 */
function footprintScenes(device, ram, base, rust, vertex, sample){
    /** @type {any} */
    const fixture = {};
    ok(device.CreateTexture(256, 256, 9, 0, 21, 1, fixture));
    const { texture } = fixture;
    rust.createTexture(830, 256, 256, 9, 0, 21, 1);
    texture.SetLOD(2);
    rust.setLOD(830, 2);
    for (let i = 2; i < 9; i++)
    {
        /** @type {any} */
        const lock = {};
        ok(texture.LockRect(i, lock, null, 0));
        const size = 256 >> i;
        const bytes = new Uint8Array(size * lock.Pitch);
        for (let y = 0; y < size; y++)
        {
            for (let x = 0; x < size; x++)
            {
                bytes.set([i*27, (x ^ y) & 1 ? 232 : 32, x*83 & 255, 255], y*lock.Pitch+x*4);
            }
        }
        ram.set(bytes, lock.pBits - base);
        ok(texture.UnlockRect(i));
        rust.uploadTexture(830, i, bytes, lock.Pitch);
    }
    const slant = record('DrawPrimitiveUP', 5, 2, 1, 20, ...[
        -1, 1, 0.1, 0, 0, 1, 1, 0.1, 5.3, 0.25,
        -1, -1, 0.1, 0.2, 0.7, 1, -1, 0.1, 5.5, 0.95,
    ].map(word));
    return [4, 1, 8, 2].map(n=>({
        ...frame('lod-oblique-' + n, record('SetFVF', 0x102), record('SetVertexShader', 811),
            record('SetPixelShader', 812), record('SetTexture', 0, 830),
            state(1, 1), state(2, 1), state(5, 2), state(6, n === 1 ? 2 : 3),
            state(7, 2), state(9, 0), state(10, n), slant,
            record('SetTexture', 0, 0), record('SetPixelShader', 0), record('SetVertexShader', 0)),
        ids: [811, 812, 830, 0, 0, 0], objects: [vertex, sample, texture, null, null, null],
    }));
}

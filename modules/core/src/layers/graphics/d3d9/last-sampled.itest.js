/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a shader draw takes of the draw before it (`prepareProgram`, `LastSampled`), as a gate:
 * seeded programs played on devices that keep it and on devices that work it out at every draw
 * (`keepStates` and `keepSampled` false), and all the GPU was asked compared, call by call.
 *
 * Every setter that raises a mark (`DrawMarks`) is in them, and what moves with no setter
 * called: a texture's texels written, by a lock or a device context, its level of detail, one
 * drawn into, let go of while bound; sRGB honoured or not; two devices by turns. So is what
 * raises none and still is the draw's: its place in the buffers. Direct3D 8's the same way.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3DFMT_INDEX, D3DRS, D3DSBT, D3DPT, D3DTS, D3DTSS } from '../d3d8/constants.js';
import { srgbHonoured } from '../d3d8/render.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { D3DDECLTYPE, D3DDECLUSAGE } from './declaration.js';
import { D3DFMT, D3DPOOL, D3DRS as D3DRS9, D3DUSAGE, D3D_OK } from './constants.js';
import { D3DISSUE, D3DQUERYTYPE, createDirect3D9 } from './device.js';
import {
    PARAMETERS, RAM_BASE, dst, linesOf, machine, op, random, sameLines, src,
} from './kept-draws.fixture.js';
import { D3DLOCK_NO_DIRTY_UPDATE } from './resources.js';
import { D3DSAMP } from './samplerstates.js';
import { FVF } from '../webgpu/internal/vertexformat.js';
import { END_TOKEN, OPCODE, REGISTER, SHADER_KIND, versionToken } from './shader.js';

const SEEDS = 80;
/** D3DVERTEXTEXTURESAMPLER0. */
const VERTEX_SAMPLER = 257;

const { COLOROUT, CONST, INPUT, OUTPUT, RASTOUT, SAMPLER, TEMP, TEXTURE } = REGISTER;
/** Dimensions as a dcl names them: 2 is 2d, 3 cube. @param {number} dimension @param {number} index */
const dclSampler = (dimension, index)=>[op(OPCODE.DCL, 2), (0x80000000 | dimension << 27) >>> 0,
    dst(SAMPLER, index)];
/** @param {number} usage @param {number} type @param {number} register */
const dcl = (usage, type, register)=>[op(OPCODE.DCL, 2), (0x80000000 | usage) >>> 0,
    dst(type, register)];
/** @param {number} into @param {number} sampler */
const sample = (into, sampler)=>[op(OPCODE.TEX, 3), dst(TEMP, into), src(TEXTURE, 0),
    src(SAMPLER, sampler)];
const out = [op(OPCODE.MOV, 2), dst(COLOROUT, 0), src(TEMP, 0), END_TOKEN];

const VERTEX = [
    [versionToken(SHADER_KIND.VERTEX, 2, 0), ...dcl(D3DDECLUSAGE.POSITION, INPUT, 0),
        op(OPCODE.MOV, 2), dst(RASTOUT, 0), src(INPUT, 0), END_TOKEN],
    // Its position moved by a texel of its own sampler.
    [versionToken(SHADER_KIND.VERTEX, 3, 0), ...dcl(D3DDECLUSAGE.POSITION, INPUT, 0),
        ...dcl(D3DDECLUSAGE.POSITION, OUTPUT, 0), ...dclSampler(2, 0),
        op(OPCODE.TEXLDL, 3), dst(TEMP, 0), src(INPUT, 0), src(SAMPLER, 0),
        op(OPCODE.ADD, 3), dst(OUTPUT, 0), src(INPUT, 0), src(TEMP, 0), END_TOKEN],
];
const PIXEL = [
    [versionToken(SHADER_KIND.PIXEL, 2, 0), ...dcl(0, TEXTURE, 0), ...dclSampler(2, 0),
        ...sample(0, 0), op(OPCODE.ADD, 3), dst(TEMP, 0), src(TEMP, 0), src(CONST, 1), ...out],
    [versionToken(SHADER_KIND.PIXEL, 2, 0), ...dcl(0, TEXTURE, 0), ...dclSampler(2, 0),
        ...dclSampler(3, 1), ...sample(0, 0), ...sample(1, 1),
        op(OPCODE.ADD, 3), dst(TEMP, 0), src(TEMP, 0), src(TEMP, 1), ...out],
    // ps_1_1: tex t0; mov r0, t0, whose sampler has no dimension of its own.
    [versionToken(SHADER_KIND.PIXEL, 1, 1), 0x00000042, 0xb00f0000, 0x00000001, 0x800f0000,
        0xb0e40000, END_TOKEN],
];

/** The textures a program has, by its slots: made so, and made again so. */
const TEXTURES = [
    { format: D3DFMT.A8R8G8B8, levels: 3, usage: 0, pool: D3DPOOL.MANAGED },
    { format: D3DFMT.L8, levels: 1, usage: 0, pool: D3DPOOL.MANAGED },
    { format: D3DFMT.A8R8G8B8, levels: 3, usage: 0, pool: D3DPOOL.MANAGED },
    { format: D3DFMT.A8R8G8B8, levels: 1, usage: D3DUSAGE.RENDERTARGET, pool: D3DPOOL.DEFAULT },
    { format: D3DFMT.A8R8G8B8, levels: 0, usage: D3DUSAGE.AUTOGENMIPMAP, pool: D3DPOOL.MANAGED },
    { format: D3DFMT.A8R8G8B8, levels: 2, usage: 0, pool: D3DPOOL.MANAGED, cube: true },
];
const TARGET = 3;

/** Positions, each vertex another; a stride of 32 skips every second. */
const VERTICES = Float32Array.from({ length: 4 * 24 }, (_, k)=>(k % 4 === 3 ? 1 : k % 7 / 7));

/** @param {number} value */
const floatBits = value=>new Uint32Array(Float32Array.of(value).buffer)[0];

/** Scaled, and the depth moved: no two of them come to one projection. @param {number} by */
const matrix = by=>Float32Array.from({ length: 16 }, (_, k)=>(k === 14 ? by / 4 : k === 15 ? 1
    : k % 5 ? 0 : by));
/** @param {number} r */
const colour = r=>({ r, g: 0.5, b: 0.25, a: 1 });
/** What the fixed function reads, both APIs' calls. @param {any} device @param {(below: number) => number} next */
const fixedStep = (device, next)=>ok([
    ()=>device.SetTransform([D3DTS.VIEW, D3DTS.TEXTURE0][next(2)], matrix(1 + next(3))),
    ()=>device.MultiplyTransform([D3DTS.PROJECTION, D3DTS.TEXTURE0][next(2)],
        matrix(next(2) ? 2 : 0.5)),
    ()=>device.SetMaterial({ Diffuse: colour(next(3)), Ambient: colour(0), Specular: colour(0),
        Emissive: colour(0), Power: 0 }),
    ()=>device.SetLight(0, { Type: 1 + next(3), Diffuse: colour(1), Specular: colour(0),
        Ambient: colour(0), Position: { x: 0, y: 0, z: next(3) },
        Direction: { x: 0, y: 0, z: 1 }, Range: 10, Falloff: 1, Attenuation0: 1, Attenuation1: 0,
        Attenuation2: 0, Theta: 0.5, Phi: 1 }),
    ()=>device.LightEnable(0, next(2) === 0),
    ()=>device.SetClipPlane(0, [next(2), 0, 0, 1 + next(2)])][next(6)]());
/** @type {[number, number[]][]} */
const RENDERING = [[D3DRS.ALPHATESTENABLE, [0, 1]], [D3DRS.ALPHAREF, [0, 90, 200]],
    [D3DRS.ALPHABLENDENABLE, [0, 1]], [D3DRS.CLIPPLANEENABLE, [0, 1]],
    [D3DRS.LIGHTING, [0, 1]], [D3DRS.CULLMODE, [1, 2, 3]]];
/** @param {any} device @param {(below: number) => number} next */
const renderStep = (device, next)=>{
    const [name, values] = RENDERING[next(RENDERING.length)];
    ok(device.SetRenderState(name, values[next(values.length)]));
};
/** @param {any} device @param {(below: number) => number} next */
const viewportStep = (device, next)=>ok(device.SetViewport({ X: next(2), Y: 0,
    Width: 2 + next(2), Height: 4, MinZ: 0, MaxZ: 1 }));

/** @param {number} hr @param {string} [what] */
const ok = (hr, what)=>assert.equal(hr, D3D_OK, what);

/**
 * A device with the textures and shaders above, and the steps a program takes on it.
 *
 * @param {ReturnType<typeof machine>} on @param {(below: number) => number} next
 */
const player = ({ services, ram }, next)=>{
    /** @type {any} */
    const made = {};
    ok(createDirect3D9(services).CreateDevice(PARAMETERS, made));
    const { device } = made;
    ok(device.CreateVertexBuffer(VERTICES.byteLength, 0, 0, D3DPOOL.MANAGED, made));
    const { buffer } = made;
    ram.set(new Uint8Array(VERTICES.buffer), buffer.base - RAM_BASE);
    const indices = [0, 1].map(first=>{
        ok(device.CreateIndexBuffer(12, 0, D3DFMT_INDEX.INDEX16, D3DPOOL.MANAGED, made));
        ram.set(new Uint8Array(Uint16Array.of(first, 1, 2, 0, 2, 1).buffer),
            made.buffer.base - RAM_BASE);
        return made.buffer;
    });
    const declarations = [D3DDECLTYPE.FLOAT4, D3DDECLTYPE.FLOAT3].map(Type=>{
        ok(device.CreateVertexDeclaration([{ Stream: 0, Offset: 0, Type, Method: 0,
            Usage: D3DDECLUSAGE.POSITION, UsageIndex: 0 }], made));
        return made.declaration;
    });
    /** @param {string} call @param {number[]} tokens */
    const shader = (call, tokens)=>{
        ok(device[call](tokens, made));
        return made.shader;
    };
    // The fixed function's vertex stage among them, before a pixel shader.
    const vertex = [...VERTEX.map(tokens=>shader('CreateVertexShader', tokens)), null, null];
    // And none before the fixed function's: with neither shader, a draw of its own kind.
    const pixel = [...PIXEL.map(tokens=>shader('CreatePixelShader', tokens)), null, null, null];
    /** @param {typeof TEXTURES[number]} one */
    const texture = ({ format, levels, usage, pool, cube })=>{
        ok(cube ? device.CreateCubeTexture(4, levels, usage, format, pool, made)
            : device.CreateTexture(4, 4, levels, usage, format, pool, made));
        return made.cube ?? made.texture;
    };
    const slots = TEXTURES.map(one=>{
        delete made.cube;
        return texture(one);
    });
    const bindAll = ()=>{
        ok(device.SetStreamSource(0, buffer, 0, 16));
        ok(device.SetIndices(indices[0]));
        ok(device.SetVertexDeclaration(declarations[0]));
        ok(device.SetVertexShader(vertex[0]));
        ok(device.SetPixelShader(pixel[0]));
    };
    bindAll();
    ok(device.CreateStateBlock(D3DSBT.ALL, made));
    const { block } = made;
    ok(device.GetRenderTarget(0, made));
    let back = made.surface;
    const depthOf = ()=>{
        ok(device.CreateDepthStencilSurface(8, 8, D3DFMT.D24S8, made));
        return made.surface;
    };
    let depth = depthOf();
    const extrasOf = ()=>[D3DFMT.A8R8G8B8, D3DFMT.A16B16G16R16F].map(format=>{
        ok(device.CreateRenderTarget(8, 8, format, false, made));
        return made.surface;
    });
    let extras = extrasOf();
    ok(device.CreateQuery(D3DQUERYTYPE.OCCLUSION, made));
    const { query } = made;
    let counting = false;
    const count = ()=>{
        counting = !counting;
        return query.Issue(counting ? D3DISSUE.BEGIN : D3DISSUE.END);
    };
    const samplers = [0, 0, 1, VERTEX_SAMPLER];
    const states = [[D3DSAMP.MIPMAPLODBIAS, [0, 0.5, -1].map(floatBits)],
        [D3DSAMP.ADDRESSU, [1, 3, 4, 5]], [D3DSAMP.BORDERCOLOR, [0, 0xff00ff00]],
        [D3DSAMP.MINFILTER, [1, 2]], [D3DSAMP.MIPFILTER, [0, 1, 2]],
        [D3DSAMP.SRGBTEXTURE, [0, 1]], [D3DSAMP.MAXMIPLEVEL, [0, 1]]];
    const draw = ()=>{
        const topology = [D3DPT.TRIANGLELIST, D3DPT.TRIANGLESTRIP][next(8) >> 2 & next(2)];
        ok(next(3) ? device.DrawPrimitive(topology, 0, 1)
            : device.DrawIndexedPrimitive(topology, 0, 0, 3, next(2) * 3, 1));
    };
    // More than one: a target sampled is copied before each draw into it.
    const draws = ()=>Array.from({ length: 1 + next(3) }, draw);
    /** @type {Record<string, () => void>} */
    const steps = {
        draw,
        bind(){
            const slot = next(slots.length + 1);
            ok(device.SetTexture(samplers[next(4)], slots[slot] ?? null));
        },
        state(){
            const [name, values] = /** @type {[number, number[]]} */ (states[next(states.length)]);
            ok(device.SetSamplerState(samplers[next(4)], name, values[next(values.length)]));
        },
        projected: ()=>ok(device.SetTextureStageState(0, D3DTSS.TEXTURETRANSFORMFLAGS,
            [0, 0x103][next(2)])),
        shader(){
            if (next(2) === 0)
            {
                ok(device.SetVertexShader(vertex[next(vertex.length)]));
            }
            else
            {
                ok(device.SetPixelShader(pixel[next(pixel.length)]));
            }
        },
        // What a draw does not sample by, and what is no preparation's at all.
        beside(){
            ok([()=>device.SetRenderState(D3DRS.TEXTUREFACTOR, next(3)),
                ()=>(next(2) ? device.SetVertexDeclaration(declarations[next(2)])
                    : device.SetFVF([FVF.XYZ, FVF.XYZ | FVF.DIFFUSE,
                        FVF.XYZRHW][next(3)])),
            ][next(2)]());
        },
        place(){
            ok([()=>device.SetStreamSource(0, buffer, next(3) * 16, 16),
                ()=>device.SetIndices(indices[next(2)])][next(2)]());
        },
        stride: ()=>ok(device.SetStreamSource(0, buffer, 0, [16, 32][next(2)])),
        instanced: ()=>ok(device.SetStreamSourceFreq(0, [1, 0x40000002, 0x40000003][next(3)])),
        render: ()=>renderStep(device, next),
        constant: ()=>ok(device.SetPixelShaderConstantF(next(2), Float32Array.of(next(4), 0, 0, 1),
            1)),
        viewport: ()=>viewportStep(device, next),
        fixed: ()=>fixedStep(device, next),
        world: ()=>ok(device.SetTransform(D3DTS.WORLD, matrix(1 + next(3)))),
        /** Into a texture, bound as it may be, and back: the format has an alpha there. */
        target(){
            ok(slots[TARGET].GetSurfaceLevel(0, made));
            const { surface } = made;
            ok(device.SetRenderTarget(0, surface));
            draws();
            ok(device.SetRenderTarget(0, back));
            surface.release();
        },
        scissor(){
            ok([()=>device.SetRenderState(D3DRS9.SCISSORTESTENABLE, next(4) ? 1 : 0),
                ()=>device.SetScissorRect({ left: next(2), top: next(2), right: 3 + next(2),
                    bottom: 3 + next(6) }),
                // The target there is: no other, but the rectangles are all of it again.
                ()=>device.SetRenderTarget(0, back)][next(3)]());
        },
        /** What a frame records between two draws, with nothing set. */
        between(){
            ok([()=>device.Clear(0, null, 1, next(1 << 24), 1, 0),
                ()=>device.Clear(1, [{ x1: 0, y1: 0, x2: 1 + next(3), y2: 2 }], 1, 0xff00ff, 1, 0),
                ()=>device.StretchRect(back, null, extras[0], null, 0),
                count][next(4)]());
        },
        /** A second target, of another format or none, which no shader here writes. */
        extra(){
            const surface = [null, ...extras][next(3)];
            ok(device.SetRenderTarget(1, surface));
        },
        depth: ()=>ok(device.SetDepthStencilSurface(next(2) ? depth : null)),
        write(){
            const slot = [0, 1, 2, 4][next(4)];
            /** @type {any} */
            const lock = {};
            const level = slot === 0 ? next(3) : 0;
            ok(slots[slot].LockRect(level, lock));
            ram[lock.pBits - RAM_BASE] = next(256);
            ok(slots[slot].UnlockRect(level));
        },
        // Written with no dirty update, which reaches the GPU as the managed ones are let go of.
        evict(){
            /** @type {any} */
            const lock = {};
            ok(slots[0].LockRect(0, lock, null, D3DLOCK_NO_DIRTY_UPDATE));
            ram[lock.pBits - RAM_BASE] = next(256);
            ok(slots[0].UnlockRect(0));
            ok(device.EvictManagedResources());
        },
        lod: ()=>void slots[[0, 2, 5][next(3)]].SetLOD(next(3)),
        // Let go of where it is bound, and another in its slot: the binding keeps the first.
        remake(){
            const slot = next(slots.length);
            slots[slot].release();
            delete made.cube;
            slots[slot] = texture(TEXTURES[slot]);
        },
        into(){
            ok(slots[TARGET].GetSurfaceLevel(0, made));
            const { surface } = made;
            ok(device.SetRenderTarget(0, surface));
            ok(device.Clear(0, null, 1, next(1 << 24), 1, 0));
            ok(device.SetRenderTarget(0, back));
            surface.release();
        },
        srgb(){
            srgbHonoured.value = !srgbHonoured.value;
        },
        capture: ()=>ok(block.Capture()),
        apply: ()=>ok(block.Apply()),
        reset(){
            if (counting)
            {
                ok(count());
            }
            for (const stage of [0, 1, VERTEX_SAMPLER])
            {
                ok(device.SetTexture(stage, null));
            }
            // A block holds what it captured, a render target too: captured without.
            ok(block.Capture());
            slots[TARGET].release();
            back.release();
            ok(device.SetDepthStencilSurface(null));
            depth.release();
            ok(device.SetRenderTarget(1, null));
            extras.forEach(surface=>surface.release());
            ok(device.EndScene());
            ok(device.Reset(PARAMETERS), 'Reset');
            ok(device.BeginScene());
            ok(device.GetRenderTarget(0, made));
            back = made.surface;
            depth = depthOf();
            extras = extrasOf();
            slots[TARGET] = texture(TEXTURES[TARGET]);
            bindAll();
        },
    };
    return { device, steps };
};
/** Direct3D 8's: v0 and v5 in stream zero, and its shader, m4x4 oPos, v0, c0; mul oD0, v5, c4. */
const DECLARATION_8 = [0x20000000, 0x40020000, 0x40040005, 0xffffffff];
const VERTEX_8 = [versionToken(SHADER_KIND.VERTEX, 1, 1), 0x00000014, 0xc00f0000, 0x90e40000,
    0xa0e40000, 0x00000005, 0xd00f0000, 0x90e40005, 0xa0e40004, END_TOKEN];
/** ps_1_1: tex t0, and t1 as well; mov r0, t0. */
const PIXEL_8 = [PIXEL[2], [versionToken(SHADER_KIND.PIXEL, 1, 1), 0x00000042, 0xb00f0000,
    0x00000042, 0xb00f0001, 0x00000005, 0x800f0000, 0xb0e40000, 0xb0e40001, END_TOKEN]];

/** `player`, on Direct3D 8. @type {typeof player} */
const player8 = ({ services, ram }, next)=>{
    /** @type {any} */
    const made = {};
    ok(createDirect3D8(services).CreateDevice(PARAMETERS, made));
    const { device } = made;
    ok(device.CreateVertexBuffer(16 * 3, 0, 0, D3DPOOL.MANAGED, made));
    const { buffer } = made;
    ram.set(new Uint8Array(VERTICES.buffer, 0, 64), buffer.base - RAM_BASE);
    // The last two formats of the fixed function's, before a pixel shader or none.
    const vertex = [0, 0, FVF.XYZ, FVF.XYZ | FVF.DIFFUSE];
    const pixel = [0, 0, 0];
    /** One of the first two shaders of a kind, made again. @param {number} which */
    const makeVertex = which=>{
        ok(device.CreateVertexShader(DECLARATION_8, VERTEX_8, made));
        vertex[which] = made.handle;
    };
    /** @param {number} which */
    const makePixel = which=>{
        ok(device.CreatePixelShader(PIXEL_8[which], made));
        pixel[which] = made.handle;
    };
    [0, 1].forEach(which=>{
        makeVertex(which);
        makePixel(which);
    });
    ok(device.GetRenderTarget(made));
    let back = made.surface;
    /** @type {any[]} */
    let targets = [];
    const makeTargets = ()=>{
        ok(device.CreateRenderTarget(8, 8, D3DFMT.A8R8G8B8, false, made));
        targets = [made.surface];
        ok(device.CreateDepthStencilSurface(8, 8, D3DFMT.D24S8, made));
        targets.push(made.surface);
    };
    makeTargets();
    /** @param {number} slot */
    const texture = slot=>{
        const { format, levels, pool, cube } = TEXTURES[slot];
        delete made.cube;
        ok(cube ? device.CreateCubeTexture(4, levels, 0, format, pool, made)
            : device.CreateTexture(4, 4, levels, 0, format, pool, made));
        return made.cube ?? made.texture;
    };
    const kinds = [0, 1, 2, 5];
    const slots = kinds.map(texture);
    const bindAll = ()=>{
        ok(device.SetStreamSource(0, buffer, 16));
        ok(device.SetVertexShader(vertex[0]));
        ok(device.SetPixelShader(pixel[0]));
    };
    bindAll();
    ok(device.CreateStateBlock(D3DSBT.ALL, made));
    const block = made.handle;
    const states = [[D3DTSS.MIPMAPLODBIAS, [0, 0.5, -1].map(floatBits)],
        [D3DTSS.ADDRESSU, [1, 3, 4]], [D3DTSS.BORDERCOLOR, [0, 0xff00ff00]],
        [D3DTSS.MINFILTER, [1, 2]], [D3DTSS.MIPFILTER, [0, 1, 2]],
        [D3DTSS.TEXTURETRANSFORMFLAGS, [0, 0x103]]];
    const draw = ()=>void device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1);
    return { device, steps: {
        draw,
        bind: ()=>ok(device.SetTexture(next(2), slots[next(slots.length + 1)] ?? null)),
        state(){
            const [name, values] = /** @type {[number, number[]]} */ (states[next(states.length)]);
            ok(device.SetTextureStageState(next(2), name, values[next(values.length)]));
        },
        shader(){
            ok(next(2) ? device.SetPixelShader(pixel[next(3)])
                : device.SetVertexShader(vertex[next(4)]));
        },
        // Let go of while bound: the next draw has none, till another is set.
        unmake(){
            const which = next(2);
            if (next(2))
            {
                ok(device.SetPixelShader(pixel[which]));
                draw();
                ok(device.DeletePixelShader(pixel[which]));
                draw();
                makePixel(which);
                return;
            }
            ok(device.SetVertexShader(vertex[which]));
            draw();
            ok(device.DeleteVertexShader(vertex[which]));
            draw();
            makeVertex(which);
            ok(device.SetVertexShader(vertex[which]));
        },
        fixed: ()=>fixedStep(device, next),
        render: ()=>renderStep(device, next),
        viewport: ()=>viewportStep(device, next),
        world: ()=>ok(device.SetTransform(D3DTS.WORLD, matrix(1 + next(3)))),
        target(){
            ok(device.SetRenderTarget(targets[0], next(2) ? targets[1] : null));
            draw();
            ok(device.SetRenderTarget(back, null));
        },
        beside: ()=>ok(device.SetRenderState(D3DRS.TEXTUREFACTOR, next(3))),
        write(){
            /** @type {any} */
            const lock = {};
            const slot = next(3);
            ok(slots[slot].LockRect(0, lock));
            ram[lock.pBits - RAM_BASE] = next(256);
            ok(slots[slot].UnlockRect(0));
        },
        lod: ()=>void slots[[0, 2, 3][next(3)]].SetLOD(next(3)),
        remake(){
            const slot = next(slots.length);
            slots[slot].release();
            slots[slot] = texture(kinds[slot]);
        },
        capture: ()=>ok(device.CaptureStateBlock(block)),
        apply: ()=>ok(device.ApplyStateBlock(block)),
        reset(){
            back.release();
            targets.forEach(surface=>surface.release());
            ok(device.EndScene());
            ok(device.Reset(PARAMETERS), 'Reset');
            ok(device.BeginScene());
            ok(device.GetRenderTarget(made));
            back = made.surface;
            makeTargets();
            bindAll();
        },
    } };
};
/** How often each step is taken, beside the others. @type {[string, number][]} */
const OFTEN = [['draw', 60], ['bind', 14], ['state', 8], ['projected', 2], ['shader', 6],
    ['unmake', 2], ['beside', 4], ['scissor', 6], ['between', 3], ['place', 14], ['constant', 8],
    ['render', 5], ['stride', 2], ['instanced', 2], ['viewport', 3], ['fixed', 16], ['world', 3],
    ['target', 2], ['depth', 2], ['extra', 2], ['write', 5], ['lod', 4], ['evict', 2],
    ['remake', 3], ['into', 2], ['capture', 2], ['apply', 2], ['reset', 1], ['srgb', 1]];
const OFTEN_IN_ALL = OFTEN.reduce((sum, [, often])=>sum + often, 0);

/**
 * @param {number} seed @param {boolean} keep @param {typeof player} make
 */
async function play(seed, keep, make){
    const next = random(seed);
    srgbHonoured.value = true;
    const on = machine({ keepSampled: keep, keepStates: keep });
    const players = [make(on, next), make(on, next)];
    for (let frame = 0; frame < 4; frame++)
    {
        players.forEach(({ device })=>ok(device.BeginScene()));
        for (let step = 0; step < 90; step++)
        {
            // Runs of one device's steps, and the other's between.
            const { steps } = players[next(8) === 0 ? 1 : 0];
            let roll = next(OFTEN_IN_ALL);
            const [name] = OFTEN.find(([, often])=>(roll -= often) < 0) ?? OFTEN[0];
            steps[name]?.();
        }
        for (const { device } of players)
        {
            ok(device.EndScene());
            ok(device.Present());
            await device.idle();
        }
    }
    assert.deepEqual(on.gpu.errors, [], `seed ${seed}: the GPU refused nothing`);
    const told = players.map(({ device })=>device.diagnostics())
        .map(({ whole, sampled })=>({ ...whole, ...sampled }));
    return { lines: linesOf(on.gpu.calls), told: Object.fromEntries(Object.keys(told[0])
        .map(name=>[name, told[0][name] + told[1][name]])) };
}

for (const [api, make] of Object.entries({ 'Direct3D 9': player, 'Direct3D 8': player8 }))
{
    test(`${api}: a draw that takes what the last one sampled asks the GPU for what it would have`
        + ' worked out', async t=>{
        t.after(()=>{
            srgbHonoured.value = true;
        });
        /** @type {Record<string, number>} */
        const taken = { draws: 0 };
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            const kept = await play(seed, true, make);
            const own = await play(seed, false, make);
            sameLines(kept.lines, own.lines, `seed ${seed}`);
            const { made, ...rest } = own.told;
            assert.ok(made > 0 && Object.values(rest).every(count=>count === 0), 'nothing kept');
            for (const [name, count] of Object.entries(kept.told))
            {
                taken[name] = (taken[name] ?? 0) + count;
            }
            taken.draws += kept.lines.filter(line=>line.startsWith('{"op":"draw')).length;
        }
        t.diagnostic(JSON.stringify(taken));
        // Or it compared a renderer that keeps nothing, or one nothing changes under.
        assert.ok(taken.kept > taken.draws * 0.15 && taken.made > taken.draws * 0.2
            && taken.settled > taken.draws * 0.1 && taken.contents > SEEDS
            && taken.samplings > SEEDS && taken.lists > SEEDS / 2, JSON.stringify(taken));
    });
}

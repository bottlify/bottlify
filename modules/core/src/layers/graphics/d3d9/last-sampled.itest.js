/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a shader draw takes of the draw before it (`LastSampled`), as a gate: seeded programs
 * played on devices that keep it and on devices that work it out at every draw
 * (`keepSampled: false`), and all the GPU was asked compared, call by call.
 *
 * Every way a texture or a sampler moves with no draw between is in them: bound, bound again,
 * its texels written, its level of detail set, drawn into, let go of while bound and another
 * made; sampler states of pixel and vertex samplers; shaders switched; a state block; a Reset;
 * two devices by turns. Direct3D 8's own calls the same way.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceRooms, testScratch } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { D3DRS, D3DSBT, D3DPT, D3DTSS } from '../d3d8/constants.js';
import { srgbHonoured } from '../d3d8/render.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { D3DDECLTYPE, D3DDECLUSAGE } from './declaration.js';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3DUSAGE, D3D_OK } from './constants.js';
import { createDirect3D9 } from './device.js';
import { D3DSAMP } from './samplerstates.js';
import { END_TOKEN, OPCODE, REGISTER, SHADER_KIND, versionToken } from './shader.js';

const RAM_BASE = 0x40000000;
const RAM_SIZE = 4 << 20;
const SEEDS = 40;
/** D3DVERTEXTEXTURESAMPLER0. */
const VERTEX_SAMPLER = 257;

/** @param {number} type @param {number} index */
const dst = (type, index)=>(0x80000000 | ((type & 7) << 28) | ((type & 0x18) << 8)
    | (0xf << 16) | index) >>> 0;
/** @param {number} type @param {number} index */
const src = (type, index)=>(0x80000000 | ((type & 7) << 28) | ((type & 0x18) << 8)
    | (0xe4 << 16) | index) >>> 0;
/** @param {number} opcode @param {number} length */
const op = (opcode, length)=>((length << 24) | opcode) >>> 0;
const { COLOROUT, INPUT, OUTPUT, RASTOUT, SAMPLER, TEMP, TEXTURE } = REGISTER;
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
        ...sample(0, 0), ...out],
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

/** @param {number} seed */
const random = seed=>{
    let state = seed;
    return (/** @type {number} */ below)=>{
        state = Math.imul(state, 1664525) + 1013904223 | 0;
        return (state >>> 16) % below;
    };
};

/** @param {number} value */
const floatBits = value=>new Uint32Array(Float32Array.of(value).buffer)[0];

/**
 * A line for each thing the GPU was asked: an object by its number, bytes by their values.
 *
 * @param {any[]} calls
 */
const linesOf = calls=>calls.map(call=>JSON.stringify(call, (key, value)=>{
    if (key === 'label')
    {
        // It names a shader by a number counted over every device there was.
        return undefined;
    }
    if (typeof value?.id === 'string')
    {
        return value.id;
    }
    if (ArrayBuffer.isView(value))
    {
        const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        return `${bytes.length}:${Buffer.from(bytes).toString('base64')}`;
    }
    return value instanceof ArrayBuffer || value instanceof SharedArrayBuffer
        ? `${value.byteLength}:${Buffer.from(value).toString('base64')}` : value;
}));

/** What both APIs' devices are made over. @param {boolean} keepSampled */
const machine = keepSampled=>{
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    const ram = new Uint8Array(RAM_SIZE);
    let next = RAM_BASE;
    const services = { ...deviceRooms(), backend, guest: portOver(ram, {}, 4, RAM_BASE),
        vertexShaderVersion: { major: 3, minor: 0 }, pixelShaderVersion: { major: 3, minor: 0 },
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler',
            id: `sampler ${JSON.stringify(descriptor)}`, descriptor }),
        allocate: (/** @type {number} */ bytes)=>{
            const address = next;
            next += bytes + 0x100;
            return address;
        },
        keepSampled };
    return { gpu, services, ram };
};
const PARAMETERS = { swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: 8,
    backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8, enableAutoDepthStencil: false };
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
    ok(device.CreateVertexBuffer(16 * 3, 0, 0, D3DPOOL.MANAGED, made));
    const { buffer } = made;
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
    const vertex = VERTEX.map(tokens=>shader('CreateVertexShader', tokens));
    const pixel = PIXEL.map(tokens=>shader('CreatePixelShader', tokens));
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
        ok(device.SetVertexDeclaration(declarations[0]));
        ok(device.SetVertexShader(vertex[0]));
        ok(device.SetPixelShader(pixel[0]));
    };
    bindAll();
    ok(device.CreateStateBlock(D3DSBT.ALL, made));
    const { block } = made;
    ok(device.GetRenderTarget(0, made));
    let back = made.surface;
    const samplers = [0, 0, 1, VERTEX_SAMPLER];
    const states = [[D3DSAMP.MIPMAPLODBIAS, [0, 0.5, -1].map(floatBits)],
        [D3DSAMP.ADDRESSU, [1, 3, 4, 5]], [D3DSAMP.BORDERCOLOR, [0, 0xff00ff00]],
        [D3DSAMP.MINFILTER, [1, 2]], [D3DSAMP.MIPFILTER, [0, 1, 2]],
        [D3DSAMP.SRGBTEXTURE, [0, 1]], [D3DSAMP.MAXMIPLEVEL, [0, 1]]];
    const draw = ()=>ok(device.DrawPrimitive([D3DPT.TRIANGLELIST, D3DPT.TRIANGLESTRIP][
        next(8) >> 2 & next(2)], 0, 1));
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
        // What a draw does not sample by: the version moves, the bindings beside textures,
        // or what its pieces are made of again.
        beside(){
            ok([()=>device.SetRenderState(D3DRS.TEXTUREFACTOR, next(3)),
                ()=>device.SetStreamSource(0, buffer, next(2) * 16, 16),
                ()=>device.SetVertexDeclaration(declarations[next(2)])][next(3)]());
        },
        write(){
            const slot = [0, 1, 2, 4][next(4)];
            /** @type {any} */
            const lock = {};
            const level = slot === 0 ? next(3) : 0;
            ok(slots[slot].LockRect(level, lock));
            ram[lock.pBits - RAM_BASE] = next(256);
            ok(slots[slot].UnlockRect(level));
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
            for (const stage of [0, 1, VERTEX_SAMPLER])
            {
                ok(device.SetTexture(stage, null));
            }
            // A block holds what it captured, a render target too: captured without.
            ok(block.Capture());
            slots[TARGET].release();
            back.release();
            ok(device.EndScene());
            ok(device.Reset(PARAMETERS), 'Reset');
            ok(device.BeginScene());
            ok(device.GetRenderTarget(0, made));
            back = made.surface;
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
    ok(device.CreateVertexShader(DECLARATION_8, VERTEX_8, made));
    const vertex = made.handle;
    const pixel = PIXEL_8.map(tokens=>{
        ok(device.CreatePixelShader(tokens, made));
        return made.handle;
    });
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
        ok(device.SetVertexShader(vertex));
        ok(device.SetPixelShader(pixel[0]));
    };
    bindAll();
    ok(device.CreateStateBlock(D3DSBT.ALL, made));
    const block = made.handle;
    const states = [[D3DTSS.MIPMAPLODBIAS, [0, 0.5, -1].map(floatBits)],
        [D3DTSS.ADDRESSU, [1, 3, 4]], [D3DTSS.BORDERCOLOR, [0, 0xff00ff00]],
        [D3DTSS.MINFILTER, [1, 2]], [D3DTSS.MIPFILTER, [0, 1, 2]],
        [D3DTSS.TEXTURETRANSFORMFLAGS, [0, 0x103]]];
    return { device, steps: {
        draw: ()=>ok(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1)),
        bind: ()=>ok(device.SetTexture(next(2), slots[next(slots.length + 1)] ?? null)),
        state(){
            const [name, values] = /** @type {[number, number[]]} */ (states[next(states.length)]);
            ok(device.SetTextureStageState(next(2), name, values[next(values.length)]));
        },
        shader: ()=>ok(device.SetPixelShader(pixel[next(2)])),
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
            ok(device.EndScene());
            ok(device.Reset(PARAMETERS), 'Reset');
            ok(device.BeginScene());
            bindAll();
        },
    } };
};
/** How often each step is taken, in a hundred. @type {[string, number][]} */
const OFTEN = [['draw', 43], ['bind', 14], ['state', 10], ['projected', 2], ['shader', 6],
    ['beside', 5], ['write', 5], ['lod', 4], ['remake', 3], ['into', 2], ['capture', 2],
    ['apply', 2], ['reset', 1], ['srgb', 1]];

/**
 * @param {number} seed @param {boolean} keep @param {typeof player} make
 */
async function play(seed, keep, make){
    const next = random(seed);
    srgbHonoured.value = true;
    const on = machine(keep);
    const players = [make(on, next), make(on, next)];
    for (let frame = 0; frame < 4; frame++)
    {
        players.forEach(({ device })=>ok(device.BeginScene()));
        for (let step = 0; step < 90; step++)
        {
            // Runs of one device's steps, and the other's between.
            const { steps } = players[next(8) === 0 ? 1 : 0];
            let roll = next(100);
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
    const sampled = players.map(({ device })=>device.diagnostics().sampled);
    return { lines: linesOf(on.gpu.calls),
        samplings: sampled.reduce((sum, one)=>sum + one.samplings, 0),
        lists: sampled.reduce((sum, one)=>sum + one.lists, 0) };
}

/** @param {string[]} kept @param {string[]} own @param {string} label */
const sameLines = (kept, own, label)=>{
    const at = own.findIndex((line, k)=>line !== kept[k]);
    assert.ok(at < 0, `${label}, call ${at}:\n${kept[at]?.slice(0, 400)}\nfor\n${
        own[at]?.slice(0, 400)}`);
    assert.equal(kept.length, own.length, label);
};

for (const [api, make] of Object.entries({ 'Direct3D 9': player, 'Direct3D 8': player8 }))
{
    test(`${api}: a draw that takes what the last one sampled asks the GPU for what it would have`
        + ' worked out', async t=>{
        t.after(()=>{
            srgbHonoured.value = true;
        });
        const taken = { samplings: 0, lists: 0, draws: 0 };
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            const kept = await play(seed, true, make);
            const own = await play(seed, false, make);
            sameLines(kept.lines, own.lines, `seed ${seed}`);
            assert.deepEqual([own.samplings, own.lists], [0, 0], 'nothing kept');
            taken.samplings += kept.samplings;
            taken.lists += kept.lists;
            taken.draws += kept.lines.filter(line=>line.startsWith('{"op":"draw"')).length;
        }
        // Or it compared a renderer that keeps nothing, or one nothing changes under.
        assert.ok(taken.lists > taken.draws * 0.2 && taken.samplings > taken.lists + SEEDS
            && taken.samplings < taken.draws * 0.9, JSON.stringify(taken));
    });
}

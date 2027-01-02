/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Direct3D 9 program shaped like a game's scene, where `d3d9-frames-program.mjs` is shaped like
 * its transport: every frame a pass into a texture and one onto the back buffer, each of draws
 * by shader out of vertex and index buffers. One draw in `kinds` kinds: its vertices written into
 * a dynamic buffer under a lock or lying in a managed one, its pair of textures out of eight with
 * levels of detail of their own, its sampler states, and its constants changed, fractions among
 * them; its blend by a constant, a stencil, a scissor, one kind counted by an occlusion query.
 * `kinds`, `textures` and `materials` make it a level's: a hundred draws, no two of one pair of
 * textures, by many pixel shaders, as a game's walls and props are.
 * Frames without end, or `frames` and ExitProcess(0); a step's number where a call failed.
 *
 *     node tools/fixtures/d3d9-scene-program.mjs OUT.exe [FRAMES] [DRAWS] [RESERVE_MB]
 *
 * `RESERVE_MB`: address space taken before the program's own, which puts what it allocates past
 * 2^30, where Chrome's V8 makes an object of an address (`buildExe`).
 */

import { writeFileSync } from 'node:fs';
import {
    IDIRECT3D9_SLOTS, IDIRECT3DDEVICE9_SLOTS, IDIRECT3DQUERY9_SLOTS,
    IDIRECT3DSTATEBLOCK9_SLOTS, IDIRECT3DTEXTURE9_SLOTS, IDIRECT3DVERTEXBUFFER9_SLOTS,
} from '../../modules/core/src/layers/graphics/d3d9/interfaces.js';
import { isMain } from '../lib/common.mjs';
import { at, held, u32, widthProgram } from './width-program.mjs';

/** @param {readonly [string, number, string?][]} slots @param {string} name */
const slotIn = (slots, name)=>{
    const index = slots.findIndex(([entry])=>entry === name);
    if (index < 0)
    {
        throw new Error(`no method ${name}`);
    }
    return 3 + index;
};
/** @param {number} value */
const floatBits = value=>new Uint32Array(Float32Array.of(value).buffer)[0];
/** @param {number[]} words */
const dwords = (...words)=>words.flatMap(u32);

/** vs_2_0: the position moved by c0, the coordinates handed on. */
const VERTEX_SHADER = [0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000, // dcl_position v0
    0x0200001f, 0x80000005, 0x900f0001, //                                dcl_texcoord v1
    0x03000002, 0xc00f0000, 0x90e40000, 0xa0e40000, //                    add oPos, v0, c0
    0x02000001, 0xe00f0000, 0x90e40001, 0x0000ffff]; //                   mov oT0, v1
/** ps_2_0: two textures and c0 multiplied. */
const PIXEL_SHADER = [0xffff0200, 0x0200001f, 0x80000000, 0xb00f0000, //  dcl t0
    0x0200001f, 0x90000000, 0xa00f0800, 0x0200001f, 0x90000000, 0xa00f0801, // dcl_2d s0, s1
    0x03000042, 0x800f0000, 0xb0e40000, 0xa0e40800, //                    texld r0, t0, s0
    0x03000042, 0x800f0001, 0xb0e40000, 0xa0e40801, //                    texld r1, t0, s1
    0x03000005, 0x800f0000, 0x80e40000, 0x80e40001, //                    mul r0, r0, r1
    0x03000005, 0x800f0000, 0x80e40000, 0xa0e40000, //                    mul r0, r0, c0
    0x02000001, 0x800f0800, 0x80e40000, 0x0000ffff]; //                   mov oC0, r0

const [WIDTH, HEIGHT] = [64, 32];
/** A position and a coordinate: XYZ | TEX1. */
const [STRIDE, FORMAT] = [20, 0x102];
const QUAD = [[-1, 1], [1, 1], [-1, -1], [1, -1]];
const VERTICES = QUAD.flatMap(([x, y])=>[x, y, 0.5, (x + 1) / 2, (1 - y) / 2].map(floatBits));
const [DYNAMIC, WRITE_ONLY] = [0x200, 8];
const [DEFAULT_POOL, MANAGED, SYSTEM] = [0, 1, 2];
const [DISCARD, NO_OVERWRITE] = [0x2000, 0x1000];
const [ARGB, INDEX16, RENDER_TARGET] = [21, 101, 1];
const [MIN_FILTER, MAG_FILTER, MIP_FILTER, LOD_BIAS] = [6, 5, 7, 8];
const [SOURCE_BLEND, TARGET_BLEND, ALPHA_BLEND, STENCIL, STENCIL_REFERENCE, SCISSOR_TEST,
    BLEND_FACTOR, SLOPE_BIAS, DEPTH_BIAS] = [19, 20, 27, 52, 57, 174, 193, 175, 195];
/** `FORMAT` as a vertex declaration. */
const DECLARATION = [0, 2, 12 << 16, 1 | 5 << 16, 0xff, 17];
/** D3DBLEND_BLENDFACTOR; its inverse is the next. */
const BY_FACTOR = 14;
const OCCLUSION = 9;
/** The kind an occlusion query counts, asked and not waited for. */
const QUERIED = 7;
const LEVELS = 4;

/** `PIXEL_SHADER` with a constant of its own defined, which makes it another. @param {number} k */
const materialShader = k=>[PIXEL_SHADER[0], 0x05000051, 0xa00f0001, floatBits(k), 0, 0, 0,
    ...PIXEL_SHADER.slice(1)];

/**
 * @param {{ frames?: number, draws?: number, reserve?: number, high?: boolean,
 *     kinds?: number, textures?: number, materials?: number,
 *     dynamics?: number, unseen?: number, streamed?: number, decals?: boolean }} [shape]
 *     `draws` a pass, by the whole `kinds`: the quads the dynamic buffer holds too; `materials`,
 *     how many pixel shaders the draws go round; `dynamics`, how many dynamic buffers their
 *     moving vertices lie in; `unseen`, textures written and never drawn, as most of a level
 *     loaded is: what each was lent waits at the graphics worker for good
 *     `streamed`, textures written each frame in system memory and copied to those drawn with,
 *     and the pass's target stretched into one: how a game brings its textures in as it goes
 *     `decals`, every third draw with a depth bias and a slope, both fractions, as what lies on a
 *     wall has; and the vertices by a declaration in place of the format's word
 * @returns {Uint8Array}
 */
export function d3d9SceneProgram({ frames = 0x7fffffff, draws = 60, reserve = 0,
    high = false, kinds = 12, textures: count = 8, materials = 1,
    dynamics = 1, unseen = 0, streamed = 0, decals = false } = {})
{
    const textures = Array.from({ length: count }, (_, k)=>`texture${k}`);
    const shaders = Array.from({ length: materials }, (_, k)=>`ps${k}`);
    const moving = Array.from({ length: dynamics }, (_, k)=>`moving${k}`);
    const loads = Array.from({ length: streamed }, (_, k)=>`load${k}`);
    const pointers = ['window', 'direct3d', 'device', 'back', 'scene', 'sceneTexture', 'half',
        'halfSurface', ...moving, 'skins', 'still', 'indices', 'vs', 'query', 'unseen', 'states',
        'declaration',
        ...loads, ...shaders, ...textures];
    return widthProgram(32, {
        reserve,
        high,
        room: 0x4000 + kinds * (decals ? 0xd80 : 0xc00) & ~0xfff,
        imports: { 'USER32.dll': ['CreateWindowExA'], 'KERNEL32.dll': ['ExitProcess'],
            'D3D9.dll': ['Direct3DCreate9'] },
        text: { staticClass: 'STATIC' },
        data: {
            ...Object.fromEntries(pointers.map(name=>[name, 4])),
            // A back buffer of X8R8G8B8 and a depth buffer of D24S8.
            present: dwords(WIDTH, HEIGHT, 22, 1, 0, 0, 1, 0, 1, 1, 75, 0, 0, 0x80000000),
            vertexCode: dwords(...VERTEX_SHADER),
            elements: dwords(...DECLARATION),
            ...Object.fromEntries(shaders.map((name, k)=>[`${name}Code`,
                dwords(...materialShader(k))])),
            constants: kinds * 16,
            locked: 8,
            samples: 4,
            box: dwords(4, 4, 40, 20),
            frames: dwords(frames), draws: 4,
        },
    }, w=>{
        let step = 0;
        const checked = ()=>{
            step++;
            w.test();
            w.jump('jz', `ok${step}`);
            w.call('ExitProcess', [step]);
            w.label(`ok${step}`);
        };
        /** @param {string} name @param {import('./width-program.mjs').Argument[]} args */
        const device = (name, ...args)=>
            w.method('device', slotIn(IDIRECT3DDEVICE9_SLOTS, name), args);
        /** @param {string} name @param {import('./width-program.mjs').Argument[]} args */
        const made = (name, ...args)=>{
            device(name, ...args);
            checked();
        };
        const buffer = (/** @type {string} */ name)=>slotIn(IDIRECT3DVERTEXBUFFER9_SLOTS, name);
        const texture = (/** @type {string} */ name)=>slotIn(IDIRECT3DTEXTURE9_SLOTS, name);
        /** Words into a buffer under a lock. @type {(name: string, offset: number,
         *     words: number[], flags: number) => void} */
        const fill = (name, offset, words, flags)=>{
            w.method(name, buffer('Lock'), [offset, words.length * 4, at('locked'), flags]);
            words.forEach((word, k)=>w.storeThrough('locked', k * 4, word));
            w.method(name, buffer('Unlock'), []);
        };

        w.call('CreateWindowExA', [0, at('staticClass'), 0, 0x90000000, 0, 0, WIDTH, HEIGHT, 0, 0,
            0, 0]);
        w.keep('window');
        w.keep('present', 28);
        w.call('Direct3DCreate9', [32]);
        w.keep('direct3d');
        w.method('direct3d', slotIn(IDIRECT3D9_SLOTS, 'CreateDevice'), [0, 1, held('window'), 0x40,
            at('present'), at('device')]);
        checked();
        made('GetRenderTarget', 0, at('back'));
        made('CreateTexture', WIDTH, HEIGHT, 1, RENDER_TARGET, ARGB, DEFAULT_POOL,
            at('sceneTexture'), 0);
        w.method('sceneTexture', texture('GetSurfaceLevel'), [0, at('scene')]);
        checked();
        moving.forEach(name=>made('CreateVertexBuffer', kinds * 4 * STRIDE, DYNAMIC | WRITE_ONLY,
            0, DEFAULT_POOL, at(name), 0));
        made('CreateVertexBuffer', kinds * 4 * STRIDE, DYNAMIC | WRITE_ONLY, 0, DEFAULT_POOL,
            at('skins'), 0);
        made('CreateVertexBuffer', kinds * 4 * STRIDE, WRITE_ONLY, 0, MANAGED, at('still'), 0);
        made('CreateIndexBuffer', 12, WRITE_ONLY, INDEX16, MANAGED, at('indices'), 0);
        fill('indices', 0, [0x00010000, 0x00020002, 0x00030001], 0);
        for (let kind = 0; kind < kinds; kind++)
        {
            fill('still', kind * 4 * STRIDE, VERTICES, 0);
        }
        textures.forEach((name, k)=>{
            made('CreateTexture', 16, 16, LEVELS, 0, ARGB, MANAGED, at(name), 0);
            for (let level = 0; level < LEVELS; level++)
            {
                w.method(name, texture('LockRect'), [level, at('locked'), 0, 0]);
                w.method(name, texture('UnlockRect'), [level]);
            }
            w.method(name, texture('SetLOD'), [k % 3]);
        });
        for (let k = 0; k < unseen; k++)
        {
            made('CreateTexture', 32, 32, 1, 0, ARGB, MANAGED, at('unseen'), 0);
            w.method('unseen', texture('LockRect'), [0, at('locked'), 0, 0]);
            w.method('unseen', texture('UnlockRect'), [0]);
        }
        if (unseen > 0)
        {
            // What a state block binds the engine cannot say: every texture written is lent for it.
            made('CreateStateBlock', 1, at('states'));
            w.method('states', slotIn(IDIRECT3DSTATEBLOCK9_SLOTS, 'Apply'), []);
        }
        loads.forEach(name=>made('CreateTexture', 16, 16, 1, 0, ARGB, SYSTEM, at(name), 0));
        // What they are copied to: the first textures, made anew for it.
        for (let k = 0; k < streamed; k++)
        {
            w.method(textures[k], 2, []);
            made('CreateTexture', 16, 16, 1, 0, ARGB, DEFAULT_POOL, at(textures[k]), 0);
        }
        made('CreateTexture', WIDTH / 2, HEIGHT / 2, 1, RENDER_TARGET, ARGB, DEFAULT_POOL,
            at('half'), 0);
        w.method('half', texture('GetSurfaceLevel'), [0, at('halfSurface')]);
        checked();
        made('CreateQuery', OCCLUSION, at('query'));
        made('CreateVertexShader', at('vertexCode'), at('vs'));
        shaders.forEach(name=>made('CreatePixelShader', at(`${name}Code`), at(name)));
        if (decals)
        {
            made('CreateVertexDeclaration', at('elements'), at('declaration'));
        }

        w.label('frame');
        if (materials > 1)
        {
            // Held locked while the frame is drawn, as a level's skinned vertices are.
            w.method('skins', buffer('Lock'), [0, 0, at('locked'), DISCARD]);
        }
        loads.forEach((name, k)=>{
            w.method(name, texture('LockRect'), [0, at('locked'), 0, 0]);
            w.method(name, texture('UnlockRect'), [0]);
            device('UpdateTexture', held(name), held(textures[k]));
        });
        for (const target of ['scene', 'back'])
        {
            device('SetRenderTarget', 0, held(target));
            device('Clear', 0, 0, 7, 0xff102030, { float: floatBits(1) }, 0);
            device('BeginScene');
            device('SetVertexShader', held('vs'));
            decals ? device('SetVertexDeclaration', held('declaration'))
                : device('SetFVF', FORMAT);
            device('SetIndices', held('indices'));
            device('SetRenderState', SOURCE_BLEND, BY_FACTOR);
            device('SetRenderState', TARGET_BLEND, BY_FACTOR + 1);
            device('SetScissorRect', at('box'));
            w.store('draws', 0, draws / kinds);
            w.label(target);
            for (let kind = 0; kind < kinds; kind++)
            {
                const moves = kind % 2 === 0;
                const from = moves ? moving[kind / 2 % dynamics] : 'still';
                if (moves)
                {
                    fill(from, kind * 4 * STRIDE, VERTICES, kind / 2 < dynamics ? DISCARD
                        : NO_OVERWRITE);
                }
                device('SetStreamSource', 0, held(from),
                    kind % 4 < 2 ? 0 : kind * 4 * STRIDE, STRIDE);
                // A fraction that differs from draw to draw.
                const constant = 'constants';
                // A level's states and samplers are its materials', each of many pairs of textures.
                const sampled = materials > 1 ? kind % materials : kind;
                w.store(constant, kind * 16, floatBits(kind / kinds));
                device('SetVertexShaderConstantF', 0, at(constant), 1);
                device('SetPixelShaderConstantF', 0, at(constant), 1);
                device('SetPixelShader', held(shaders[kind % materials]));
                device('SetTexture', 0, held(textures[kind % count]));
                device('SetTexture', 1, held(target === 'back' && kind === 5 ? 'sceneTexture'
                    : textures[(kind * 3 + 1) % count]));
                device('SetSamplerState', 0, MIN_FILTER, 1 + (sampled >> 2) % 2);
                device('SetSamplerState', 0, MAG_FILTER, 2);
                device('SetSamplerState', 0, MIP_FILTER, 2);
                device('SetSamplerState', 1, LOD_BIAS, floatBits(sampled % 3 / 4));
                // Three kinds in four blended by a constant of their own, half behind a stencil.
                device('SetRenderState', ALPHA_BLEND, Number(sampled % 4 !== 0));
                device('SetRenderState', BLEND_FACTOR, 0x40404040 + sampled * 0x01010101);
                device('SetRenderState', STENCIL, sampled % 2);
                device('SetRenderState', STENCIL_REFERENCE, sampled);
                device('SetRenderState', SCISSOR_TEST, Number(sampled % 6 === 5));
                if (decals)
                {
                    const on = Number(kind % 3 === 2);
                    device('SetRenderState', DEPTH_BIAS, floatBits(on * -0.0001));
                    device('SetRenderState', SLOPE_BIAS, floatBits(on * (kind % 2) * -1.1));
                }
                if (kind === QUERIED)
                {
                    w.method('query', slotIn(IDIRECT3DQUERY9_SLOTS, 'Issue'), [2]);
                }
                device('DrawIndexedPrimitive', 4, kind % 4 < 2 ? kind * 4 : 0, 0, 4, 0, 2);
                if (kind === QUERIED)
                {
                    w.method('query', slotIn(IDIRECT3DQUERY9_SLOTS, 'Issue'), [1]);
                    w.method('query', slotIn(IDIRECT3DQUERY9_SLOTS, 'GetData'),
                        [at('samples'), 4, 0]);
                }
            }
            w.add('draws', -1);
            w.jump('jnz', target);
            device('SetTexture', 1, 0);
            device('EndScene');
            if (streamed > 0 && target === 'scene')
            {
                device('StretchRect', held('scene'), 0, held('halfSurface'), 0, 2);
            }
        }
        if (materials > 1)
        {
            w.method('skins', buffer('Unlock'), []);
        }
        device('Present', 0, 0, 0, 0);
        w.add('frames', -1);
        w.jump('jnz', 'frame');
        w.call('ExitProcess', [0]);
    });
}

if (isMain(import.meta.url))
{
    const [out, frames = String(0x7fffffff), draws = '60', reserve = '0'] = process.argv.slice(2);
    if (!out)
    {
        console.error('usage: node tools/fixtures/d3d9-scene-program.mjs OUT.exe [FRAMES] [DRAWS]'
            + ' [RESERVE_MB]');
        process.exit(2);
    }
    writeFileSync(out, d3d9SceneProgram({ frames: Number(frames), draws: Number(draws),
        reserve: Number(reserve) * 2 ** 20 }));
}

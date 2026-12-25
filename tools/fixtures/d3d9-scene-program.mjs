/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Direct3D 9 program shaped like a game's scene, where `d3d9-frames-program.mjs` is shaped like
 * its transport: every frame a pass into a texture and one onto the back buffer, each of draws
 * by shader out of vertex and index buffers. One draw in `KINDS` kinds: its vertices written into
 * a dynamic buffer under a lock or lying in a managed one, its pair of textures out of eight with
 * levels of detail of their own, its sampler states, and its constants changed, fractions among
 * them; its blend by a constant, a stencil, a scissor, one kind counted by an occlusion query.
 * Frames without end, or `frames` and ExitProcess(0); a step's number where a call failed.
 *
 *     node tools/fixtures/d3d9-scene-program.mjs OUT.exe [FRAMES] [DRAWS] [RESERVE_MB]
 *
 * `RESERVE_MB`: address space taken before the program's own, which puts what it allocates past
 * 2^30, where Chrome's V8 makes an object of an address (`buildExe`).
 */

import { writeFileSync } from 'node:fs';
import {
    IDIRECT3D9_SLOTS, IDIRECT3DDEVICE9_SLOTS, IDIRECT3DQUERY9_SLOTS, IDIRECT3DTEXTURE9_SLOTS,
    IDIRECT3DVERTEXBUFFER9_SLOTS,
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
const [DEFAULT_POOL, MANAGED] = [0, 1];
const [DISCARD, NO_OVERWRITE] = [0x2000, 0x1000];
const [ARGB, INDEX16, RENDER_TARGET] = [21, 101, 1];
const [MIN_FILTER, MAG_FILTER, MIP_FILTER, LOD_BIAS] = [6, 5, 7, 8];
const [SOURCE_BLEND, TARGET_BLEND, ALPHA_BLEND, STENCIL, STENCIL_REFERENCE, SCISSOR_TEST,
    BLEND_FACTOR] = [19, 20, 27, 52, 57, 174, 193];
/** D3DBLEND_BLENDFACTOR; its inverse is the next. */
const BY_FACTOR = 14;
const OCCLUSION = 9;
/** The kind an occlusion query counts, asked and not waited for. */
const QUERIED = 7;
const TEXTURES = 8;
const LEVELS = 4;
/** Kinds of draw, and the quads the dynamic buffer holds. */
const KINDS = 12;

/**
 * @param {{ frames?: number, draws?: number, reserve?: number, high?: boolean }} [shape]
 *     `draws` a pass, by the whole `KINDS`
 * @returns {Uint8Array}
 */
export function d3d9SceneProgram({ frames = 0x7fffffff, draws = 60, reserve = 0,
    high = false } = {})
{
    const textures = Array.from({ length: TEXTURES }, (_, k)=>`texture${k}`);
    const pointers = ['window', 'direct3d', 'device', 'back', 'scene', 'sceneTexture', 'moving',
        'still', 'indices', 'vs', 'ps', 'query', ...textures];
    return widthProgram(32, {
        reserve,
        high,
        imports: { 'USER32.dll': ['CreateWindowExA'], 'KERNEL32.dll': ['ExitProcess'],
            'D3D9.dll': ['Direct3DCreate9'] },
        text: { staticClass: 'STATIC' },
        data: {
            ...Object.fromEntries(pointers.map(name=>[name, 4])),
            // A back buffer of X8R8G8B8 and a depth buffer of D24S8.
            present: dwords(WIDTH, HEIGHT, 22, 1, 0, 0, 1, 0, 1, 1, 75, 0, 0, 0x80000000),
            vertexCode: dwords(...VERTEX_SHADER),
            pixelCode: dwords(...PIXEL_SHADER),
            constants: KINDS * 16,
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
        made('CreateVertexBuffer', KINDS * 4 * STRIDE, DYNAMIC | WRITE_ONLY, 0, DEFAULT_POOL,
            at('moving'), 0);
        made('CreateVertexBuffer', KINDS * 4 * STRIDE, WRITE_ONLY, 0, MANAGED, at('still'), 0);
        made('CreateIndexBuffer', 12, WRITE_ONLY, INDEX16, MANAGED, at('indices'), 0);
        fill('indices', 0, [0x00010000, 0x00020002, 0x00030001], 0);
        for (let kind = 0; kind < KINDS; kind++)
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
        made('CreateQuery', OCCLUSION, at('query'));
        made('CreateVertexShader', at('vertexCode'), at('vs'));
        made('CreatePixelShader', at('pixelCode'), at('ps'));

        w.label('frame');
        for (const target of ['scene', 'back'])
        {
            device('SetRenderTarget', 0, held(target));
            device('Clear', 0, 0, 7, 0xff102030, { float: floatBits(1) }, 0);
            device('BeginScene');
            device('SetVertexShader', held('vs'));
            device('SetPixelShader', held('ps'));
            device('SetFVF', FORMAT);
            device('SetIndices', held('indices'));
            device('SetRenderState', SOURCE_BLEND, BY_FACTOR);
            device('SetRenderState', TARGET_BLEND, BY_FACTOR + 1);
            device('SetScissorRect', at('box'));
            w.store('draws', 0, draws / KINDS);
            w.label(target);
            for (let kind = 0; kind < KINDS; kind++)
            {
                const moves = kind % 2 === 0;
                if (moves)
                {
                    fill('moving', kind * 4 * STRIDE, VERTICES, kind === 0 ? DISCARD
                        : NO_OVERWRITE);
                }
                device('SetStreamSource', 0, held(moves ? 'moving' : 'still'),
                    kind % 4 < 2 ? 0 : kind * 4 * STRIDE, STRIDE);
                // A fraction that differs from draw to draw.
                const constant = 'constants';
                w.store(constant, kind * 16, floatBits(kind / KINDS));
                device('SetVertexShaderConstantF', 0, at(constant), 1);
                device('SetPixelShaderConstantF', 0, at(constant), 1);
                device('SetTexture', 0, held(textures[kind % TEXTURES]));
                device('SetTexture', 1, held(target === 'back' && kind === 5 ? 'sceneTexture'
                    : textures[(kind * 3 + 1) % TEXTURES]));
                device('SetSamplerState', 0, MIN_FILTER, 1 + (kind >> 2) % 2);
                device('SetSamplerState', 0, MAG_FILTER, 2);
                device('SetSamplerState', 0, MIP_FILTER, 2);
                device('SetSamplerState', 1, LOD_BIAS, floatBits(kind % 3 / 4));
                // Three kinds in four blended by a constant of their own, half behind a stencil.
                device('SetRenderState', ALPHA_BLEND, Number(kind % 4 !== 0));
                device('SetRenderState', BLEND_FACTOR, 0x40404040 + kind * 0x01010101);
                device('SetRenderState', STENCIL, kind % 2);
                device('SetRenderState', STENCIL_REFERENCE, kind);
                device('SetRenderState', SCISSOR_TEST, Number(kind % 6 === 5));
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

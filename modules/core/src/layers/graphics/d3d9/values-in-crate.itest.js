/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The values a program's Direct3D 9 device is set to, in the crate, against those in script: the
 * same calls made of two devices that differ in nothing else answer the same, whatever they are,
 * through state blocks, a block being recorded and a Reset.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { bitsFloat } from '../../../system/floats.js';
import { IDENTITY } from '../d3d8/matrix.js';
import { D3DFMT, D3DRS, D3DSWAPEFFECT } from './constants.js';
import { D3DCREATE, createDirect3D9 } from './device.js';
import { D3DSAMP, D3DTSS9 } from './samplerstates.js';
import { createValuesInScript } from './values-in-script.fixture.js';
import { valuesInCrate } from './values-in-crate.js';

const RENDER = [...Object.values(D3DRS), 0, 13, 165, 210, 400];
const SAMPLERS = [0, 1, 7, 15, 16, 256, 257, 260, 261];
const TRANSFORMS = [2, 16, 17, 256, 257, 511, 700];
/** Those multiplied too, where which NaN is computed is nobody's promise. */
const MULTIPLIED = [3, 23, 259];
const PARAMETERS = { swapEffect: D3DSWAPEFFECT.DISCARD, backBufferWidth: 64, backBufferHeight: 48,
    backBufferFormat: D3DFMT.X8R8G8B8 };
/** The constants' setters: the registers of each, and the words of one. */
const FILES = /** @type {const} */ ([['VertexShaderConstantF', 256, 4], ['PixelShaderConstantF',
    224, 4], ['VertexShaderConstantI', 16, 4], ['PixelShaderConstantI', 16, 4],
['VertexShaderConstantB', 16, 1], ['PixelShaderConstantB', 16, 1]]);

/** Everything a value may be compared by: a float's bits, as a NaN is one too.
 * @param {any} value @returns {any} */
const plain = value=>{
    if (typeof value === 'number')
    {
        return Object.is(value, -0) ? '-0' : Number.isNaN(value) ? 'NaN' : value;
    }
    if (ArrayBuffer.isView(value))
    {
        const { buffer, byteOffset, byteLength } = value;
        return [...new Uint32Array(buffer.slice(byteOffset, byteOffset + byteLength))];
    }
    if (Array.isArray(value))
    {
        return value.map(plain);
    }
    return value && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).map(([k, v])=>[k, plain(v)])) : value;
};

/** What vertices are processed by, of each device. @type {WeakMap<object, any>} */
const PROCESSED = new WeakMap();

/** @param {any} run @param {number} flags @param {boolean} ex @param {boolean} depth */
function pair(run, flags, ex, depth){
    return [createValuesInScript, valuesInCrate(run)].map(make=>{
        /** @type {any} */
        let values;
        const direct3dValues = (/** @type {any} */ of)=>(values = make(of));
        const root = createDirect3D9({ ...deviceRooms(), direct3dValues, maxPointSize: 41 });
        /** @type {any} */
        const made = {};
        assert.equal(root.CreateDevice({ ...PARAMETERS, enableAutoDepthStencil: depth,
            autoDepthStencilFormat: D3DFMT.D24S8 }, made, flags, {}, ex), 0);
        PROCESSED.set(made.device, values.now);
        return made.device;
    });
}

/** What every getter of a device answers. @param {any} device */
function told(device){
    /** @type {Record<string, any>} */
    const all = {};
    /** @param {string} name @param {any[]} args */
    const ask = (name, ...args)=>{
        const out = {};
        all[`${name}(${args})`] = [device[name](...args, out), plain(out)];
    };
    RENDER.forEach(state=>ask('GetRenderState', state));
    for (let stage = 0; stage < 9; stage++)
    {
        [...Object.values(D3DTSS9), 99].forEach(type=>ask('GetTextureStageState', stage, type));
    }
    SAMPLERS.forEach(sampler=>[...Object.values(D3DSAMP), 0, 14].forEach(
        type=>ask('GetSamplerState', sampler, type)));
    TRANSFORMS.forEach(type=>ask('GetTransform', type));
    MULTIPLIED.forEach(type=>{
        /** @type {{ matrix?: ArrayLike<number> }} */
        const out = {};
        all[`GetTransform(${type})`] = [device.GetTransform(type, out),
            Array.from(out.matrix ?? [], plain)];
    });
    for (let k = 0; k < 8; k++)
    {
        ask('GetLight', k * 7);
        ask('GetLightEnable', k * 7);
        ask('GetClipPlane', k);
    }
    ['GetMaterial', 'GetViewport', 'GetScissorRect'].forEach(name=>ask(name));
    FILES.forEach(([name, count])=>{
        ask(`Get${name}`, 0, count);
        ask(`Get${name}`, count - 1, 2);
    });
    const now = PROCESSED.get(device);
    all.lights = [...now.lights].sort(([a], [b])=>a - b).map(plain);
    all.material = plain(now.material);
    all.world = plain(Float32Array.from(now.transforms.get(256) ?? IDENTITY));
    all.patches = device.GetNPatchMode();
    all.recording = device.recording;
    const { rect, constants } = device.viewportState;
    all.viewport = plain({ rect, constants });
    return all;
}

/** @param {() => number} next */
function callsOf(next){
    const int = (/** @type {number} */ below)=>Math.floor(next() * below);
    const pick = (/** @type {readonly any[]} */ list)=>list[int(list.length)];
    const word = ()=>(next() < 0.5 ? int(6) : int(2 ** 32));
    // As a structure of the program's has them.
    const part = ()=>Math.fround(next());
    const number = ()=>pick([0, -0, 1, 0.5, -3.25, 1e9, NaN, Infinity, part()]);
    const floats = (/** @type {number} */ n)=>Float32Array.from({ length: n },
        ()=>(next() < 0.1 ? bitsFloat(0x7fc00000 | int(4096)) : number()));
    const colour = ()=>({ r: number(), g: number(), b: number(), a: number() });
    const vector = ()=>({ x: number(), y: number(), z: number() });
    const light = ()=>({ Type: 1 + int(3), Diffuse: colour(), Specular: colour(),
        Ambient: colour(), Position: vector(), Direction: vector(), Range: part(), Falloff: part(),
        Attenuation0: part(), Attenuation1: part(), Attenuation2: part(), Theta: part(),
        Phi: part() });
    const file = ()=>{
        const [name, count, width] = pick(FILES);
        const n = next() < 0.05 ? count + 1 : int(6);
        const size = n * width;
        return [`Set${name}`, int(count + 1), name.endsWith('F') ? floats(size)
            : Int32Array.from({ length: size }, ()=>(name.endsWith('B') ? int(2) : word())), n];
    };
    /** @type {(() => any[])[]} */
    const sets = [
        ()=>['SetRenderState', pick(RENDER), word()],
        ()=>['SetTextureStageState', int(9), pick([...Object.values(D3DTSS9), 99]), word()],
        ()=>['SetSamplerState', pick(SAMPLERS), pick([...Object.values(D3DSAMP), 0, 14]), word()],
        ()=>['SetTransform', pick([...TRANSFORMS, ...MULTIPLIED]), floats(16)],
        ()=>['MultiplyTransform', pick(MULTIPLIED), floats(16)],
        ()=>['SetLight', int(8) * 7, light()],
        ()=>['LightEnable', int(8) * 7, next() < 0.5],
        ()=>['SetMaterial', { Diffuse: colour(), Ambient: colour(), Specular: colour(),
            Emissive: colour(), Power: number() }],
        ()=>['SetClipPlane', int(8), floats(4)],
        ()=>['SetScissorRect', { left: int(90) - 20, top: int(90) - 20, right: int(90),
            bottom: int(90) }],
        ()=>['SetViewport', { X: int(9), Y: int(9), Width: int(70), Height: int(50),
            MinZ: pick([0, 0.25, 1]), MaxZ: pick([1, 0.5, 0]) }],
        ()=>['SetNPatchMode', pick([0, 1, 2.5])],
        file, file,
    ];
    return { int, set: ()=>pick(sets)() };
}

for (const [name, wide, flags, ex] of /** @type {const} */ ([['32 bits', false, 0, false],
    ['64 bits', true, 0, false], ['32 bits, extended', false, 0, true],
    ['32 bits, in software', false, D3DCREATE.SOFTWARE_VERTEXPROCESSING, false]]))
{
    test(`${name}: every value is the same in the crate as in script`, async t=>{
        const run = await createMemory({ memory: { hot: 64 << 20, reserve: wide ? 2 ** 32 : 0 },
            threads: 2 });
        t.after(()=>run.close());
        const places = run.figures().places.runBytes;
        let calls = 0;
        let refused = 0;
        for (let seed = 1; seed <= 12; seed++)
        {
            const next = random(seed);
            const { int, set } = callsOf(next);
            const devices = pair(run, flags, ex, seed % 2 === 0);
            /** @type {any[][]} */
            const blocks = [];
            /** @type {string[]} */
            const log = [];
            /** @param {(device: any, side: number) => any} call */
            const both = call=>{
                const [script, crate] = devices.map(call);
                const why = ()=>log.slice(-12).join('\n').slice(0, 1500);
                if (script && typeof script === 'object')
                {
                    for (const [asked, answer] of Object.entries(script))
                    {
                        assert.deepEqual(crate[asked], answer, `${asked} after\n${why()}`);
                    }
                    return script;
                }
                assert.deepEqual(crate, script, why());
                return script;
            };
            const made = (/** @type {string} */ call, /** @type {any[]} */ ...args)=>{
                /** @type {any[]} */
                const out = [{}, {}];
                if (both((device, side)=>device[call](...args, out[side])) === 0)
                {
                    /** @type {any[]} */
                    const holds = out.map(({ block })=>Object.fromEntries(Object.entries(
                        block.values.holds).map(([k, held])=>[k, typeof held === 'boolean' ? held
                        : [...held].sort((a, b)=>a - b)])));
                    // A call refused while recording is noted in the crate's all the same: a
                    // getter asked again is right, and only one not asked is wrong.
                    for (const [k, held] of Object.entries(holds[0]))
                    {
                        typeof held === 'boolean' ? assert.equal(holds[1][k], held, k)
                            : assert.ok(held.every((/** @type {number} */ key)=>holds[1][k].includes(key)), k);
                    }
                    blocks.push(out.map(({ block })=>block));
                }
            };
            for (let k = 0; k < 500; k++)
            {
                const at = next();
                if (at < 0.9)
                {
                    const [call, ...args] = set();
                    log.push(`${call}(${JSON.stringify(args)})`);
                    refused += both(device=>device[call](...args)) === 0 ? 0 : 1;
                }
                else if (at < 0.93)
                {
                    log.push('Begin or End');
                    devices[0].recording ? made('EndStateBlock')
                        : both(device=>device.BeginStateBlock());
                }
                else if (at < 0.95)
                {
                    log.push('Create');
                    made('CreateStateBlock', int(5));
                }
                else if (blocks.length > 0)
                {
                    const block = blocks[int(blocks.length)];
                    const call = next() < 0.6 ? 'Apply' : 'Capture';
                    log.push(call);
                    both((_, side)=>block[side][call]());
                }
                if (k % 125 === 124)
                {
                    log.push('Reset');
                    const size = { backBufferWidth: 32 + int(64), backBufferHeight: 32 + int(64) };
                    both(device=>device.Reset({ ...PARAMETERS, ...size,
                        enableAutoDepthStencil: next.length === 9 }));
                }
                calls++;
                if (k % 20 === 0 || at >= 0.9)
                {
                    both(told);
                }
            }
            for (const block of blocks)
            {
                both((_, side)=>block[side].release());
            }
            both(device=>device.release());
        }
        assert.ok(refused > 200 && calls === 6000, `${refused} of ${calls} refused`);
        t.diagnostic(`${calls} calls, ${refused} refused`);
        assert.equal(run.figures().places.runBytes, places, 'all given back');
    });
}

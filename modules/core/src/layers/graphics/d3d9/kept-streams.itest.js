/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The strides and frequencies a draw reads its streams at, as a gate: seeded programs played on
 * devices that name the state again only as its versions move, and on devices that name it at
 * every draw (`keepStates: false`), and all the GPU was asked compared, call by call.
 *
 * Every road that changes one is in them: a stream bound, let go of and bound again, at another
 * stride; a frequency set, and streams stepped by instance; a draw of the program's own memory,
 * which takes stream zero; a set while a state block records; blocks captured and applied; a
 * device lost and Reset; vertices processed; shaders and formats switched between; two devices
 * by turns. Direct3D 8's own calls the same way.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3DFMT_INDEX, D3DPT, D3DRS, D3DSBT } from '../d3d8/constants.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { D3DDECLTYPE, D3DDECLUSAGE } from './declaration.js';
import { D3DPOOL, D3D_OK } from './constants.js';
import { createDirect3D9 } from './device.js';
import {
    PARAMETERS, dst, linesOf, machine, op, random, sameLines, src,
} from './kept-draws.fixture.js';
import { END_TOKEN, OPCODE, REGISTER, SHADER_KIND, versionToken } from './shader.js';

const SEEDS = 40;
const VERTICES = 64;
const [INDEXEDDATA, INSTANCEDATA] = [0x40000000, 0x80000000];
/** D3DFVF_XYZ | D3DFVF_DIFFUSE, D3DFVF_XYZRHW | D3DFVF_DIFFUSE. */
const [XYZ_DIFFUSE, XYZRHW_DIFFUSE] = [0x42, 0x44];
/** @param {number} hr @param {string} [what] */
const ok = (hr, what)=>assert.equal(hr, D3D_OK, what);

const { COLOROUT, INPUT, RASTOUT } = REGISTER;
/** @param {number} usage @param {number} register */
const dcl = (usage, register)=>[op(OPCODE.DCL, 2), (0x80000000 | usage) >>> 0,
    dst(INPUT, register)];
/** The position of the first stream, the colour of another. */
const VERTEX = [versionToken(SHADER_KIND.VERTEX, 2, 0), ...dcl(D3DDECLUSAGE.POSITION, 0),
    ...dcl(D3DDECLUSAGE.COLOR, 1), op(OPCODE.MOV, 2), dst(RASTOUT, 0), src(INPUT, 0),
    op(OPCODE.MOV, 2), dst(5, 0), src(INPUT, 1), END_TOKEN];
const PIXEL = [versionToken(SHADER_KIND.PIXEL, 2, 0), op(OPCODE.DCL, 2), 0x80000000, dst(INPUT, 0),
    op(OPCODE.MOV, 2), dst(COLOROUT, 0), src(INPUT, 0), END_TOKEN];

/**
 * @typedef {ReturnType<typeof machine>} Machine
 * @typedef {{ device: any, steps: Record<string, () => void> }} Player
 */

/** @param {Machine} on @param {(below: number) => number} next @returns {Player} */
const player9 = ({ services }, next)=>{
    /** @type {any} */
    const made = {};
    ok(createDirect3D9(services).CreateDevice(PARAMETERS, made));
    const { device } = made;
    /** @param {number} [fvf] */
    const buffer = (fvf = 0)=>{
        ok(device.CreateVertexBuffer(VERTICES * 16, 0, fvf, D3DPOOL.MANAGED, made));
        return made.buffer;
    };
    const points = buffer();
    const others = [buffer(), buffer()];
    const processed = buffer(XYZRHW_DIFFUSE);
    ok(device.CreateIndexBuffer(VERTICES * 2, 0, D3DFMT_INDEX.INDEX16, D3DPOOL.MANAGED, made));
    const indices = made.buffer;
    const declarations = [1, 2, 0].map(Stream=>{
        ok(device.CreateVertexDeclaration([
            { Stream: 0, Offset: 0, Type: D3DDECLTYPE.FLOAT3, Method: 0,
                Usage: D3DDECLUSAGE.POSITION, UsageIndex: 0 },
            { Stream, Offset: Stream === 0 ? 12 : 0, Type: D3DDECLTYPE.D3DCOLOR, Method: 0,
                Usage: D3DDECLUSAGE.COLOR, UsageIndex: 0 }], made));
        return made.declaration;
    });
    ok(device.CreateVertexShader(VERTEX, made));
    const vertex = made.shader;
    ok(device.CreatePixelShader(PIXEL, made));
    const pixel = made.shader;
    const bindAll = ()=>{
        ok(device.SetStreamSource(0, points, 0, 16));
        ok(device.SetIndices(indices));
        ok(device.SetVertexDeclaration(declarations[0]));
        ok(device.SetVertexShader(vertex));
        ok(device.SetPixelShader(pixel));
    };
    bindAll();
    ok(device.CreateStateBlock(D3DSBT.ALL, made));
    const blocks = [made.block];
    const stream = ()=>ok(device.SetStreamSource(1 + next(2),
        [null, ...others][next(3)], next(2) * 4, [4, 4, 8, 12][next(4)]));
    const frequency = ()=>ok(device.SetStreamSourceFreq(...[[0, 1], [0, INDEXEDDATA + 2], [1, 1],
        [1, INSTANCEDATA + 1], [2, 1], [2, INSTANCEDATA + 1]][next(6)]));
    const data = new Uint8Array(16 * 3);
    return { device, steps: {
        draw: ()=>ok(next(3) === 0 ? device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1)
            : device.DrawIndexedPrimitive(D3DPT.TRIANGLELIST, 0, 0, 3, 0, 1)),
        stream,
        frequency,
        first: ()=>ok(device.SetStreamSource(0, points, next(2) * 16, [16, 16, 20][next(3)])),
        own(){
            ok(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, data, 16));
            ok(device.SetStreamSource(0, points, 0, 16));
        },
        shader: ()=>ok(next(2) === 0 ? device.SetVertexShader([null, vertex][next(2)])
            : device.SetPixelShader([null, pixel][next(2)])),
        format: ()=>ok(next(4) === 0 ? device.SetFVF(XYZ_DIFFUSE)
            : device.SetVertexDeclaration(declarations[next(3)])),
        beside: ()=>ok(device.SetRenderState(D3DRS.CULLMODE, 1 + next(3))),
        record(){
            ok(device.BeginStateBlock());
            stream();
            if (next(2) === 0)
            {
                frequency();
            }
            ok(device.EndStateBlock(made));
            blocks[1]?.release();
            blocks[1] = made.block;
        },
        capture: ()=>ok(blocks[next(blocks.length)].Capture()),
        apply: ()=>ok(blocks[next(blocks.length)].Apply()),
        process(){
            // It reads the fixed function's, of one stream.
            ok(device.SetVertexShader(null));
            ok(device.SetFVF(XYZ_DIFFUSE));
            ok(device.SetStreamSource(0, points, 0, 16));
            ok(device.ProcessVertices(0, 0, 3, processed, null, 0));
        },
        reset(){
            // Managed, the buffers may stand bound: the Reset lets go of them.
            const once = ()=>ok(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1));
            bindAll();
            stream();
            once();
            ok(device.EndScene());
            device.injectDeviceLoss(true);
            ok(device.Reset(PARAMETERS), 'Reset');
            ok(device.BeginScene());
            bindAll();
            // Drawn with nothing in the other streams, whatever the last draw had there.
            once();
        },
    } };
};

/** Direct3D 8's: v0 of stream zero, v5 of another, and m4x4 oPos, v0, c0; mul oD0, v5, c4. */
const SHADER_8 = [versionToken(SHADER_KIND.VERTEX, 1, 1), 0x00000014, 0xc00f0000, 0x90e40000,
    0xa0e40000, 0x00000005, 0xd00f0000, 0x90e40005, 0xa0e40004, END_TOKEN];

/** @type {typeof player9} */
const player8 = ({ services }, next)=>{
    /** @type {any} */
    const made = {};
    ok(createDirect3D8(services).CreateDevice(PARAMETERS, made));
    const { device } = made;
    const buffer = ()=>{
        ok(device.CreateVertexBuffer(VERTICES * 16, 0, 0, D3DPOOL.MANAGED, made));
        return made.buffer;
    };
    const points = buffer();
    const others = [buffer(), buffer()];
    const vertex = [1, 2].map(stream=>{
        ok(device.CreateVertexShader([0x20000000, 0x40020000, 0x20000000 + stream, 0x40040005,
            0xffffffff], SHADER_8, made));
        return made.handle;
    });
    const bindAll = ()=>{
        ok(device.SetStreamSource(0, points, 16));
        ok(device.SetVertexShader(vertex[0]));
    };
    bindAll();
    ok(device.CreateStateBlock(D3DSBT.ALL, made));
    const blocks = [made.handle];
    const stream = ()=>ok(device.SetStreamSource(1 + next(2), [null, ...others][next(3)],
        [4, 4, 8, 12][next(4)]));
    const data = new Uint8Array(16 * 3);
    return { device, steps: {
        draw: ()=>ok(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1)),
        stream,
        first: ()=>ok(device.SetStreamSource(0, points, [16, 16, 20][next(3)])),
        own(){
            ok(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, data, 16));
            ok(device.SetStreamSource(0, points, 16));
        },
        shader: ()=>ok(device.SetVertexShader([...vertex, XYZ_DIFFUSE][next(3)])),
        beside: ()=>ok(device.SetRenderState(D3DRS.CULLMODE, 1 + next(3))),
        record(){
            ok(device.BeginStateBlock());
            stream();
            ok(device.EndStateBlock(made));
            blocks[1] = made.handle;
        },
        capture: ()=>ok(device.CaptureStateBlock(blocks[next(blocks.length)])),
        apply: ()=>ok(device.ApplyStateBlock(blocks[next(blocks.length)])),
        reset(){
            ok(device.EndScene());
            device.injectDeviceLoss(true);
            ok(device.Reset(PARAMETERS), 'Reset');
            ok(device.BeginScene());
            bindAll();
        },
    } };
};

/** How often each step is taken, in a hundred. @type {[string, number][]} */
const OFTEN = [['draw', 45], ['stream', 18], ['frequency', 5], ['first', 4], ['own', 3],
    ['shader', 5], ['format', 5], ['beside', 5], ['record', 3], ['capture', 2], ['apply', 3],
    ['process', 1], ['reset', 1]];

/** @param {number} seed @param {boolean} keepStates @param {typeof player9} make */
async function play(seed, keepStates, make){
    const next = random(seed);
    const on = machine({ keepStates });
    const players = [make(on, next), make(on, next)];
    /** @type {Record<string, number>} */
    const taken = {};
    for (let frame = 0; frame < 4; frame++)
    {
        players.forEach(({ device })=>ok(device.BeginScene()));
        for (let step = 0; step < 90; step++)
        {
            // Runs of one device's steps, and the other's between.
            const { steps } = players[next(8) === 0 ? 1 : 0];
            let roll = next(100);
            const [name] = OFTEN.find(([, often])=>(roll -= often) < 0) ?? OFTEN[0];
            if (steps[name])
            {
                steps[name]();
                taken[name] = (taken[name] ?? 0) + 1;
            }
        }
        for (const { device } of players)
        {
            ok(device.EndScene());
            ok(device.Present());
            await device.idle();
        }
    }
    assert.deepEqual(on.gpu.errors, [], `seed ${seed}: the GPU refused nothing`);
    return { lines: linesOf(on.gpu.calls), taken, steps: Object.keys(players[0].steps),
        named: players.reduce((sum, { device })=>sum + device.diagnostics().streamsNamed, 0) };
}

for (const [api, make] of Object.entries({ 'Direct3D 9': player9, 'Direct3D 8': player8 }))
{
    test(`${api}: a draw whose streams stand as they were asks the GPU for what it would have,`
        + ' its state named anew', async()=>{
        const named = { kept: 0, own: 0 };
        /** @type {Set<string>} */
        const met = new Set();
        /** @type {string[]} */
        let steps = [];
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            const kept = await play(seed, true, make);
            const own = await play(seed, false, make);
            sameLines(kept.lines, own.lines, `seed ${seed}`);
            named.kept += kept.named;
            named.own += own.named;
            Object.keys(kept.taken).forEach(name=>met.add(name));
            ({ steps } = kept);
        }
        assert.deepEqual(steps.filter(name=>!met.has(name)), [], 'every step was taken');
        // Or it compared a renderer that keeps nothing, or one nothing changes under.
        assert.ok(named.kept > SEEDS && named.kept < named.own * 0.7, JSON.stringify(named));
    });
}

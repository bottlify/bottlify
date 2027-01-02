/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drawsSeen } from '../webgpu/internal/draws-seen.fixture.js';
import { FVF } from '../webgpu/internal/vertexformat.js';
import { D3DCLEAR, D3DFMT, D3DPT, D3DRS, D3D_OK } from './constants.js';
import { device } from './drawn-by-core.fixture.js';

// D3DBLEND_DESTALPHA reads one where the back buffer has no alpha: what has it in storage all the
// same is cleared to one, and never written.
for (const [name, format, writes, alpha] of /** @type {const} */ ([
    ['X8R8G8B8', D3DFMT.X8R8G8B8, 7, 1], ['R5G6B5', D3DFMT.R5G6B5, 7, 1],
    ['A8R8G8B8', D3DFMT.A8R8G8B8, 15, 0]]))
{
    test(`a back buffer of ${name} ${writes === 7 ? 'keeps one for' : 'has'} its alpha`, async()=>{
        const { gpu, device: d3d } = device(format);
        d3d.BeginScene();
        assert.equal(d3d.Clear(0, null, D3DCLEAR.TARGET, 0x00ff0000, 1, 0), D3D_OK);
        assert.equal(d3d.SetVertexShader(FVF.XYZRHW | FVF.DIFFUSE), D3D_OK);
        assert.equal(d3d.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(60), 20), D3D_OK);
        d3d.EndScene();
        await d3d.idle();
        const [seen] = drawsSeen(gpu);
        assert.equal(seen.pipeline.fragment.targets[0].writeMask, writes);
        const cleared = gpu.of('beginRenderPass').map((/** @type {any} */ call)=>
            call.descriptor.colorAttachments[0]).find((/** @type {any} */ one)=>
            one?.loadOp === 'clear');
        assert.equal(cleared.clearValue.a, alpha);
        assert.deepEqual(gpu.errors, []);
    });
}

/** vs_1_1: mov oPos, v0; mov oD0, v1; mov oD1, v2. */
const SHADER = [0xfffe0101, 1, 0xc00f0000, 0x90e40000, 1, 0xd00f0000, 0x90e40001, 1, 0xd00f0001,
    0x90e40002, 0xffff];
/** Stream 0: FLOAT3 and two D3DCOLORs, in v0 to v2. */
const DECLARATION = [0x20000000, 0x40020000, 0x40040001, 0x40040002, 0xffffffff];

test('the highlight a vertex shader gives is added where no stage does anything', async()=>{
    const { gpu, device: d3d } = device(D3DFMT.X8R8G8B8);
    /** @type {any} */
    const out = {};
    assert.equal(d3d.CreateVertexShader(DECLARATION, SHADER, out), D3D_OK);
    assert.equal(d3d.SetVertexShader(out.handle), D3D_OK);
    const entries = [];
    for (const specular of [0, 1])
    {
        d3d.BeginScene();
        assert.equal(d3d.SetRenderState(D3DRS.SPECULARENABLE, specular), D3D_OK);
        assert.equal(d3d.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(60), 20), D3D_OK);
        d3d.EndScene();
        await d3d.idle();
        entries.push(drawsSeen(gpu).at(-1)?.pipeline.fragment.entryPoint);
    }
    assert.deepEqual(entries, ['diffuse', 'post_constant']);
    assert.deepEqual(gpu.errors, []);
});

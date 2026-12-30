/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machine, PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { D3DERR_INVALIDCALL } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(t){
    const { gpu, services } = machine({});
    for (const key of ['GPUTextureUsage', 'GPUBufferUsage', 'GPUShaderStage'])
    {
        if (!globalThis[key])
        {
            globalThis[key] = {};
            t.after(()=>delete globalThis[key]);
        }
    }
    return { services, gpuDevice: { ...gpu.device, queue: gpu.queue } };
}

function fixture(t,flags){
    const { services, gpuDevice } = setup(t);
    const factory = rustFactory(services,
        (device, w, h, settings)=>createProbeSync(device, wasm, w, h, settings), ()=>{});
    t.after(factory.closeAll);
    const out = {};
    assert.equal(factory.make({ ...services, gpuDevice }).CreateDevice({ ...PARAMETERS }, out, flags), 0);
    return out.device;
}
const bytes = (...words)=>new Uint8Array(Uint32Array.from(words).buffer);

const set=commandSlot('SetVertexShaderConstantF');
const sw=commandSlot('SetSoftwareVertexProcessing');
const green=Float32Array.of(0,1,0,1);
const pair=Float32Array.of(1,2,3,4,0,1,0,1);
function get(d,first,n=1){
    const out={};
    assert.equal(d.GetVertexShaderConstantF(first,n,out),0);
    return out.values;
}
test('VS floats above c255 stay unavailable on hardware and leave pixel/i/b limits intact', t=>{
    const d=fixture(t,0x40);
    assert.equal(d.SetVertexShaderConstantF(255,green,1),0);
    assert.equal(d.SetVertexShaderConstantF(255,pair,2),D3DERR_INVALIDCALL);
    assert.equal(d.SetVertexShaderConstantF(256,green,1),D3DERR_INVALIDCALL);
    assert.equal(d.GetVertexShaderConstantF(256,1,{}),D3DERR_INVALIDCALL);
    assert.equal(d.SetSoftwareVertexProcessing(true),D3DERR_INVALIDCALL);
    assert.throws(()=>d.commands(bytes(set,36,256,0,1,1,2,3,4),[]));
    assert.deepEqual(get(d,255),green);
    const mixed=fixture(t,0x80);
    assert.equal(mixed.SetPixelShaderConstantF(224,green,1),D3DERR_INVALIDCALL);
    assert.equal(mixed.SetVertexShaderConstantI(16,new Int32Array(4),1),D3DERR_INVALIDCALL);
    assert.equal(mixed.SetVertexShaderConstantB(16,new Uint32Array(1),1),D3DERR_INVALIDCALL);
});
test('SWVP can write through c2047, range checks and non-mixed mode persist', t=>{
    const d=fixture(t,0x20);
    assert.equal(d.GetSoftwareVertexProcessing(),true);
    assert.equal(d.SetSoftwareVertexProcessing(false),D3DERR_INVALIDCALL);
    assert.equal(d.SetVertexShaderConstantF(2047,green,1),0);
    assert.equal(d.SetVertexShaderConstantF(2048,green,0),0);
    assert.equal(d.SetVertexShaderConstantF(2047,pair,2),D3DERR_INVALIDCALL);
    assert.equal(d.SetVertexShaderConstantF(2048,green,1),D3DERR_INVALIDCALL);
    assert.deepEqual(get(d,2047),green);
    assert.equal(d.GetVertexShaderConstantF(2048,1,{}),D3DERR_INVALIDCALL);
    assert.equal(d.Reset({...PARAMETERS}),0);
    assert.equal(d.GetSoftwareVertexProcessing(),true);
    assert.deepEqual(get(d,2047),new Float32Array(4));
});
test('mixed SWVP captures and restores registers across c255/c256 but not processing mode', t=>{
    const d=fixture(t,0x80);
    const named={},typed={};
    assert.equal(d.GetSoftwareVertexProcessing(),false);
    assert.equal(d.BeginStateBlock(),0);
    assert.equal(d.SetVertexShaderConstantF(255,pair,2),0);
    assert.equal(d.EndStateBlock(named),0);
    assert.deepEqual(get(d,255,2),new Float32Array(8));
    assert.equal(named.block.Apply(),0);
    assert.deepEqual(get(d,255,2),pair);
    assert.equal(d.SetVertexShaderConstantF(2047,green,1),0);
    assert.equal(d.CreateStateBlock(1,typed),0);
    assert.equal(d.SetSoftwareVertexProcessing(true),0);
    assert.equal(d.SetVertexShaderConstantF(255,new Float32Array(8),2),0);
    assert.equal(d.SetVertexShaderConstantF(2047,new Float32Array(4),1),0);
    assert.equal(named.block.Capture(),0);
    assert.equal(typed.block.Apply(),0);
    assert.deepEqual(get(d,255,2),pair);
    assert.deepEqual(get(d,2047),green);
    assert.equal(d.GetSoftwareVertexProcessing(),true);
    assert.equal(named.block.Apply(),0);
    assert.deepEqual(get(d,255,2),new Float32Array(8));
    assert.deepEqual(get(d,2047),green);
});
test('mixed float writes and VP switches are transactional across rejected packets', t=>{
    const d=fixture(t,0x80);
    assert.equal(d.SetVertexShaderConstantF(255,pair,2),0);
    const head=[sw,12,1,set,52,255,0,2,1,2,3,4,5,6,7,8];
    assert.throws(()=>d.commands(bytes(...head,0xffffffff,8),[]));
    assert.equal(d.GetSoftwareVertexProcessing(),false);
    assert.deepEqual(get(d,255,2),pair);
    assert.equal(d.commands(bytes(sw,12,1,set,36,2047,0,1,9,10,11,12),[]),2);
    assert.equal(d.GetSoftwareVertexProcessing(),true);
    assert.deepEqual(get(d,255,2),pair);
    assert.deepEqual(new Uint32Array(get(d,2047).buffer),Uint32Array.of(9,10,11,12));
    assert.throws(()=>d.commands(bytes(sw,12,2),[]));
    assert.equal(d.GetSoftwareVertexProcessing(),true);
});

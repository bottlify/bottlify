/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A device takes more objects at once than a large game makes, and those past the first thousands
 * are drawn by as the first are.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { commandSlot } from '../d3d9/commands.js';
import { createHere } from './live/twin.fixture.mjs';

const word = new DataView(new ArrayBuffer(4));
/** @param {number} value */
const float = value=>{
    word.setFloat32(0, value, true);
    return word.getUint32(0, true);
};
/** @param {string} name @param {number[]} args */
const record = (name, ...args)=>[commandSlot(name), (args.length + 2) * 4, ...args];
/** ps_2_0: def c0, which, 0, 0, 0; mov oC0, c0. @param {number} which */
const pixelOf = which=>Uint32Array.of(0xffff0200, 0x05000051, 0xa00f0000, float(which), 0, 0, 0,
    0x02000001, 0x800f0800, 0xa0e40000, 0xffff);
const LAYOUT = new Uint8Array(Uint32Array.of(0, 2).buffer);
const MANY = Object.freeze({ buffers: 12_000, textures: 20_000, shaders: 12_000,
    declarations: 3000 });
const FIRST = 100_000;

test('the last of thousands of buffers, textures, shaders and declarations is drawn by', ()=>{
    const gpu = createFakeDevice();
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64, {});
    for (let k = 0; k < MANY.buffers; k++)
    {
        probe.createVertexBuffer(FIRST + k, 64, 520, 0, 0);
    }
    for (let k = 0; k < MANY.textures; k++)
    {
        probe.createTexture(FIRST + k, 4, 4, 1, 0, 21, 1);
    }
    for (let k = 0; k < MANY.shaders; k++)
    {
        probe.createPixelShader(FIRST + k, pixelOf(k + 1));
    }
    for (let k = 0; k < MANY.declarations; k++)
    {
        probe.createVertexDeclaration(FIRST + k, LAYOUT);
    }
    const last = FIRST + MANY.buffers - 1;
    probe.lock(last).fill(0x3f);
    probe.unlock(last);
    const calls = [record('BeginScene'), record('SetStreamSource', 0, last, 0, 20),
        record('SetVertexDeclaration', FIRST + MANY.declarations - 1),
        record('SetTexture', 0, FIRST + MANY.textures - 1),
        record('SetPixelShader', FIRST + MANY.shaders - 1), record('DrawPrimitive', 4, 0, 1),
        ...Array.from({ length: 1500 }, (_, k)=>record('LightEnable', k, 1)),
        ...Array.from({ length: 1500 }, (_, k)=>record('SetTransform', 256 + k, 0,
            ...Array(16).fill(float(1)))),
        record('EndScene')];
    const words = Uint32Array.from(calls.flat());
    probe.input.set(new Uint8Array(words.buffer));
    assert.equal(probe.replay(words.byteLength), calls.length);
    probe.flush();
    assert.equal(gpu.count('draw'), 1);
    const written = gpu.of('writeBuffer').some((/** @type {any} */ { bytes })=>
        bytes.length === 64 && bytes.every((/** @type {number} */ one)=>one === 0x3f));
    assert.ok(written, 'its bytes reached the GPU');
    assert.deepEqual(gpu.errors, []);
    probe.destroy();
});

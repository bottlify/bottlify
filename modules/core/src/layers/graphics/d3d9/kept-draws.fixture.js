/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the gates of a kept thing share: a device that keeps what the last draw had is played a
 * seeded program beside one that works it out at every draw, and all the GPU was asked of each
 * is compared (`last-sampled.itest.js`, `kept-streams.itest.js`).
 */

import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { D3DFMT, D3DSWAPEFFECT } from './constants.js';

export const RAM_BASE = 0x40000000;
const RAM_SIZE = 8 << 20;

/** @param {number} type @param {number} index */
export const dst = (type, index)=>(0x80000000 | ((type & 7) << 28) | ((type & 0x18) << 8)
    | (0xf << 16) | index) >>> 0;
/** @param {number} type @param {number} index */
export const src = (type, index)=>(0x80000000 | ((type & 7) << 28) | ((type & 0x18) << 8)
    | (0xe4 << 16) | index) >>> 0;
/** @param {number} opcode @param {number} length */
export const op = (opcode, length)=>((length << 24) | opcode) >>> 0;

/** @param {number} seed */
export const random = seed=>{
    let state = seed;
    return (/** @type {number} */ below)=>{
        state = Math.imul(state, 1664525) + 1013904223 | 0;
        return (state >>> 16) % below;
    };
};

/**
 * A line for each thing the GPU was asked: an object by its number, bytes by their values.
 *
 * @param {any[]} calls
 */
export const linesOf = calls=>calls.map(call=>JSON.stringify(call, (key, value)=>{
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
    return value instanceof ArrayBuffer
        || (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer)
        ? `${value.byteLength}:${Buffer.from(value).toString('base64')}` : value;
}));

/**
 * What both APIs' devices are made over.
 *
 * @param {{ keepSampled?: boolean, keepStates?: boolean }} keeps
 */
export const machine = keeps=>{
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
        ...keeps };
    return { gpu, services, ram };
};
export const PARAMETERS = { swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
    backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8,
    enableAutoDepthStencil: false };

/** @param {string[]} kept @param {string[]} own @param {string} label */
export const sameLines = (kept, own, label)=>{
    const at = own.findIndex((line, k)=>line !== kept[k]);
    assert.ok(at < 0, `${label}, call ${at}:\n${kept[at]?.slice(0, 400)}\nfor\n${
        own[at]?.slice(0, 400)}`);
    assert.equal(kept.length, own.length, label);
};

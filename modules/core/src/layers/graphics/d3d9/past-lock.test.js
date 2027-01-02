/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program may write a whole buffer under a lock of four bytes of it. Windows hands out the
 * buffer's own memory, so all of it is drawn, and of a managed buffer what was locked alone
 * (Wine's test_map_partial_range). Through both halves, to what the GPU reads.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { machineHere } from '../remote/drawn-here.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { D3DPT } from '../d3d8/constants.js';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3D_OK } from './constants.js';

const PLACED_COLOUR = 0x44, VERTEX = 20, VERTICES = 3, LENGTH = VERTEX * VERTICES;
const DYNAMIC = 0x200, NOOVERWRITE = 0x1000, DISCARD = 0x2000;

for (const [name, usage, pool, offset, flags, seen] of
/** @type {[string, number, number, number, number, 'all' | 'locked'][]} */ ([
        ['the card\'s', 0, D3DPOOL.DEFAULT, 0, 0, 'all'],
        ['the card\'s, past its start', 0, D3DPOOL.DEFAULT, 20, 0, 'all'],
        ['the card\'s, NOOVERWRITE', 0, D3DPOOL.DEFAULT, 0, NOOVERWRITE, 'all'],
        ['a dynamic one', DYNAMIC, D3DPOOL.DEFAULT, 20, NOOVERWRITE, 'all'],
        ['a dynamic one, DISCARD', DYNAMIC, D3DPOOL.DEFAULT, 0, DISCARD, 'all'],
        ['the system\'s', 0, D3DPOOL.SYSTEMMEM, 20, 0, 'all'],
        ['a managed one', 0, D3DPOOL.MANAGED, 20, 0, 'locked']]))
{
    test(`what is written past the lock of ${name} buffer: ${seen} is drawn`, async()=>{
        const gpu = createFakeDevice();
        const here = machineHere({ gpu });
        /** @type {any} */
        const out = {};
        assert.equal(here.createDirect3D9({ backend: createBackend({ scratches: testScratch,
            device: gpu.device, queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 }) }).CreateDevice(
            { swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: 8,
                backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out), D3D_OK);
        const { device } = out;
        assert.equal(device.CreateVertexBuffer(LENGTH, usage, PLACED_COLOUR, pool, out), D3D_OK);
        const { buffer } = out;
        assert.equal(device.SetFVF(PLACED_COLOUR), D3D_OK);
        assert.equal(device.SetStreamSource(0, buffer, 0, VERTEX), D3D_OK);
        /** @param {number} at @param {number} size @param {number} how @param {number} value */
        const drawn = async(at, size, how, value)=>{
            assert.equal(buffer.Lock(at, size, out, how), D3D_OK);
            here.guest.setBytes(out.pBits - at, new Uint8Array(LENGTH).fill(value));
            assert.equal(buffer.Unlock(), D3D_OK);
            device.BeginScene();
            assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK);
            device.EndScene();
            assert.equal(device.Present(), D3D_OK);
            await device.idle();
            const { buffer: read, offset: from = 0 } = gpu.of('setVertexBuffer').at(-1);
            return [...read.bytes.subarray(from, from + LENGTH)];
        };
        assert.deepEqual(await drawn(0, 0, usage ? DISCARD : 0, 1), Array(LENGTH).fill(1));
        const want = seen === 'all' ? Array(LENGTH).fill(2)
            : Array(LENGTH).fill(1).fill(2, offset, offset + 4);
        assert.deepEqual(await drawn(offset, 4, flags, 2), want);
        assert.deepEqual(gpu.errors, []);
    });
}

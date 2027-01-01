/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { machine, PARAMETERS } from '../d3d9/kept-draws.fixture.js';
import { HANDED } from '../internal/handed.js';
import { createHere } from './live/twin.fixture.mjs';
import { rustFactory } from './live/root.mjs';

test('a refused lend reaches an unbound texture before the worker releases the writer', t=>{
    const { gpu, services } = machine({});
    const takers = new Set();
    const gpuDevice = Object.assign(gpu.device, { queue: gpu.queue });
    const factory = rustFactory(services, createHere, assert.fail, true);
    t.after(factory.closeAll);
    let at = 0, end = 0;
    const root = factory.make({ ...services, gpuDevice, takers,
        /** @param {number} start @param {number} length */
        handed(start, length){
            if (start >= end || start + length <= at)
            {
                return HANDED.NONE;
            }
            return start >= at && start + length <= end ? HANDED.ALL : HANDED.PART;
        },
        tookIn(){
            end = 0;
        },
    });
    /** @type {any} */
    const out = {};
    assert.equal(root.CreateDevice({ ...PARAMETERS }, out), 0);
    const d = out.device;
    assert.equal(d.CreateTexture(8, 8, 1, 0, 21, 1, out), 0);
    const texture = out.texture;
    assert.equal(texture.LockRect(0, out, null, 0), 0);
    const base = texture.levelBase(0, 0);
    at = base;
    end = base + 256;
    services.guest.setBytes(base, new Uint8Array(256).fill(7));
    assert.equal(texture.UnlockRect(0), 0);
    const owed = ()=>{
        for (const take of takers)
        {
            take(at, end - at);
        }
        assert.equal(end, 0, 'consumed before leaving the fence');
    };
    owed();
    services.guest.setBytes(base, new Uint8Array(256).fill(23));
    assert.equal(d.SetTexture(0, texture), 0);
    assert.equal(d.SetFVF(0x42), 0);
    const draw = ()=>{
        assert.equal(d.DrawPrimitiveUP(4, 1, new Uint8Array(48), 16), 0);
    };
    draw();
    const writes = ()=>gpu.calls.filter((/** @type {any} */ c)=>c.op === 'writeTexture'
        && c.bytes.length >= 32);
    assert.equal(writes().length, 1);
    assert.equal(writes()[0].bytes[0], 7);
    d.countedBy.flush();
    assert.equal(texture.LockRect(0, out, null, 0), 0);
    assert.equal(texture.UnlockRect(0), 0);
    at = base + 32;
    end = at + 32;
    owed();
    services.guest.setBytes(base, new Uint8Array(256).fill(81));
    draw();
    d.countedBy.flush();
    assert.equal(writes().length, 2);
    assert.deepEqual([...writes()[1].bytes], Array(32).fill(23));
    assert.equal(d.SetTexture(0, null), 0);
    texture.release();
    d.release();
    factory.closeAll();
    assert.equal(takers.size, 0);
});

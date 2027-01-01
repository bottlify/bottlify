/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { PARTS, sourceDigest } from '../../../../scripts/build-rust-bytes.mjs';
import { rustModule } from '../../../system/rust-module.js';
import { D3D_DEVICE_32, D3D_DEVICE_64, SOURCE_SHA256 } from './device.bytes.js';
import { createD3DDevices } from './device.js';
import { world } from './memory.fixture.js';

const INVALID = 0x8876086c;
const FULL = 0x8007000e;

test('device bytes match lib.rs and import only the shared memory and relocation bases', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.d3dDevice));
    for (const bytes of [D3D_DEVICE_32, D3D_DEVICE_64])
    {
        const module = new WebAssembly.Module(/** @type {BufferSource} */ (bytes));
        assert.deepEqual(WebAssembly.Module.imports(module).map(item=>item.name),
            ['memory', '__memory_base', '__table_base']);
    }
});

/** @typedef {Awaited<ReturnType<typeof world>>} World */

/** @param {World} env */
function limits({ engine, out, lo, hi, arena, run }){
    const { device, block, create, head, bytes } = engine;
    const kernel = /** @type {Record<string, (...args: number[]) => number>} */ (
        /** @type {unknown} */ (rustModule(run.memory, D3D_DEVICE_32, D3D_DEVICE_64)));
    assert.equal(bytes, kernel.bytes(2, 12));
    const before = arena.slice();
    assert.equal(kernel.bytes(0xffffffff, 1), 0);
    assert.equal(kernel.bytes(1, 0xffffffff), 0);
    assert.equal(kernel.open(head, bytes - 1, 2, 12), -1);
    assert.equal(kernel.open(0xffffffff, bytes, 2, 12), -1);
    assert.equal(kernel.device(0xffffffff, 1, 57, 7, 42), -1);
    for (const bad of [0, -1, 0.5, 0xffffffff, 2 ** 32 + 1, Infinity, NaN])
    {
        assert.throws(()=>createD3DDevices(run, { devices: bad, blocks: 1 }), RangeError);
        assert.throws(()=>createD3DDevices(run, { devices: 1, blocks: bad }), RangeError);
    }
    assert.throws(()=>create(8, 0, 64, lo, hi), /Unsupported/);
    assert.deepEqual(arena, before);
    assert.equal(create(9, 0, 64, lo, hi), 0);
    const id = out.getUint32(5, true);
    assert.equal(create(9, 1, 64, lo, hi), 0);
    const other = out.getUint32(5, true);
    assert.notEqual(other, id);
    assert.equal(create(9, 0, 64, lo, hi), FULL);
    assert.equal(out.getUint32(5, true), other);
    const start = head * 4;
    arena[0] ^= 1;
    assert.throws(()=>device(id, 57, 7, 42), /layout/);
    assert.throws(()=>device(id, 1), /layout/);
    arena[0] ^= 1;
    assert.equal(device(id, 58, 7, 0, 0, 0, 0), 0);
    assert.equal(device(id, 66, 0, 32, 0, 0, 0), 0);
    assert.equal(device(id, 68, 260, 13, 0, 0, 0), 0);
    assert.equal(device(id, 60), 0);
    assert.equal(device(id, 57, 7, 42), 0);
    const pending = arena.slice();
    const end = run.memory.buffer.byteLength;
    for (const [low, high] of [[lo, hi + 1], [0xffffffff, 0xffffffff], [start - 3, 0],
        [start + bytes - 1, 0], [start, 0], [(end - 3) >>> 0, Math.floor((end - 3) / 2 ** 32)]])
    {
        assert.equal(device(id, 58, 7, 0, 0, low, high), INVALID);
        assert.equal(device(id, 61, 0, 0, 0, low, high), INVALID);
        assert.equal(device(other, 59, 1, 0, 0, low, high), INVALID);
        assert.equal(create(9, 0, 64, low, high), INVALID);
    }
    assert.equal(out.getUint32(5, true), other);
    assert.deepEqual(arena, pending);
    assert.equal(device(id, 61, 0, 0, 0, lo, hi), 0);
    const saved = out.getUint32(5, true);
    assert.equal(block(other, saved, 4), INVALID);
    assert.equal(block(other, saved, 5), INVALID);
    assert.equal(block(id, id, 5), INVALID);
    assert.equal(device(saved, 60), INVALID);
    for (const bad of [0, 0xffff, 0xffffffff])
    {
        assert.equal(device(bad, 57, 7, 0), INVALID);
        assert.equal(block(id, bad, 5), INVALID);
    }
    assert.equal(block(id, saved, 1), 2);
    assert.equal(block(id, saved, 2), 1);
    assert.equal(block(id, saved, 3, lo, hi), 0);
    assert.equal(out.getUint32(5, true), id);
    assert.equal(device(id, 2), 2);
    assert.equal(block(id, saved, 5), 0);
    assert.equal(device(id, 58, 7, 0, 0, lo, hi), 0);
    assert.equal(out.getUint32(5, true), 42);
    assert.equal(device(id, 2), 1);
    assert.equal(block(id, saved, 2), 0);
    assert.equal(create(9, 0, 64, lo, hi), 0);
    const fresh = out.getUint32(5, true);
    assert.notEqual(fresh, id);
    assert.equal(device(id, 60), INVALID);
    assert.equal(device(fresh, 59, 1, 0, 0, lo, hi), 0);
    assert.notEqual(out.getUint32(5, true), saved);
    assert.equal(block(fresh, saved, 5), INVALID);
    assert.equal(block(fresh, out.getUint32(5, true), 2), 0);
    assert.equal(device(fresh, 2), 0);
    assert.equal(device(other, 2), 0);
}

/** @param {World} env */
function retry({ run, lo, hi, out }){
    /** @type {string[][]} */
    const losses = [];
    const engine = createD3DDevices(run, { devices: 1, blocks: 1,
        divergence: (api, detail, severity)=>losses.push([api, detail, severity]) });
    const { create, device, block, head, bytes } = engine;
    const arena = new Uint8Array(run.memory.buffer, head * 4, bytes);
    assert.throws(()=>create(7, 0, 64, lo, hi), /Unsupported/);
    assert.equal(create(9, 0, 64, lo, hi), 0);
    const id = out.getUint32(5, true);
    assert.equal(device(id, 59, 2, 0, 0, lo, hi), 0);
    const saved = out.getUint32(5, true);
    const before = arena.slice();
    assert.equal(device(id, 59, 1, 0, 0, lo, hi), FULL);
    assert.throws(()=>device(id, 70), /Unsupported/);
    assert.throws(()=>block(id, saved, 99), /Unsupported/);
    assert.deepEqual(losses.map(loss=>loss[2]), ['loss', 'loss', 'loss']);
    for (const bad of [-1, 1.25, NaN, Infinity, 2 ** 32 + lo])
    {
        assert.throws(()=>device(id, 58, 7, 0, 0, bad, hi), RangeError);
        assert.throws(()=>block(id, saved, 3, lo, bad), RangeError);
        assert.throws(()=>create(9, 0, 64, bad, hi), RangeError);
    }
    assert.throws(()=>device(id + 2 ** 32, 1), RangeError);
    assert.throws(()=>device(id, 57, 2 ** 32 + 7, 99), RangeError);
    assert.throws(()=>block(id, saved + 2 ** 32, 2), RangeError);
    assert.throws(()=>block(id, saved, 2 ** 32 + 2), RangeError);
    assert.equal(block(id, saved, 3, 0, 0), INVALID);
    assert.equal(block(id, saved, 3, head * 4, 0), INVALID);
    assert.equal(out.getUint32(5, true), saved);
    assert.deepEqual(arena, before);
    assert.equal(device(id, 60), 0);
    assert.equal(device(id, 67, 7, 32, 0xffffffff), 0);
    const pending = arena.slice();
    for (let i = 0; i < 2; i++)
    {
        assert.equal(device(id, 61, 0, 0, 0, lo, hi), FULL);
        assert.equal(out.getUint32(5, true), saved);
        assert.deepEqual(arena, pending);
    }
    assert.equal(block(id, saved, 2), 0);
    assert.equal(device(id, 61, 0, 0, 0, lo, hi), 0);
    const next = out.getUint32(5, true);
    assert.notEqual(saved, next);
    assert.equal(block(id, saved, 5), INVALID);
    assert.equal(block(id, next, 5), 0);
    assert.equal(device(id, 66, 7, 32, 0, lo, hi), 0);
    assert.equal(out.getUint32(5, true), 0xffffffff);
    engine.dispose();
    assert.throws(()=>device(id, 60), /closed/);
    engine.dispose();
}

/** @param {World} env */
function reused({ run, out, lo, hi }){
    const capacity = { devices: 1, blocks: 1 };
    const old = createD3DDevices(run, capacity);
    const { head, create, device, block, recording, dispose } = old;
    assert.equal(create(9, 1, 64, lo, hi), 0);
    const id = out.getUint32(5, true);
    assert.equal(device(id, 59, 1, 0, 0, lo, hi), 0);
    const number = out.getUint32(5, true);
    dispose();
    assert.equal(old.head, 0);
    const fresh = createD3DDevices(run, capacity);
    assert.equal(fresh.head, head);
    assert.equal(fresh.create(9, 0, 64, lo, hi), 0);
    assert.equal(out.getUint32(5, true), id);
    assert.equal(fresh.device(id, 59, 1, 0, 0, lo, hi), 0);
    assert.equal(out.getUint32(5, true), number);
    const live = new Uint8Array(run.memory.buffer, head * 4, fresh.bytes);
    const before = live.slice();
    dispose();
    assert.throws(()=>create(9, 1, 64, lo, hi), /closed/);
    assert.throws(()=>device(id, 57, 7, 42), /closed/);
    assert.throws(()=>device(id, 1), /closed/);
    assert.throws(()=>device(id, 2), /closed/);
    assert.throws(()=>block(id, number, 2), /closed/);
    assert.throws(()=>block(id, number, 5), /closed/);
    assert.throws(()=>recording(id), /closed/);
    assert.equal(out.getUint32(5, true), number);
    assert.deepEqual(live, before);
    assert.equal(fresh.block(id, number, 2), 0);
    assert.equal(fresh.device(id, 2), 0);
    fresh.dispose();
}

for (const wide of [false, true])
{
    const width = wide ? 'memory64' : 'memory32';
    test(`${width} original wasm signatures and fixed function defaults`, async t=>{
        const env = await world(wide);
        t.after(env.close);
        const { run, engine, lo, hi, out, frame, place } = env;
        const { head } = engine;
        const raw = /** @type {Record<string, (...args: number[]) => number>} */ (
            /** @type {unknown} */ (rustModule(run.memory, D3D_DEVICE_32, D3D_DEVICE_64)));
        assert.equal(raw.create(head, 9, 0, 64, lo, hi), 0);
        const id = out.getUint32(5, true);
        assert.equal(raw.device(head, id, 59, 1, 0, 0, lo, hi), 0);
        const saved = out.getUint32(5, true);
        frame.fill(0x33);
        assert.equal(raw.device(head, id, 47, 0, 0, 0, lo, hi), 0);
        assert.equal(raw.block(head, id, saved, 5, lo, hi), 0);
        assert.equal(raw.device(head, id, 48, 0, 0, 0, lo, hi), 0);
        const data = new DataView(frame.buffer, frame.byteOffset + 5, 24);
        assert.deepEqual(Array.from({ length: 6 }, (_, i)=>data.getUint32(4 * i, true)),
            [0, 0, 640, 480, 0, 0x3f800000]);
        if (wide)
        {
            const start = 2 ** 32 - 31;
            run.reach(place, start - place - 1, start - place + 65);
            const cross = new Uint8Array(run.memory.buffer, start - 1, 66);
            cross.fill(0x36);
            assert.equal(raw.device(head, id, 44, 2, 0, 0, start, 0), 0);
            cross.fill(0, 1, 65);
            assert.equal(raw.device(head, id, 45, 2, 0, 0, start, 0), 0);
            assert.ok(cross.every(byte=>byte === 0x36));
        }
        assert.equal(raw.block(head, id, saved, 2, 0, 0), 0);
        assert.equal(raw.device(head, id, 2, 0, 0, 0, 0, 0), 0);
    });

    test(`${width} bounds, layout, object lifetime, unsupported slots and retry`, async t=>{
        const env = await world(wide);
        t.after(env.close);
        limits(env);
        retry(env);
        reused(env);
    });

    test(`${width} hot device calls keep no heap or buffer per turn`, async t=>{
        const env = await world(wide);
        t.after(env.close);
        const { engine, out, lo, hi } = env;
        const { device, block } = engine;
        assert.equal(engine.create(9, 1, 64, lo, hi), 0);
        const id = out.getUint32(5, true);
        let value = 0;
        const turn = ()=>{
            device(id, 60);
            device(id, 57, 7, ++value);
            device(id, 69, 260, 13, value);
            device(id, 67, 7, 32, value);
            device(id, 44, 256, 0, 0, lo, hi);
            device(id, 46, 256, 0, 0, lo, hi);
            device(id, 49, 0, 0, 0, lo, hi);
            device(id, 51, 2, 0, 0, lo, hi);
            device(id, 53, 2, 1);
            device(id, 55, 0, 0, 0, lo, hi);
            device(id, 75, 0, 0, 0, lo, hi);
            device(id, 61, 0, 0, 0, lo, hi);
            const saved = out.getUint32(5, true);
            block(id, saved, 5);
            block(id, saved, 4);
            block(id, saved, 2);
            device(id, 68, 260, 13, 0, lo, hi);
        };
        const made = await bytesPerCall(turn, { calls: 10000 });
        assert.equal(out.getUint32(5, true), value);
        t.diagnostic(`${made} bytes per sixteen calls`);
        assert.ok(made < 8, `${made} bytes per turn`);
    });
}

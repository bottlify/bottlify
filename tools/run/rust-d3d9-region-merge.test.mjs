/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { machine, PARAMETERS, RAM_BASE } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import '../../modules/core/src/layers/graphics/webgpu/internal/gpu-flags.fixture.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
const INVALID = 0x8876086c;

/** @param {import('node:test').TestContext} t */
function pair(t){
    const fixture = machine({});
    /** @type {any} */
    const js = {};
    assert.equal(createDirect3D9({ ...fixture.services, backend: undefined,
        renderedElsewhere: true }).CreateDevice({ ...PARAMETERS }, js), 0);
    const { gpu, services, ram } = machine({});
    const gpuDevice = { ...gpu.device, createSampler: services.createSampler, queue: gpu.queue };
    /** @type {any} */
    let probe;
    let calls = 0;
    const factory = rustFactory(services, (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h, /** @type {any} */ settings)=>{
        probe = createProbeSync(device, wasm, w, h, settings);
        const merge = probe.mergeDirty;
        assert.equal(typeof merge, 'function');
        probe.mergeDirty = (/** @type {any[]} */ ...args)=>{ calls++; return merge(...args); };
        return probe;
    }, ()=>{});
    /** @type {any} */
    const rust = {};
    assert.equal(factory.make({ ...services, gpuDevice }).CreateDevice({ ...PARAMETERS }, rust), 0);
    t.after(factory.closeAll);
    t.after(()=>assert.deepEqual(gpu.errors, []));
    return { devices: [js.device, rust.device], ram: [fixture.ram, ram], probe,
        calls: ()=>calls };
}

const shapes = [
    ['Texture', [15, 9], 1], ['CubeTexture', [15], 6], ['VolumeTexture', [15, 9, 7], 1],
];
for (const [kind, dims, faces] of shapes)
{
    const box = kind === 'VolumeTexture', cube = faces === 6;
    /** @param {any} d @param {number} pool */
    function create(d, pool){
        /** @type {any} */
        const o = {};
        assert.equal(d['Create' + kind](.../** @type {any} */ (dims), 4, 0, 21, pool, o), 0);
        return o.texture;
    }
    /** @param {number} left @param {number} top @param {number} right @param {number} bottom */
    const area = (left, top, right, bottom, front = 0, back = 1)=>box
        ? { left, top, right, bottom, front, back } : { left, top, right, bottom };
    /** @param {any} tex @param {any} part @param {number} face */
    const add = (tex, part, face)=>box ? tex.AddDirtyBox(part) : tex.AddDirtyRect(part, face);
    /**
     * @param {any} tex @param {any} part @param {number} face @param {number} mip
     * @param {number} flags
     */
    const write = (tex, part, face, mip, flags)=>{
        const out = {};
        const result = box ? tex.LockBox(mip, out, part, flags)
            : cube ? tex.LockCubeRect(face, mip, out, part, flags)
                : tex.LockRect(mip, out, part, flags);
        assert.equal(result, 0);
        return box ? tex.UnlockBox(mip) : cube ? tex.UnlockCubeRect(face, mip)
            : tex.UnlockRect(mip);
    };
    test(kind + ' cold SYSTEMMEM marks, validation, take, consume and face isolation', t=>{
        const { devices, calls, probe } = pair(t);
        const [ref, got] = devices.map(d=>create(d, 2));
        let seed = 420916;
        /** @param {any} n */
        function rand(n){
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return (seed >>> 8) % n;
        }
        let accepted = 0, refused = 0;
        /** @param {number} face */
        function take(face){
            const expected = ref.takeDirtyRegion(face);
            const actual = got.takeDirtyRegion(face);
            assert.deepEqual(actual, expected);
            assert.equal(got.takeDirtyRegion(face), null);
            if (actual)
            {
                Object.freeze(actual);
            }
        }
        /** @param {any} region @param {any} face */
        function mark(region, face){
            const ret = add(ref, region, face);
            assert.equal(add(got, region, face), ret);
            if (ret === 0)
            {
                accepted++;
            }
            else
            {
                assert.equal(ret, INVALID);
                refused++;
            }
            if (region)
            {
                region.left = 111;
            } // scratch inputs must never be retained
        }
        mark(area(0, 0, 1, 0), 0);
        mark(area(1, 1, 2, 2), 0);
        for (let /** @type {any} */ face = 0; face < faces; face++) take(face);
        if (!box)
        {
            for (const face of [-1, faces, 0xffffffff, 2**32]) mark(null, face);
        }
        for (const p of [area(0, 0, 1, 1), area(-1, 1, 2, 3), area(1, 2, 2**32+3, 5),
            area(2, 2, 3, 3, -1, 2), area(2, 2, 3, 3, 0, 8), area(2, 2, 3, 3, 4, 4),
            area(0, 2, 4, 5), area(0, 0, NaN, 1)])
        {
            mark(p, 0);
        }
        take(0);
        for (let i = 0; i < 2048; i++)
        {
            const face = rand(faces);
            const x = rand(12), y = rand(6), z = rand(5);
            const p = i % 23 === 0 ? null : i % 5 === 0
                ? area(rand(24), rand(22), rand(21), rand(23), rand(9), rand(9))
                : area(x, y, x + 1 + rand(3), y + 1 + rand(3), z, z + 1 + rand(2));
            mark(p, face);
            if (i % 7 === 0)
            {
                take(face);
            }
        }
        for (let /** @type {any} */ face = 0; face < faces; face++) take(face);
        assert.equal(calls(), accepted + refused);
        assert(accepted > 1500 && refused > 300);
        assert.equal(probe.stats.textureWrites, 0);
        assert.equal(probe.stats.liveImages, 0);
        t.diagnostic(JSON.stringify({ kind, accepted, refused, calls: calls() }));
    });
    test(kind + ' UpdateTexture byte-for-byte, mixed writes and consumed regions', t=>{
        const { devices, ram, probe, calls } = pair(t);
        const src = devices.map(d=>create(d, 2)), dst = devices.map(d=>create(d, 0));
        function update(){
            const results = devices.map((d, i)=>{
                /** @type {any} */
                const o = {};
                assert.equal(d.UpdateTexture(src[i], dst[i], o), 0);
                return o.moves;
            });
            assert.deepEqual(results[1], results[0]);
            assert.deepEqual(ram[1], ram[0]);
            return results[0];
        }
        const initial = structuredClone(update());
        assert(initial.length);
        assert.equal(update().length, 0);
        for (const face of new Set([0, /** @type {any} */ (faces)-1]))
        {
            for (let level = 0; level < 4; level++)
            {
                const part = area(0, 0, 1, 1);
                for (const tex of src)
                {
                    assert.equal(write(tex, part, face, level, 0x10), 0);
                    assert.equal(write(tex, part, face, level, 0x8000), 0);
                }
                assert.equal(update().length, 0);
                for (let i = 0; i < 2; i++)
                {
                    for (const move of initial)
                    {
                        const start = move.from - RAM_BASE;
                        ram[i].fill(0x23 + level + face, start, start + move.fromPitch * move.rows);
                    }
                    assert.equal(write(src[i], part, face, level, 0), 0);
                    assert.equal(add(src[i], area(5, 2, 6, 4, 2, 3), face), 0);
                    assert.equal(add(src[i], area(5, 2, 5, 4), face), INVALID);
                }
                assert(update().length > 0);
                assert.equal(update().length, 0);
            }
            for (const tex of src) assert.equal(write(tex, null, face, 2, 0), 0);
            assert(update().length > 0);
        }
        assert.equal(probe.stats.textureWrites, 0);
        assert(calls() > 0);
    });
    if (!cube)
    {
        test(kind + ' packet repeated scratch, direct followup and rejected batch', t=>{
            const { devices, calls } = pair(t);
            const [ref, got] = devices.map(d=>create(d, 1));
            const slot = commandSlot(box ? 'VolumeTexture.AddDirtyBox' : 'Texture.AddDirtyRect');
            /** @param {any} p */
            const record = p=>[slot, box ? 40 : 32, 1, 1, p.left, p.top, p.right, p.bottom,
                ...box ? [p.front, p.back] : []];
            /** @param {any} parts */
            const send = parts=>devices[1].commands(
                new Uint8Array(Uint32Array.from(parts.flatMap(record)).buffer), parts.map(()=>got));
            ref.takeDirtyRegion();
            got.takeDirtyRegion();
            const p = area(1, 3, 4, 4, 1, 2), q = area(6, 1, 9, 5, 4, 7);
            assert.equal(send([p, q]), 2);
            assert.equal(calls(), 2);
            for (const v of [p, q]) assert.equal(add(ref, v, 0), 0);
            for (const tex of [ref, got]) assert.equal(add(tex, area(10, 4, 12, 8), 0), 0);
            assert.throws(()=>send([p, area(7, 0, 16, 1)]), /D3D9 error -1/);
            assert.equal(calls(), 3);
            assert.deepEqual(got.takeDirtyRegion(), ref.takeDirtyRegion());
        });
    }
}

test('dirty mark survives WASM growth and a level object writing the same texture', t=>{
    const { devices, probe, calls } = pair(t);
    /** @type {any} */
    const out = {};
    assert.equal(devices[1].CreateTexture(16, 8, 3, 0, 21, 2, out), 0);
    const texture = out.texture;
    texture.takeDirtyRegion();
    const first = { left: 1, top: 2, right: 3, bottom: 4 };
    assert.equal(texture.AddDirtyRect(first), 0);
    const before = /** @type {any} */ (probe.input.buffer);
    /** @type {any} */ (probe.createVertexBuffer)(3001, 65536, 0, 0, 1);
    assert.notEqual(/** @type {any} */ (probe.input.buffer), before);
    /** @type {any} */
    const level = {};
    assert.equal(texture.GetSurfaceLevel(1, level), 0);
    assert.equal(level.surface.LockRect({}, { left: 3, top: 1, right: 6, bottom: 3 }, 0), 0);
    assert.equal(texture.UnlockRect(1), 0);
    assert.deepEqual(texture.takeDirtyRegion(), { left: 1, top: 2, right: 12, bottom: 6 });
    assert.equal(calls(), 2);
    /** @type {any} */ (probe.releaseBuffer)(3001);
    level.surface.release();
    texture.release();
});

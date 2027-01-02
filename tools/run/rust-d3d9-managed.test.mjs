/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { machine,
    PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import { resources } from '../../modules/core/src/layers/graphics/d3d9-core/live/resources.mjs';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { DEVICE_RING_BYTES } from '../../modules/core/src/layers/graphics/seam/block.js';
import { D3DPOOL } from '../../modules/core/src/layers/graphics/d3d9/constants.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
/** @param {any} n */
const word = n=>new Uint32Array(Float32Array.of(n).buffer)[0];
/** @param {string} name @param {...any} args */
const record = (name, ...args)=>[commandSlot(name), 8 + args.length * 4, ...args];
const vertices = [[0, 0], [1, 0], [0, 1], [1, 1]].flatMap(([x, y])=>[
    word(x * 8), word(y * 8), word(0.5), word(1), 0xffffffff, word(x), word(y)]);
const draw = [record('BeginScene'), record('DrawPrimitiveUP', 5, 2, 1, 28, ...vertices),
    record('EndScene')];
const mark = record('Texture.AddDirtyRect', 1, 1, 6, 6, 10, 10);

/** @param {import('node:test').TestContext} t */
function setup(t){
    const { gpu, services } = machine({});
    /** @type {any[]} */
    const writes = [];
    /** @type {any[]} */
    const events = [];
    /** @type {any[]} */
    const staged = [];
    const gpuDevice = { ...gpu.device, createCommandEncoder(/** @type {any} */ descriptor){
        const encoder = gpu.device.createCommandEncoder(descriptor);
        const copy = encoder.copyBufferToTexture;
        encoder.copyBufferToTexture =
            (/** @type {any} */ from, /** @type {any} */ to, /** @type {any} */ size)=>{
                staged.push([to.mipLevel, ...to.origin, ...size, from.buffer.bytes[from.offset]]);
                copy(from, to, size);
            };
        return encoder;
    }, createSampler: services.createSampler,
    queue: { ...gpu.queue, submit(/** @type {any} */ items){
        events.push('submit');
        gpu.queue.submit(items);
    }, writeTexture(/** @type {any} */ to, /** @type {any} */ bytes, /** @type {any} */ layout,
        /** @type {any} */ size)
    {
        events.push('write');
        writes.push([to.mipLevel, ...to.origin, ...size, bytes[0]]);
    } } };
    const factory =
        rustFactory(services,
            (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
                /** @type {any} */ settings)=>
                createProbeSync(device, wasm, w, h, settings), ()=>{});
    t.after(factory.closeAll);
    const out = {}, made = {};
    assert.equal(factory.make({ ...services, gpuDevice }).CreateDevice({ ...PARAMETERS }, out), 0);
    const { device } = /** @type {any} */ (out);
    assert.equal(device.CreateTexture(16, 16, 2, 0, 21, 1, made), 0);
    const { texture } = /** @type {any} */ (made);
    /** @param {number} value */
    const fill = (value, flags = 0x8000)=>{
        for (const level of [0, 1])
        {
            /** @type {any} */
            const lock = {};
            assert.equal(texture.LockRect(level, lock, null, flags), 0);
            services.guest.view(lock.pBits, lock.Pitch * (16 >> level)).fill(value + level);
            assert.equal(texture.UnlockRect(level), 0);
        }
    };
    fill(1, 0);
    assert.equal(device.SetFVF(0x144), 0);
    assert.equal(device.SetTexture(0, texture), 0);
    /** @param {any} records @param {any} [refs] */
    const send = (records, refs = [])=>{
        const packet = new Uint8Array(Uint32Array.from(records.flat()).buffer);
        assert.equal(device.commands(packet, refs), records.length);
        return writes.splice(0);
    };
    assert.deepEqual(send(draw), whole(1));
    fill(10);
    assert.deepEqual(send(draw), []);
    device.countedBy.flush();
    events.length = 0;
    // What the kept commands write, once they are encoded.
    const copied = ()=>{
        device.countedBy.flush();
        return staged.splice(0);
    };
    return { send, texture, device, fill, events, copied };
}
/** @param {any} value */
const whole = value=>[[0, 0, 0, 0, 16, 16, 1, value], [1, 0, 0, 0, 8, 8, 1, value+1]];
/** @param {any} value */
const part = value=>[[0, 6, 6, 0, 4, 4, 1, value], [1, 3, 3, 0, 2, 2, 1, value+1]];
test('managed dirty region precedes the dependent draw in its packet', t=>{
    const { send, texture } = setup(t);
    assert.deepEqual(send([mark, ...draw], [texture]), part(10));
    assert.deepEqual(send(draw), []);
});
test('managed eviction restores all levels', t=>{
    const { send, device } = setup(t);
    assert.equal(device.EvictManagedResources(), 0);
    assert.deepEqual(send(draw), whole(10));
    assert.deepEqual(send(draw), []);
});
test('direct AddDirtyRect still updates only its rectangle', t=>{
    const { send, texture } = setup(t);
    assert.equal(texture.AddDirtyRect({ left: 6, top: 6, right: 10, bottom: 10 }), 0);
    assert.deepEqual(send(draw), part(10));
    assert.deepEqual(send(draw), []);
});
test('a packet may sample the old region before marking the new one', t=>{
    const { send, texture, events, copied } = setup(t);
    assert.deepEqual(send([...draw, mark, ...draw], [texture]), []);
    assert.deepEqual(copied(), part(10));
    // The queue's write would go ahead of the first draw.
    assert.deepEqual(events, ['submit']);
    assert.deepEqual(send(draw), []);
});

test('a run as long as a device\'s ring where a worker plays it in place is played', t=>{
    const { send, texture, device, copied } = setup(t);
    assert.ok(device.countedBy.input.byteLength >= DEVICE_RING_BYTES * 2);
    const ends = [...draw, mark, ...draw];
    // D3DRS_LIGHTING set over and over, 16 bytes each, up to the ring's end.
    const room = DEVICE_RING_BYTES * 2 - ends.flat().length * 4;
    const many = Array.from({ length: Math.floor(room / 16) },
        (_, i)=>record('SetRenderState', 137, i & 1));
    assert.deepEqual([...send([...draw, ...many, mark, ...draw], [texture]), ...copied()],
        part(10));
    assert.deepEqual(send(draw), []);
});

test('a region refused marks nothing of a managed mip, and the one before it is marked', t=>{
    const { send, texture, copied } = setup(t);
    const invalid = record('Texture.AddDirtyRect', 1, 1, 16, 16, 17, 17);
    assert.deepEqual(send([...draw, mark, invalid, ...draw], [texture, texture]), []);
    assert.deepEqual(copied(), part(10));
    assert.deepEqual(send(draw), []);
});

test('eviction reloads a hidden mip only when it becomes visible again', t=>{
    const { send, texture, device, copied } = setup(t);
    assert.equal(texture.SetLOD(1), 0);
    assert.equal(device.EvictManagedResources(), 0);
    assert.deepEqual(send(draw), whole(10).slice(1));
    assert.equal(texture.SetLOD(0), 1);
    assert.deepEqual([...send(draw), ...copied()], whole(10).slice(0, 1));
    assert.deepEqual(send(draw), []);
});
test('eviction marks all managed faces and volumes, leaving other pools and released objects'
    + ' alone', ()=>{
    const { services } = machine({});
    const root = createDirect3D9({ ...services, backend: undefined, renderedElsewhere: true });
    /** @type {any} */
    const out = {};
    assert.equal(root.CreateDevice(PARAMETERS, out), 0);
    const { device } = out;
    const expected = [];
    /** @type {any[]} */
    const marks = [];
    const store = resources(device, services.guest, {
        setDefaultSurfaces(){}, createTexture(){}, createCubeTexture(){}, createVolumeTexture(){},
        /** @param {any} id @param {any} level @param {any} face */
        invalidateTexture(id, level, face){ marks.push([id, level, face]); },
    }, {});
    for (const [kind, dims, faces] of [
        ['CubeTexture', [8], 6], ['VolumeTexture', [8, 8, 8], 1], ['Texture', [8, 8], 1],
    ])
    {
        /** @type {any} */
        const made = {};
        assert.equal(
            device['Create' + kind](.../** @type {any} */ (dims), 2, 0, 21, D3DPOOL.MANAGED, made),
            0);
        const id = store.identify(made.texture);
        for (let /** @type {any} */ face = 0; face < faces; face++)
        {
            expected.push([id, 0, face], [id, 1, face]);
        }
    }
    for (const pool of [D3DPOOL.DEFAULT, D3DPOOL.SYSTEMMEM, D3DPOOL.MANAGED])
    {
        /** @type {any} */
        const made = {};
        assert.equal(device.CreateTexture(8, 8, 2, 0, 21, pool, made), 0);
        store.identify(made.texture);
        if (pool === D3DPOOL.MANAGED)
        {
            made.texture.release();
        }
    }
    assert.equal(device.EvictManagedResources(), 0);
    assert.deepEqual(marks, expected);
});

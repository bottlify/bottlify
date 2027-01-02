/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { D3DERR_INVALIDCALL as INVALID, D3DPOOL, D3DRTYPE } from '../d3d9/constants.js';
import { IDIRECT3DDEVICE9_SLOTS } from '../d3d9/interfaces.js';
import { D3DPRESENT_PARAMETERS9, D3DPRESENT_PARAMETERS9_64 } from '../seam/structs.js';
import { createD3DDevices } from './device.js';
import { world } from './memory.fixture.js';

/** @typedef {Awaited<ReturnType<typeof world>>} World */
/** @typedef {World['engine']} Engine */
/** @typedef {(e: Engine, l: number, h: number, n: number) => number} Operation */
const D = Object.fromEntries(IDIRECT3DDEVICE9_SLOTS.map(([name], i)=>[name, i + 3]));
const HIGH = 2 ** 32;
const capacity = { devices: 2, blocks: 1 };
const FULL = 0x8007000e;

/** @param {World} env */
function prefixes({ engine, run, frame, out, lo, hi, arena }){
    const direct = createD3DDevices(run, capacity);
    const baseline = new Uint8Array(run.memory.buffer, direct.head * 4, direct.bytes);
    const start = engine.head * 4;
    const end = run.memory.buffer.byteLength;
    const data = (frame.byteOffset + 73) >>> 0;
    const high = Math.floor((frame.byteOffset + 73) / HIGH);
    const both = [engine, direct];

    /** @param {number} size @param {Operation} call @param {boolean} [optional]
     * @param {number} [span] */
    function retry(size, call, optional = false, span = size){
        const before = frame.slice();
        assert.deepEqual(arena, baseline);
        if (!optional)
        {
            assert.equal(call(engine, 0, 0, 0), INVALID);
        }
        for (const at of [start - span + 1, start, start + engine.bytes - 1, end - span + 1])
        {
            assert.equal(call(engine, at >>> 0, Math.floor(at / HIGH), 0), INVALID);
        }
        assert.equal(call(engine, 0xffffffff, 0xffffffff, 0), INVALID);
        assert.equal(call(engine, lo, hi + 1, size), INVALID);
        assert.deepEqual(frame, before);
        assert.deepEqual(arena, baseline);
        for (const n of [0, size - 1])
        {
            assert.equal(call(engine, lo, hi, n), engine.needBytes + size);
            assert.deepEqual(frame, before);
            assert.deepEqual(arena, baseline);
        }
        assert.equal(call(direct, lo, hi, size), 0);
        const wanted = frame.slice();
        frame.set(before);
        assert.equal(call(engine, lo, hi, size), 0);
        assert.deepEqual(frame, wanted);
        assert.deepEqual(arena, baseline);
    }

    for (const e of both)
    {
        assert.equal(e.create(9, 0, 64, lo, hi), 0);
    }
    const id = out.getUint32(5, true);
    for (const e of both)
    {
        assert.equal(e.create(9, 1, 64, lo, hi), 0);
    }
    const other = out.getUint32(5, true);
    retry(4, (e, l, h, n)=>e.resource(id, D3DRTYPE.VERTEXBUFFER, D3DPOOL.SYSTEMMEM, l, h, n));
    const vb = out.getUint32(5, true);
    retry(8, (e, l, h, n)=>e.counts(id, vb, l, h, n));
    retry(4, (e, l, h, n)=>e.object(id, vb, 3, l, h, n));
    for (const e of both)
    {
        assert.equal(e.device(id, 2), 2);
        assert.equal(e.device(id, D.SetStreamSource, 15, vb, 0xffffffff, 0x80000000), 0);
    }
    retry(12, (e, l, h, n)=>e.device(id, D.GetStreamSource, 15, 0, 0, l, h, n));
    retry(12, (e, l, h, n)=>e.getStream(id, 15, l, h, data, high, data + 8, high, n), false, 4);
    assert.equal(out.getUint32(5, true), vb);
    const scalars = new DataView(frame.buffer, frame.byteOffset + 73, 12);
    assert.equal(scalars.getUint32(0, true), 0xffffffff);
    assert.equal(scalars.getUint32(8, true), 0x80000000);
    retry(8, (e, l, h, n)=>e.getStream(id, 15, l, h, 0, 0, data, high, n), false, 4);
    assert.equal(scalars.getUint32(0, true), 0x80000000);
    retry(4, (e, l, h, n)=>e.getStream(id, 15, l, h, 0, 0, 0, 0, n));

    const before = frame.slice();
    assert.equal(engine.getStream(id, 15, lo, hi, lo + 1, hi), INVALID);
    assert.equal(engine.getStream(id, 15, lo, hi, data, high, data + 3, high), INVALID);
    assert.equal(engine.getStream(id, 15, lo, hi, data, high, start, 0), INVALID);
    assert.equal(engine.device(other, D.SetStreamSource, 0, vb), INVALID);
    assert.equal(engine.object(other, vb, 1), INVALID);
    assert.equal(engine.object(other, vb, 2), INVALID);
    assert.equal(engine.device(id, D.SetIndices, vb), INVALID);
    assert.equal(engine.device(id, D.SetTexture, 7, vb), INVALID);
    assert.equal(engine.device(id, D.SetVertexDeclaration, vb), INVALID);
    assert.equal(engine.device(id, D.SetVertexShader, vb), INVALID);
    assert.equal(engine.device(id, D.SetPixelShader, vb), INVALID);
    assert.equal(engine.device(id, D.SetStreamSource, 0, other), INVALID);
    assert.equal(engine.device(vb, 1), INVALID);
    assert.equal(engine.resource(id, 0, 0, lo, hi), INVALID);
    assert.equal(engine.resource(id, 6, 3, lo, hi), INVALID);
    assert.equal(engine.resource(id, 3, 4, lo, hi), INVALID);
    assert.throws(()=>engine.object(id, HIGH + vb, 1), RangeError);
    assert.throws(()=>engine.getStream(id, 1, lo, hi, -1), RangeError);
    assert.deepEqual(frame, before);
    assert.deepEqual(arena, baseline);

    /** @type {[number, number, number, number[]][]} */
    const cases = [
        [D.CreateVertexShader, D.SetVertexShader, D.GetVertexShader, [0xfffe0300, 0xffff]],
        [D.CreatePixelShader, D.SetPixelShader, D.GetPixelShader, [0xffff0200, 0xffff]],
        [D.CreateVertexDeclaration, D.SetVertexDeclaration, D.GetVertexDeclaration,
            [0, 2, 255, 17]],
    ];
    for (const [method, set, get, code] of cases)
    {
        const words = Uint32Array.from(code);
        const length = words.byteLength;
        frame.fill(0x55);
        frame.set(new Uint8Array(words.buffer), 5);
        const original = frame.slice();
        assert.equal(engine.device(id, method, words.length, lo + 1, hi, lo, hi), INVALID);
        assert.equal(engine.device(id, method, 0xffffffff, data, high, lo, hi), INVALID);
        assert.equal(engine.device(id, method, words.length, start, 0, lo, hi, 0), INVALID);
        assert.deepEqual(frame, original);
        retry(length, (e, l, h, n)=>e.device(id, method, words.length, data, high, l, h, n));
        const number = scalars.getUint32(0, true);
        frame.set(new Uint8Array(words.buffer), 73);
        retry(4, (e, l, h, n)=>e.device(id, method, words.length, l, h, data, high, length, n));
        const another = out.getUint32(5, true);
        assert.notEqual(another, number);
        for (const e of both)
        {
            assert.equal(e.object(id, another, 2), 0);
            assert.equal(e.device(id, set, number), 0);
            assert.equal(e.object(id, number, 2), 0);
        }
        retry(4, (e, l, h, n)=>e.device(id, get, 0, 0, 0, l, h, n));
        assert.equal(out.getUint32(5, true), number);
        retry(4, (e, l, h, n)=>e.object(id, number, 4, l, h, n));
        scalars.setUint32(0, length, true);
        frame.fill(0xbc, 0, 64);
        const untouched = frame.slice();
        assert.equal(engine.object(id, number, 4, data, high, 4, data + 3, high), INVALID);
        assert.deepEqual(frame, untouched);
        retry(length, (e, l, h, n)=>e.object(id, number, 4, data, high, 4, l, h, n), true);
        assert.deepEqual(frame.subarray(5, 5 + length), new Uint8Array(words.buffer));
    }

    for (const e of both)
    {
        assert.equal(e.device(id, D.BeginStateBlock), 0);
    }
    for (const stage of ['Vertex', 'Pixel'])
    {
        for (const suffix of ['F', 'I', 'B'])
        {
            const name = stage + 'ShaderConstant' + suffix;
            const size = suffix === 'B' ? 12 : 48;
            frame.fill(0xd7);
            for (const verb of ['Set', 'Get'])
            {
                const slot = D[verb + name];
                assert.equal(engine.device(id, slot, 1, 0), INVALID);
                assert.equal(engine.device(id, slot, 15, 0xffffffff, 0, lo, hi, 0), INVALID);
                retry(size, (e, l, h, n)=>e.device(id, slot, 3, 3, 0, l, h, n));
            }
        }
    }
    for (const e of both)
    {
        assert.equal(e.device(id, D.SetStreamSource, 4, vb, 77, 12), 0);
        assert.equal(e.device(id, D.EndStateBlock, 0, 0, 0, lo, hi), 0);
    }
    const block = out.getUint32(5, true);
    for (const e of both)
    {
        assert.equal(e.block(id, block, 5), 0);
        assert.equal(e.device(id, D.BeginStateBlock), 0);
        assert.equal(e.device(id, D.SetStreamSource, 4, vb, 13, 27), 0);
    }
    assert.equal(engine.device(id, D.EndStateBlock, 0, 0, 0, lo, hi), FULL);
    assert.deepEqual(arena, baseline);
    assert.equal(out.getUint32(5, true), block);
    for (const e of both)
    {
        assert.equal(e.block(id, block, 2), 0);
    }
    retry(4, (e, l, h, n)=>e.device(id, D.EndStateBlock, 0, 0, 0, l, h, n));
    for (const method of ['GetTexture', 'GetIndices', 'GetFVF', 'GetStreamSourceFreq',
        'GetNPatchMode'])
    {
        retry(4, (e, l, h, n)=>e.device(id, D[method], 0, 0, 0, l, h, n));
    }
    const layout = hi ? D3DPRESENT_PARAMETERS9_64 : D3DPRESENT_PARAMETERS9;
    frame.fill(0);
    const view = new DataView(frame.buffer, frame.byteOffset + 5, layout.SIZE);
    view.setUint32(layout.SwapEffect, 1, true);
    view.setUint32(layout.Windowed, 1, true);
    retry(layout.SIZE, (e, l, h, n)=>e.device(id, D.Reset, 40, 50, 0, l, h, n));
    direct.dispose();
}

/** @param {World} env */
function lifetime({ engine, arena, frame, lo, hi, out }){
    assert.equal(engine.create(9, 0, 64, lo, hi), 0);
    const id = out.getUint32(5, true);
    assert.equal(engine.resource(id, D3DRTYPE.TEXTURE, 1, lo, hi), 0);
    const first = out.getUint32(5, true);
    assert.equal(engine.device(id, D.SetTexture, 2, first), 0);
    assert.equal(engine.device(id, D.BeginStateBlock), 0);
    assert.equal(engine.device(id, D.SetTexture, 7, first), 0);
    assert.equal(engine.object(id, first, 2), 0);
    assert.equal(engine.counts(id, first, lo, hi), 0);
    assert.equal(out.getUint32(5, true), 0);
    assert.equal(out.getUint32(9, true), 2);
    const state = arena.slice();
    const before = frame.slice();
    assert.equal(engine.device(id, D.GetTexture, 2, 0, 0, lo, hi, 3), engine.needBytes + 4);
    assert.deepEqual(frame, before);
    assert.deepEqual(arena, state);
    assert.equal(engine.device(id, D.GetTexture, 2, 0, 0, lo, hi), 0);
    assert.equal(out.getUint32(5, true), first);
    assert.equal(engine.object(id, first, 2), 0);
    assert.deepEqual(arena, state);
    assert.equal(engine.device(id, 2), 0);
    assert.equal(engine.create(9, 0, 64, lo, hi), 0);
    const next = out.getUint32(5, true);
    assert.notEqual(next, id);
    assert.equal(engine.resource(next, D3DRTYPE.TEXTURE, 1, lo, hi), 0);
    const fresh = out.getUint32(5, true);
    assert.notEqual(fresh, first);
    const after = arena.slice();
    assert.equal(engine.device(next, D.SetTexture, 2, first), INVALID);
    assert.equal(engine.object(next, first, 1), INVALID);
    assert.equal(engine.object(next, first, 2), INVALID);
    assert.deepEqual(arena, after);
    assert.equal(engine.object(next, fresh, 2), 0);
    assert.equal(engine.device(next, 2), 0);
}

for (const wide of [false, true])
{
    const width = wide ? 'memory64' : 'memory32';
    test(`${width} object, shader, stream and Reset refusals and identical retries`, async t=>{
        const env = await world(wide, capacity, 256);
        t.after(env.close);
        prefixes(env);
    });

    test(`${width} object generations, recording teardown and zero-count retry`, async t=>{
        const env = await world(wide, capacity);
        t.after(env.close);
        lifetime(env);
    });

    test(`${width} a damaged binding cannot publish a number or release the wrong object`,
        async t=>{
            const env = await world(wide, capacity);
            t.after(env.close);
            const { engine, arena, frame, lo, hi, out } = env;
            assert.equal(engine.create(9, 0, 64, lo, hi), 0);
            const id = out.getUint32(5, true);
            assert.equal(engine.resource(id, D3DRTYPE.TEXTURE, 1, lo, hi), 0);
            const texture = out.getUint32(5, true);
            assert.equal(engine.resource(id, D3DRTYPE.INDEXBUFFER, 1, lo, hi), 0);
            const indices = out.getUint32(5, true);
            // Locate the changed cell by observation, independent of the Rust layout.
            const words = new Uint32Array(arena.buffer, arena.byteOffset, arena.length / 4);
            const initial = words.slice();
            assert.equal(engine.device(id, D.SetTexture, 7, texture), 0);
            const cell = words.findIndex((value, i)=>value === texture && initial[i] !== value);
            assert.ok(cell >= 0);
            assert.equal(engine.device(id, D.CreateStateBlock, 1, 0, 0, lo, hi), 0);
            const block = out.getUint32(5, true);
            words[cell] = indices;
            const damaged = words.slice();
            const before = frame.slice();
            assert.equal(engine.device(id, D.GetTexture, 7, 0, 0, lo, hi), INVALID);
            assert.equal(engine.device(id, D.SetTexture, 7, texture), INVALID);
            assert.equal(engine.block(id, block, 4), INVALID);
            assert.equal(engine.block(id, block, 5), INVALID);
            assert.deepEqual(frame, before);
            assert.deepEqual(words, damaged);
            words[cell] = texture;
            assert.equal(engine.block(id, block, 5), 0);
            assert.equal(engine.device(id, D.GetTexture, 7, 0, 0, lo, hi), 0);
            assert.equal(out.getUint32(5, true), texture);
        });

    test(`${width} sparse saved bindings and frequencies validate before any transfer`, async t=>{
        const env = await world(wide, capacity);
        t.after(env.close);
        const { engine, arena, frame, lo, hi, out } = env;
        assert.equal(engine.create(9, 0, 64, lo, hi), 0);
        const id = out.getUint32(5, true);
        assert.equal(engine.resource(id, D3DRTYPE.TEXTURE, 1, lo, hi), 0);
        const texture = out.getUint32(5, true);
        assert.equal(engine.resource(id, D3DRTYPE.INDEXBUFFER, 1, lo, hi), 0);
        const indices = out.getUint32(5, true);
        assert.equal(engine.device(id, D.BeginStateBlock), 0);
        assert.equal(engine.device(id, D.SetTexture, 0, texture), 0);
        const words = new Uint32Array(arena.buffer, arena.byteOffset, arena.length / 4);
        const single = words.slice();
        assert.equal(engine.device(id, D.SetTexture, 260, texture), 0);
        const held = words.findIndex((value, i)=>single[i] === 1 && value === 2);
        assert.ok(held >= 0);
        assert.equal(engine.device(id, D.SetIndices, indices), 0);
        const rate = 0x80000023;
        assert.equal(engine.device(id, D.SetStreamSourceFreq, 15, rate), 0);
        const pending = words.slice();
        assert.equal(engine.device(id, D.EndStateBlock, 0, 0, 0, lo, hi), 0);
        const block = out.getUint32(5, true);
        // Locate only the cells copied by End. The pending values can still be in the arena.
        /** @type {number[]} */
        const cells = [];
        for (let i = 0; i < words.length; i++)
        {
            if (words[i] === texture && pending[i] !== texture)
            {
                cells.push(i);
            }
        }
        assert.equal(cells.length, 2);
        const index = words.findIndex((value, i)=>value === indices && pending[i] !== indices);
        const freq = words.findIndex((value, i)=>value === rate && pending[i] !== rate);
        assert.ok(index >= 0 && freq >= 0);
        const before = frame.slice();
        const faults = [[index, texture], [cells[0], indices], [cells[1], indices],
            [freq, 0], [held, 1]];
        for (const [at, wrong] of faults)
        {
            const original = words[at];
            words[at] = wrong;
            const damaged = arena.slice();
            for (const slot of [4, 5, 2])
            {
                assert.equal(engine.block(id, block, slot), INVALID);
                assert.deepEqual(frame, before);
                assert.deepEqual(arena, damaged);
            }
            words[at] = original;
        }
        assert.equal(engine.block(id, block, 5), 0);
        assert.equal(engine.block(id, block, 4), 0);
        assert.equal(engine.block(id, block, 2), 0);
        assert.deepEqual(frame, before);
        assert.equal(engine.counts(id, texture, lo, hi), 0);
        assert.equal(out.getUint32(9, true), 2);
        assert.equal(engine.object(id, texture, 2), 0);
        assert.equal(engine.object(id, indices, 2), 0);
        assert.equal(engine.device(id, 2), 0);
    });

    test(`${width} a full shader store stays intact until a binding frees its pages`, async t=>{
        const env = await world(wide, capacity, 1 << 19);
        t.after(env.close);
        const { engine, arena, frame, out, lo, hi } = env;
        assert.equal(engine.create(9, 0, 64, lo, hi), 0);
        const id = out.getUint32(5, true);
        const data = frame.byteOffset + 32;
        const words = new Uint32Array(frame.buffer, data, 65536);
        words.fill(0xffff);
        words[0] = 0xfffe0300;
        words[1] = 0x7ffffffe;
        words[32769] = 0x7ffdfffe;
        const make = ()=>engine.device(id, D.CreateVertexShader, words.length, lo, hi,
            data >>> 0, Math.floor(data / HIGH), words.byteLength);
        // The crate's own answer, before its tables are laid out larger for the call (`grow`).
        const asked = (/** @type {number[]} */ ...args)=>
            engine.native.device_args(engine.head, id, ...args) >>> 0;
        assert.equal(make(), 0);
        const first = out.getUint32(5, true);
        assert.equal(engine.device(id, D.SetVertexShader, first), 0);
        assert.equal(engine.object(id, first, 2), 0);
        assert.equal(make(), 0);
        const second = out.getUint32(5, true);
        const before = arena.slice();
        const argument = frame.slice();
        assert.equal(asked(D.CreateVertexShader, words.length, lo, hi, data >>> 0,
            Math.floor(data / HIGH), words.byteLength, 4), FULL);
        assert.equal(asked(D.SetFVF, 2, 0, 0, 0, 0, 0xffffffff, 4), FULL);
        assert.deepEqual(frame, argument);
        assert.deepEqual(arena, before);
        assert.equal(engine.device(id, D.SetVertexShader, 0), 0);
        assert.equal(make(), 0);
        const third = out.getUint32(5, true);
        assert.notEqual(third, first);
        assert.equal(engine.device(id, D.SetVertexShader, first), INVALID);
        assert.equal(engine.object(id, second, 2), 0);
        assert.equal(engine.object(id, third, 2), 0);
        assert.equal(engine.device(id, 2), 0);
    });
}

test('memory64 constant data and an object result straddling 4 GiB', async t=>{
    const env = await world(true, capacity);
    t.after(env.close);
    const { run, place, engine, lo, hi, out } = env;
    const at = HIGH - 3;
    run.reach(place, at - place - 1, at - place + 34);
    const data = new Uint8Array(run.memory.buffer, at - 1, 34);
    assert.equal(engine.create(9, 0, 64, lo, hi), 0);
    const id = out.getUint32(5, true);
    data.set(Array.from({ length: 34 }, (_, i)=>i + 1));
    const expected = data.slice();
    assert.equal(engine.device(id, D.SetPixelShaderConstantF, 222, 2, 0, at, 0, 32), 0);
    data.fill(0, 1, 33);
    assert.equal(engine.device(id, D.GetPixelShaderConstantF, 222, 2, 0, at, 0, 32), 0);
    assert.deepEqual(data, expected);
    assert.equal(engine.resource(id, D3DRTYPE.VERTEXBUFFER, 1, lo, hi), 0);
    const number = out.getUint32(5, true);
    assert.equal(engine.device(id, D.SetStreamSource, 4, number, 13, 24), 0);
    assert.equal(engine.getStream(id, 4, at, 0, lo, hi, lo + 4, hi), 0);
    assert.equal(new DataView(data.buffer, at, 4).getUint32(0, true), number);
    assert.equal(out.getUint32(5, true), 13);
    assert.equal(out.getUint32(9, true), 24);
    assert.equal(data[0], expected[0]);
    assert.deepEqual(data.subarray(5), expected.subarray(5));
});

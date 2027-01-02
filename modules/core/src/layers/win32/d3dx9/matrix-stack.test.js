/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD3dxFunctions } from './functions.js';
import { deviceRig } from './device.fixture.js';

const D3DERR_INVALIDCALL = 0x8876086c;
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const bits = (/** @type {number} */ x)=>new Uint32Array(Float32Array.of(x).buffer)[0];

for (const pointerSize of /** @type {const} */ ([4, 8]))
{
    test(`a stack multiplies its top on the right, or on the left where it is local (${
        pointerSize} bytes a pointer)`, async()=>{
        const r = deviceRig({ pointerSize });
        const fns = /** @type {any} */ (createD3dxFunctions(/** @type {any} */ (r.host)));
        const out = r.heap.allocate(pointerSize);
        assert.equal(fns.D3DXCreateMatrixStack.handler([0, 0]), D3DERR_INVALIDCALL);
        assert.equal(fns.D3DXCreateMatrixStack.handler([0, out]), 0);
        const stack = r.view.getUint32(out, true);
        const object = r.published(stack);
        const { methods } = object.interfaceFor('{C7885BA7-F990-4FE7-922D-8515E477DD85}');
        const invoke = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
            methods.find((/** @type {any} */ m)=>m.name === name).invoke(object, args);
        const top = ()=>r.floats(invoke('GetTop'), 16);
        /** @param {number[]} a @param {number[]} b */
        const product = (a, b)=>a.map((_, i)=>[0, 1, 2, 3].reduce((sum, k)=>
            sum + a[(i & ~3) + k] * b[k * 4 + i % 4], 0));
        assert.deepEqual(top(), IDENTITY);
        const m = Array.from({ length: 16 }, (_, i)=>i * i % 7 - 2);
        const at = r.heap.allocate(64);
        r.putFloats(at, m);
        assert.equal(invoke('LoadMatrix', at), 0);
        const moved = [...IDENTITY.slice(0, 12), 2, 3, 4, 1];
        assert.equal(invoke('Translate', ...[2, 3, 4].map(bits)), 0);
        assert.deepEqual(top(), product(m, moved));
        invoke('LoadMatrix', at);
        invoke('TranslateLocal', ...[2, 3, 4].map(bits));
        assert.deepEqual(top(), product(moved, m));
        invoke('LoadMatrix', at);
        invoke('ScaleLocal', ...[2, 3, 4].map(bits));
        assert.deepEqual(top(), m.map((x, i)=>x * [2, 3, 4, 1][i >> 2]));
        invoke('LoadMatrix', at);
        invoke('MultMatrix', at);
        assert.deepEqual(top(), product(m, m));
        // A quarter turn about z, by an axis and by a roll.
        r.putFloats(at, [0, 0, 5]);
        for (const [name, ...args] of /** @type {[string, ...number[]][]} */ ([
            ['RotateAxis', at, bits(Math.PI / 2)],
            ['RotateYawPitchRollLocal', 0, 0, bits(Math.PI / 2)]]))
        {
            invoke('LoadIdentity');
            assert.equal(invoke(name, ...args), 0);
            [0, 1, 0, 0, -1, 0].forEach((x, i)=>assert.ok(Math.abs(top()[i] - x) < 1e-6, name));
        }
        for (const name of ['LoadMatrix', 'MultMatrix', 'MultMatrixLocal', 'RotateAxis'])
        {
            assert.equal(invoke(name, 0, 0), D3DERR_INVALIDCALL, name);
        }

        // Past the room it began with, and back down to an identity.
        invoke('LoadIdentity');
        for (let depth = 1; depth <= 40; depth++)
        {
            assert.equal(invoke('Push'), 0);
            invoke('Translate', bits(1), 0, 0);
            assert.equal(top()[12], depth);
        }
        for (let depth = 39; depth >= 0; depth--)
        {
            assert.equal(invoke('Pop'), 0);
            assert.equal(top()[12], depth);
        }
        invoke('Translate', bits(1), 0, 0);
        assert.equal(invoke('Pop'), 0);
        assert.deepEqual(top(), IDENTITY, 'the last one popped');
        const kept = invoke('GetTop');
        assert.equal(await r.method(stack, 2, []), 0);
        assert.ok(!r.live.has(kept), 'the matrices go with it');
    });
}

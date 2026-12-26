/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bytesPerCall } from '../../../tools/fixtures/allocation.mjs';
import { ATAN2_BYTES, keepingSign, signedAtan2 } from './host-math.js';
import { Body, EMPTY, ModuleBuilder } from './wasm/encoder.js';
import { ValType } from './wasm/types.js';

/** The wasm opcodes it is made of. */
const F64_EQ = 0x61, F64_LT = 0x63, I32_AND = 0x71;

test('fpatan keeps the sign of a zero over a host whose atan2 loses it, on every tier', ()=>{
    const { status, stdout, stderr } = spawnSync(process.execPath,
        [fileURLToPath(new URL('./testing/host-math.fixture.js', import.meta.url))],
        { encoding: 'utf8' });
    assert.equal(status, 0, stderr);
    assert.equal(stdout, 'every tier\n');
});

test('the bytes of the atan2 that keeps the sign are the module that does', t=>{
    const { f64 } = ValType;
    const m = new ModuleBuilder();
    const type = m.type({ params: [f64, f64], results: [f64] });
    const atan2 = m.importFunction('Math', 'atan2', type);
    const y = 0, x = 1, angle = 2;
    const b = new Body();
    b.localGet(y).localGet(x).call(atan2).localTee(angle);
    // Of x above zero alone: past it the angle is near pi, and no zero.
    b.f64const(0).op(F64_EQ).localGet(y).f64const(0).op(F64_LT).op(I32_AND);
    b.if(EMPTY).f64const(-0).return().end();
    b.localGet(angle);
    m.function(type, [f64], b, { exportAs: 'atan2' });
    const made = Buffer.from(m.toBytes()).toString('base64');
    t.diagnostic(made);
    assert.equal(ATAN2_BYTES, made);
});

test('an atan2 that keeps the sign is called from wasm with no object made of a number', async()=>{
    // Before the test below: an engine has one code for equal modules, made for the first's host.
    // The host's own under it, as a browser's is.
    const { f64, i32 } = ValType;
    const m = new ModuleBuilder();
    const type = m.type({ params: [f64, f64], results: [f64] });
    const called = m.importFunction('Math', 'atan2', type);
    const b = new Body();
    b.loop(EMPTY).localGet(1).localGet(2).call(called).localSet(2);
    b.localGet(0).i32const(1).op(0x6b).localTee(0).brIf(0).end().localGet(2);
    m.function(m.type({ params: [i32, f64, f64], results: [f64] }), [], b, { exportAs: 'turns' });
    const { turns } = /** @type {any} */ (new WebAssembly.Instance(new WebAssembly.Module(
        /** @type {Uint8Array<ArrayBuffer>} */ (m.toBytes())),
    { Math: { atan2: keepingSign(Math.atan2) } }).exports);
    const made = await bytesPerCall(()=>turns(1000, 0.3, 0.7), { calls: 300 });
    assert.ok(made / 1000 < 1, `${(made / 1000).toFixed(1)} bytes a call`);
});

test('an atan2 that keeps the sign answers as the host\'s own but there', ()=>{
    /** A host that loses it. @param {number} y @param {number} x */
    const losing = (y, x)=>{
        const angle = Math.atan2(y, x);
        return angle === 0 ? 0 : angle;
    };
    const signed = signedAtan2(losing);
    const some = [0, -0, 1, -1, 3, -3, 5e-324, -5e-324, 1e-310, -1e-310, 1e308, -1e308, Infinity,
        -Infinity, NaN, 0.1, -0.7];
    for (const y of some)
    {
        for (const x of some)
        {
            const angle = losing(y, x);
            assert.ok(Object.is(signed(y, x), angle === 0 && y < 0 ? -0 : angle), `${y}, ${x}`);
        }
    }
});

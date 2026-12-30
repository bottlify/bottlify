/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { GuestSpan } from '../../../system/byte-source.js';

/**
 * The compiler seam's entry points as a 64-bit program reaches them: the
 * addresses it passes are whole past 4 GiB (the compiling itself is
 * d3d10.test.js's).
 */

import { test } from 'node:test';
import { portOver } from '../../memory/pointers.fixture.js';
import assert from 'node:assert/strict';
import { createCompilerSeam } from './d3dcompiler.js';

test('D3DReflect reads a 64-bit program\'s shader past 4 GiB where it is', ()=>{
    // Cut to its low dword, 0x40000100 named nothing of the program's.
    const high = 0x1_4000_0000;
    const bytes = new Uint8Array(0x1000);
    bytes.set([0x44, 0x58, 0x42, 0x43], 0x100);
    /** @type {Uint8Array[]} */
    const reflected = [];
    const { exports } = createCompilerSeam({
        fields: { readU32: ()=>0, writeU32: ()=>{} },
        memory: {
            readMemory: ()=>assert.fail('the shader is read in place'),
            writeMemory: ()=>{},
            guest: portOver(bytes, {
                window(at, n){
                    assert.ok(at >= high, `read at 0x${at.toString(16)}`);
                    return bytes.subarray(at - high, at - high + n);
                },
            }, 8, high),
        },
        allocate: undefined,
        free: undefined,
        report: ()=>{},
        blobInto: ()=>0,
        readCString: ()=>'',
        callGuest: undefined,
        currentThread: undefined,
        reflect: (shader, riid, out)=>{
            assert.ok(shader instanceof GuestSpan);
            const bytesOut = new Uint8Array(shader.length);
            shader.guest.snapshot(shader.address, shader.length, bytesOut);
            reflected.push(bytesOut);
            assert.deepEqual([riid, out], [high + 0x200, high + 0x300]);
            return 0;
        },
    });
    assert.equal(exports.D3DReflect.handler([high + 0x100, 4, high + 0x200, high + 0x300]), 0);
    assert.deepEqual([...reflected[0]], [0x44, 0x58, 0x42, 0x43]);
});

test('a 64-bit program\'s macros and include are read at its width, past 4 GiB', async()=>{
    const high = 0x1_4000_0000;
    const bytes = new Uint8Array(0x2000);
    const guest = portOver(bytes, {}, 8, high);
    /** @type {(text: string) => number} */
    const text = (at=>value=>{
        const start = at;
        guest.setBytes(high + start, new TextEncoder().encode(`${value}\0`));
        at += value.length + 8 & ~7;
        return high + start;
    })(0x800);
    /** @param {number} at @param {number[]} values */
    const pointers = (at, ...values)=>values.forEach((value, index)=>
        guest.setPtr(high + at + index * 8, value));
    // Two macros and the pair of nulls that ends them; an ID3DInclude and its two methods.
    pointers(0x100, text('BY'), text('0.5'), text('EMPTY'), 0, 0, 0);
    pointers(0x200, high + 0x240);
    pointers(0x240, 0x1111, 0x2222);
    const file = 'float by() { return BY; }\n';
    const fileAt = text(file);
    /** @type {{ entry: number, args: number[] }[]} */
    const calls = [];
    /** @type {any[]} */
    const blobs = [];
    const { exports } = createCompilerSeam({
        fields: { readU32: guest.u32, writeU32: guest.set32 },
        memory: { readMemory: ()=>assert.fail('read in place'), writeMemory: guest.setBytes,
            guest },
        allocate: ()=>high + 0x400,
        free: ()=>{},
        report: ()=>{},
        blobInto: (out, source)=>{
            blobs.push([out, new TextDecoder().decode(/** @type {Uint8Array} */ (source))]);
            return 0;
        },
        readCString: at=>{
            const found = bytes.subarray(at - high);
            return new TextDecoder().decode(found.subarray(0, found.indexOf(0)));
        },
        callGuest: async call=>{
            calls.push(call);
            if (call.entry === 0x1111)
            {
                guest.setPtr(call.args[4], fileAt);
                guest.set32(call.args[5], file.length);
            }
            return 0;
        },
        currentThread: undefined,
        reflect: ()=>0,
    });
    const source = '#include "a.h"\nEMPTY float x = by();\n';
    guest.setPtr(high + 0x300, 0x5555_5555_5555);
    assert.equal(await exports.D3DPreprocess.handler([text(source), source.length, 0,
        high + 0x100, high + 0x200, high + 0x300, 0]), 0);
    assert.equal(guest.ptr(high + 0x300), 0, 'the out pointer is cleared whole');
    assert.deepEqual(calls.map(({ entry, args })=>[entry, args[0]]),
        [[0x1111, high + 0x200], [0x2222, high + 0x200]], 'Open, then Close, by the table');
    assert.equal(calls[0].args[4] % 8, 0, 'its out pointer on a pointer\'s boundary');
    assert.equal(calls[1].args[1], fileAt);
    assert.equal(blobs[0][0], high + 0x300);
    assert.match(blobs[0][1], /return 0\.5;/);
    assert.match(blobs[0][1], /\n *float x = by\(\);/);
});

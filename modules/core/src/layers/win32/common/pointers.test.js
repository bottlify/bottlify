/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { longCall } from './long-call.fixture.js';
import { shapeOf } from '../../../system/signature.js';
import { guestOver } from './guest.fixture.js';
import { countOf, numberAt, pointerWidth, wholeAddress, wholeNumber } from './pointers.js';

test('a 32-bit pointer is a dword', ()=>{
    const width = pointerWidth();
    assert.equal(width.size, 4);
    assert.deepEqual([...width.bytes(0x12345678)], [0x78, 0x56, 0x34, 0x12]);
    assert.deepEqual([...width.array([1, 2])], [1, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0]);
});

test('a 64-bit pointer is a qword whose high half is zero', ()=>{
    const width = pointerWidth(8);
    const bytes = new Uint8Array(16).fill(0xee);
    const view = new DataView(bytes.buffer);
    width.set(view, 8, 0x8badf00d);
    assert.deepEqual([...bytes.subarray(8)], [0x0d, 0xf0, 0xad, 0x8b, 0, 0, 0, 0]);
    assert.equal(width.get(view, 8), 0x8badf00d);
    assert.equal(width.array([7]).length, 16);
    assert.deepEqual([...width.array([7])], [7, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
});

test('a 64-bit integer by value: two dwords to a 32-bit callee, one slot to a 64-bit one', ()=>{
    assert.deepEqual(pointerWidth(4).quadword(0x1_0000_0002), [2, 1]);
    assert.deepEqual(pointerWidth(4).quadword(-1), [0xffffffff, 0xffffffff]);
    assert.deepEqual(pointerWidth(8).quadword(0x1_0000_0002), [0x1_0000_0002n]);
    assert.deepEqual(pointerWidth(8).quadword(-2), [0xffff_ffff_ffff_fffen]);
});

test('no other width', ()=>{
    assert.throws(()=>pointerWidth(2), RangeError);
});

test('an address as the engine holds it: unsigned below 4 GiB, whole past it', ()=>{
    assert.equal(wholeAddress(0x90000000 | 0), 0x90000000);
    assert.equal(wholeAddress(0x140001740), 0x140001740, 'not its low dword');
    assert.equal(wholeAddress(0), 0);
});

test('a pointer-sized integer is counted, answered and read whole', ()=>{
    assert.deepEqual([5, -1, 2 ** 32 + 5, 0x7ff8123456789abdn].map(countOf),
        [5, 0xffffffff, 0xffffffff, 0xffffffff], 'past a dword it is too many, not its low half');
    // A dword answer is widened by its sign: 2 GiB and more go as a bigint.
    assert.deepEqual([7, -1, 0x90000000, 0x7ff8123456789abdn].map(wholeNumber),
        [7, -1, 0x90000000n, 0x7ff8123456789abdn]);
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigUint64(0, 0x7ff8123456789abdn, true);
    assert.equal(numberAt(guestOver(bytes, 4), 0), 0x56789abd);
    assert.equal(numberAt(guestOver(bytes, 8), 0), 0x7ff8123456789abdn);
});

test('each function is declared the address arguments its signature names', ()=>{
    const handler = ()=>0;
    const places = (/** @type {any} */ spec, /** @type {any} */ form = undefined)=>shapeOf(spec,
        form).addresses;
    assert.deepEqual(places({ sig: 'HANDLE CreateFileA(LPCSTR n, DWORD a, DWORD s, '
        + 'LPSECURITY_ATTRIBUTES p, DWORD d, DWORD f, HANDLE t)', handler }), [0, 3]);
    assert.deepEqual(places({ sig: 'int Quad(LARGE_INTEGER n, LPCSTR p, LPCSTR q)', handler }), [2,
        3],
    'a quadword\'s halves are none');
    assert.deepEqual(places({ sig: 'int Float(LPCSTR p, float f)', handler }), [0],
        'a float is none');
    assert.deepEqual(places({ sig: 'int ByValue(LPCSTR p, GUID g, LPCSTR q)', handler }), [0, 5],
        'a structure\'s dwords are none');
    assert.deepEqual(places({ sig: 'int Short(LPCSTR p, LPCSTR q, LPCSTR r)', argBytes: 8,
        handler }),
    [0, 1], 'none past the arguments the spec says it has');
    assert.deepEqual(places({ sig: 'int Own(LPCSTR p, LPCSTR q)', addresses: [1], handler }), [1],
        'its own declaration stays');
    assert.deepEqual(places({ sig: 'int Member(LPCSTR p)', handler }, { thiscall: true }), [0, 1],
        'a member\'s this, and what the signature says after it');
    assert.deepEqual(places({ convention: 'thiscall', argBytes: 4, handler }, { thiscall: true }),
        [0]);
    assert.equal(places({ argBytes: 8, handler }), undefined, 'a spec with no signature says none');
    assert.deepEqual(places({ sig: 'int Run(WNDPROC proc, SIZE_T n)', handler }), [0],
        'a routine of the program\'s is an address, a size is none');
});

test('a C++ function whose decorated name answers an address answers it whole past 4 GiB',
    async()=>{
        const self = 0x140010000;
        /** @param {(args: number[]) => number} handler */
        const member = handler=>({ convention: 'thiscall', argBytes: 8, handler });
        const table = {
            '??0exception@@QAE@XZ': member(([at])=>at),
            '??0exception@@QEAA@XZ': member(([at])=>at),
            '??_Eexception@@UAEPAXI@Z': member(([at])=>at),
            '?what@exception@@UEBAPEBDXZ': member(([at])=>at + 8),
            '??4type_info@@AAEAAV0@ABV0@@Z': member(([at])=>at),
            '?_query_new_handler@@YAP6AHI@ZXZ': { argBytes: 0, handler: ()=>self },
            // Answers that are no address: a destructor, an int, void.
            '??1exception@@UAE@XZ': member(()=>0),
            '??8type_info@@QBEHABV0@@Z': member(()=>-1),
            '??_Fbad_cast@@QAEXXZ': member(()=>0),
        };
        const values = ['??1exception@@UAE@XZ', '??8type_info@@QBEHABV0@@Z',
            '??_Fbad_cast@@QAEXXZ'];
        for (const [name, spec] of Object.entries(table))
        {
            assert.equal(shapeOf(spec, { name }).returns, values.includes(name) ? undefined
                : 'pointer', name);
        }
        /** @param {string} name */
        const called = name=>({ ...table[/** @type {keyof typeof table} */ (name)],
            ...shapeOf(table[/** @type {keyof typeof table} */ (name)], { thiscall: true,
                name }) });
        assert.equal(await longCall(called('??0exception@@QAE@XZ'), [self, 0]), BigInt(self),
            'this, whole, both ways in');
        assert.equal(await longCall(called('?what@exception@@UEBAPEBDXZ'), [self, 0]),
            BigInt(self + 8));
        assert.equal(await longCall(called('?_query_new_handler@@YAP6AHI@ZXZ'), []), BigInt(self));
        assert.equal(await longCall(called('??8type_info@@QBEHABV0@@Z'), [self, 0]),
            0xffffffffffffffffn, 'an int sign-extended as ever');
    });

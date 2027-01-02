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
import {
    answered,
    countOf, forwarded, messageOf, numberAt, paramsOf, passedOn, pointerArg,
    pointerWidth, wholeAddress, wholeNumber, wholeAnswer, wideOf, wideParams,
} from './pointers.js';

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
    assert.deepEqual([answered(0x80004005), answered(0x1_4000_0000)],
        [0x80004005 | 0, 0x1_4000_0000]);
    assert.deepEqual([answered(0x1_4000_0000n), answered(0xffff_ffff_ffff_fffen), answered(0n)],
        [0x1_4000_0000, -2, 0], 'a LONG_PTR');
    assert.deepEqual(pointerWidth(4).pair(-1, 7), [-1, 7], 'a POINTL is two stack dwords');
    assert.deepEqual(pointerWidth(8).pair(-1, -7), [0xffff_fff9_ffff_ffffn], 'and one slot');
});

test('no other width', ()=>{
    assert.throws(()=>pointerWidth(2), RangeError);
});

test('a pointer argument whole: the low dword, and the high one a 64-bit call carries', ()=>{
    const args = /** @type {number[] & { high?: number[] }} */ ([0x40001000 | 0, -1]);
    assert.equal(pointerArg(args, 0), 0x40001000, 'no high half: the low dword unsigned');
    assert.equal(pointerArg(args, 1), 0xffffffff);
    args.high = [1, 0];
    assert.equal(pointerArg(args, 0), 0x140001000, 'an image at 0x140000000');
});

test('an address as the engine holds it: unsigned below 4 GiB, whole past it', ()=>{
    assert.equal(wholeAddress(0x90000000 | 0), 0x90000000);
    assert.equal(wholeAddress(0x140001740), 0x140001740, 'not its low dword');
    assert.equal(wholeAddress(0), 0);
});

test('a message\'s WPARAM and LPARAM are carried whole only where a dword does not say them', ()=>{
    // A WPARAM widens as a UINT, an LPARAM as a LONG: -1 is its sign's ones.
    assert.equal(wideParams(7, 0, -1, 0xffffffff), undefined);
    assert.equal(wideParams(0x80000001 | 0, 0, 5, 0), undefined);
    // A pointer past 2 GiB in an LPARAM has a zero high half, not its sign's.
    assert.deepEqual(wideParams(0, 0, 0x90000000 | 0, 0), { l: 0x90000000n });
    assert.deepEqual(wideParams(0x23456789, 1, 0x23456789, 1),
        { w: 0x123456789n, l: 0x123456789n });
    assert.deepEqual(wideParams(-1, 0xffffffff, 0, 0), { w: 0xffffffffffffffffn });

    const args = /** @type {number[] & { high?: number[] }} */ ([1, 2, 3, 0x90000000 | 0]);
    assert.equal(wideOf(args, 2, 3), undefined, 'a 32-bit call: the dwords are the values');
    assert.equal(wideOf(args, 2, 3, true), undefined);
    args.high = [0, 0, 0, 0];
    assert.deepEqual(wideOf(args, 2, 3), { l: 0x90000000n });
    args[3] = 5;
    assert.equal(wideOf(args, 2, 3), undefined);
    assert.deepEqual(wideOf(args, 2, 3, true), {}, 'a holder for a 64-bit send\'s answer');
});

test('a procedure is handed the whole value while it is still that dword\'s', ()=>{
    assert.deepEqual(paramsOf({ wParam: 0x80000001, lParam: 0xffffffff }), [0x80000001, -1]);
    assert.deepEqual(paramsOf({ wParam: 0x23456789, lParam: 0x90000000,
        wide: { w: 0x123456789n, l: 0x90000000n } }), [0x123456789n, 0x90000000n]);
    // A message converted on the way has another value in the dword: the dword's.
    assert.deepEqual(paramsOf({ wParam: 0x41, lParam: 0x200000,
        wide: { w: 0x123456789n, l: 0x90000000n } }), [0x41, 0x200000]);
});

test('a send answers the procedure\'s quadword where it is still the answer', ()=>{
    assert.equal(wholeAnswer(5, undefined), 5);
    assert.equal(wholeAnswer(0x90000000, { r: 0x90000000n }), 0x90000000n);
    assert.equal(wholeAnswer(0x23456789, { r: 0x123456789n }), 0x123456789n);
    assert.equal(wholeAnswer(1, { r: 0x123456789n }), 1, 'an answer changed on the way');
    assert.equal(wholeAnswer(null, { r: 1n }), null, 'a send that timed out');
});

test('an argument handed on to a routine: whole from a 64-bit caller, by its type', ()=>{
    const args = /** @type {number[] & { high?: number[] }} */ ([0x90000000 | 0, -1, 0x23456789]);
    assert.equal(forwarded(args, 0), 0x90000000 | 0, 'a 32-bit call\'s dword as it is');
    args.high = [0, 0xffffffff, 1];
    assert.equal(forwarded(args, 0), 0x90000000, 'a ULONG_PTR by zeros');
    assert.equal(forwarded(args, 0, true), 0x90000000n,
        'an LPARAM past 2 GiB is not its sign\'s');
    assert.equal(forwarded(args, 1, true), -1);
    assert.equal(forwarded(args, 1), 0xffffffffffffffffn);
    assert.equal(forwarded(args, 2), 0x123456789n);
});

test('a message is made of a call\'s arguments, and a call handed on keeps its halves', ()=>{
    const args = /** @type {any} */ ([7, 0x111, 0x123456789, 0x7ff8123456789abdn]);
    assert.deepEqual(messageOf([7, 0x111, 5, -1], 2, 3), { wParam: 5, lParam: 0xffffffff });
    args.high = [0, 0, 1, 0x7ff81234];
    assert.deepEqual(messageOf(args, 2, 3), { wParam: 0x23456789, lParam: 0x56789abd,
        wide: { w: 0x123456789n, l: 0x7ff8123456789abdn } });
    const on = passedOn([2 ** 32 + 8, 7, 0, 0, 0], args, { 2: 1, 3: 2, 4: 3 });
    assert.deepEqual([...on], [2 ** 32 + 8, 7, 0x111, 0x123456789, 0x7ff8123456789abdn]);
    assert.deepEqual(on.high, [1, 0, 0, 1, 0x7ff81234]);
    assert.equal(passedOn([1], [2], {}).high, undefined, 'a 32-bit call has none');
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

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paired, signatureAt } from './text.js';
import { createGuest } from './guest.js';
import { accessorsOver } from './guest.fixture.js';
import { UNTOUCHED, seeded, textsOf, unitsAt } from './text.fixture.js';

const SIZE = 0x8000;
const AT = 0x1ff0;

/** @param {Uint8Array} bytes @param {number} at @param {1 | 2} unit @param {number} count */
const unitsIn = (bytes, at, unit, count)=>Array.from({ length: count }, (_, i)=>(unit === 1
    ? bytes[at + i] : bytes[at + i * 2] | bytes[at + i * 2 + 1] << 8));

test('A and W write, measure and read a text alike, at every room', ()=>{
    const pick = seeded(1252);
    for (const text of textsOf(400))
    {
        // A frame ends inside the text, now and then inside a unit.
        const frames = [0x1000, AT + 1 + pick(20), 0x3000];
        const bytes = new Uint8Array(SIZE);
        const guest = createGuest(accessorsOver(bytes, [], 0, 0, frames));
        for (const width of [guest.A, guest.W])
        {
            const { unit, wide } = width;
            const whole = unitsAt(text, { wide });
            assert.equal(width.length(text), whole.length);
            for (const room of [0, 1, 2, whole.length, whole.length + 1, whole.length + 9,
                1 + pick(whole.length + 2)])
            {
                bytes.fill(UNTOUCHED);
                const kept = unitsAt(text, { wide, room: Math.max(room - 1, 0) });
                const label = `${JSON.stringify(text)} ${wide ? 'W' : 'A'} room ${room}`;
                assert.equal(width.write(AT, text, room), kept.length, label);
                assert.deepEqual(unitsIn(bytes, AT, unit, kept.length), kept, label);
                const end = AT + (room > 0 ? kept.length + 1 : 0) * unit;
                assert.ok(room === 0 || unitsIn(bytes, AT, unit, kept.length + 1).at(-1) === 0);
                assert.ok(bytes.subarray(end).every(one=>one === UNTOUCHED), `${label} past`);
                assert.ok(bytes.subarray(0, AT).every(one=>one === UNTOUCHED));
                assert.equal(width.fit(text, room), unitsAt(text, { wide, room }).length);
            }
            width.write(AT, text);
            const back = width.decode(Uint8Array.from(wide
                ? whole.flatMap(one=>[one & 0xff, one >>> 8]) : whole));
            assert.equal(width.read(AT), back);
            assert.equal(width.counted(AT, -1), back);
            assert.equal(width.counted(AT, whole.length), back);
            assert.equal(width.counted(AT, whole.length + 1), `${back}\0`);
            assert.equal(width.span(AT), whole.length);
            assert.equal(width.span(AT, 1), Math.min(whole.length, 1));
            assert.deepEqual([...width.encode(text, true)], [...width.encode(text),
                ...new Array(unit).fill(0)]);
            assert.equal(width.decode(width.encode(back)), wide ? text : back);
        }
    }
});

test('a null pointer reads as null, no units as an empty text, a long text whole', ()=>{
    const guest = createGuest(accessorsOver(new Uint8Array(0x20000)));
    for (const width of [guest.A, guest.W])
    {
        assert.equal(width.optional(0), null);
        assert.equal(width.optional(0x100), '');
        assert.equal(width.counted(AT, 0), '');
        const long = 'long text '.repeat(3000);
        assert.equal(width.write(AT, long), long.length);
        assert.equal(width.counted(AT, -1), long);
        assert.equal(width.read(AT, 7), 'long te');
    }
});

test('a text of any length is written whole or cut, across the conversion block\'s end', ()=>{
    const [source] = textsOf(1, 9).slice(-1);
    for (const length of [4095, 4096, 4097, 8191, 8192, 8193, 12288, 18000])
    {
        const value = source.repeat(Math.ceil(length / source.length)).slice(0, length);
        for (const wide of [false, true])
        {
            const units = unitsAt(value, { wide });
            for (const terminated of [true, false])
            {
                const end = terminated ? 1 : 0;
                for (const room of [undefined, -1, 0, 1, 2, length - 1, length, length + 1, 4096,
                    8192])
                {
                    const bytes = new Uint8Array(0xc000).fill(UNTOUCHED);
                    const guest = createGuest(accessorsOver(bytes));
                    const width = wide ? guest.W : guest.A;
                    const most = room ?? length + 1;
                    const kept = units.slice(0, Math.max(most - end, 0));
                    const label = `${length} ${wide ? 'W' : 'A'} ${terminated} room ${room}`;
                    assert.equal(width.write(AT, value, room, terminated), kept.length, label);
                    const written = [...kept, ...terminated && most > 0 ? [0] : []];
                    assert.deepEqual(unitsIn(bytes, AT, width.unit, written.length), written,
                        label);
                    assert.ok(bytes.subarray(AT + written.length * width.unit)
                        .every(one=>one === UNTOUCHED), `${label} past`);
                }
            }
        }
    }
});

test('a text with no terminator is written to its room and nothing after it', ()=>{
    const bytes = new Uint8Array(SIZE).fill(UNTOUCHED);
    const guest = createGuest(accessorsOver(bytes));
    for (const width of [guest.A, guest.W])
    {
        assert.equal(width.write(AT, 'abcd', 3, false), 3);
        assert.equal(width.counted(AT, 3), 'abc');
        assert.equal(bytes[AT + 3 * width.unit], UNTOUCHED);
    }
});

test('a signature written once is each width\'s own', ()=>{
    const load = 'int LoadString(HINSTANCE hInstance, UINT uID, LPTSTR lpBuffer, int cchBufferMax)';
    assert.equal(signatureAt(load, 'A'),
        'int LoadStringA(HINSTANCE hInstance, UINT uID, LPSTR lpBuffer, int cchBufferMax)');
    assert.equal(signatureAt(load, 'W'),
        'int LoadStringW(HINSTANCE hInstance, UINT uID, LPWSTR lpBuffer, int cchBufferMax)');
    const mixed = 'BOOL F(LPCTSTR a, PCTSTR b, TCHAR c, const TCHAR *d, DEVMODEA/W *e, LPTCH f)';
    assert.equal(signatureAt(mixed, 'A'),
        'BOOL FA(LPCSTR a, PCSTR b, CHAR c, const CHAR *d, DEVMODEA *e, LPCH f)');
    assert.equal(signatureAt(mixed, 'W'),
        'BOOL FW(LPCWSTR a, PCWSTR b, WCHAR c, const WCHAR *d, DEVMODEW *e, LPWCH f)');
});

test('an export declared once is its A and its W, each given its text', ()=>{
    const { A, W } = createGuest(accessorsOver(new Uint8Array(SIZE)));
    const table = paired({ A, W }, {
        GetName: { text: true, sig: 'int GetName(LPTSTR out, int room)', addresses: [0],
            handler: ([out, room], text, frame)=>[out, room, text, frame] },
        CharType: { text: true, sig: 'BOOL CharType(TCHAR one)', handler: ()=>1,
            A: { why: 'the A form reads no lead byte', handler: ()=>0 } },
        GetTick: { sig: 'DWORD GetTick(void)', handler: ()=>7 },
        lstrlen: { text: true, bare: 'A', sig: 'int lstrlen(LPCTSTR text)', handler: ()=>3 },
    });
    assert.deepEqual(Object.keys(table), ['GetNameA', 'GetNameW', 'CharTypeA', 'CharTypeW',
        'GetTick', 'lstrlenA', 'lstrlenW', 'lstrlen']);
    assert.equal(table.lstrlen, table.lstrlenA);
    assert.equal(table.GetNameW.sig, 'int GetNameW(LPWSTR out, int room)');
    assert.deepEqual(table.GetNameW.addresses, [0]);
    assert.deepEqual(table.GetNameA.handler([1, 2], 'frame'), [1, 2, A, 'frame']);
    assert.equal(table.GetNameW.handler([1, 2])[2], W);
    assert.deepEqual([table.CharTypeA.handler([1]), table.CharTypeW.handler([1])], [0, 1]);
    assert.equal(table.GetTick.handler(), 7);
    assert.ok(!('why' in table.CharTypeA) && !('text' in table.GetNameA));
    assert.throws(()=>paired({ A, W }, { F: { text: true, sig: 'void F(void)',
        handler: ()=>0, W: /** @type {any} */ ({ handler: ()=>1 }) } }), /FW parts from its twin/);
});

test('a mark on an entry, under a symbol, is on both its exports', ()=>{
    const { A, W } = createGuest(accessorsOver(new Uint8Array(SIZE)));
    const MARK = Symbol('mark');
    const { FA, FW } = /** @type {any} */ (paired({ A, W },
        { F: { text: true, sig: 'void F(void)', handler: ()=>0, [MARK]: true } }));
    assert.deepEqual([FA[MARK], FW[MARK], 'text' in FA], [true, true, false]);
});

test('what a library hands another beside its exports, under a symbol, stays in its table', ()=>{
    const { A, W } = createGuest(accessorsOver(new Uint8Array(SIZE)));
    const BESIDE = Symbol('beside');
    const table = /** @type {any} */ (paired({ A, W }, {
        F: { text: true, sig: 'void F(void)', handler: ()=>0 }, [BESIDE]: { item: 7 } }));
    assert.deepEqual(table[BESIDE], { item: 7 });
    assert.deepEqual(Object.keys(table), ['FA', 'FW'], 'and is no export');
});

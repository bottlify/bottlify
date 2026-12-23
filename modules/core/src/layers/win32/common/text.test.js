/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paired, signatureAt } from './text.js';
import { PAGES, UNTOUCHED, guestOfPage, seeded, textsOf, unitsAt } from './text.fixture.js';

const SIZE = 0x8000;
const AT = 0x1ff0;

/** @param {Uint8Array} bytes @param {number} at @param {1 | 2} unit @param {number} count */
const unitsIn = (bytes, at, unit, count)=>Array.from({ length: count }, (_, i)=>(unit === 1
    ? bytes[at + i] : bytes[at + i * 2] | bytes[at + i * 2 + 1] << 8));

for (const page of PAGES)
{
    test(`page ${page}: A and W write, measure and read a text alike, at every room`, ()=>{
        const pick = seeded(page);
        for (const text of textsOf(page, 150))
        {
            // A frame ends inside the text, now and then inside a character.
            const frames = [0x1000, AT + 1 + pick(20), 0x3000];
            const bytes = new Uint8Array(SIZE);
            const guest = guestOfPage(bytes, page, 4, frames);
            for (const width of [guest.A, guest.W])
            {
                const { unit, wide } = width;
                const whole = unitsAt(text, { page, wide });
                assert.equal(width.length(text), whole.length);
                for (const room of [0, 1, 2, whole.length, whole.length + 1, whole.length + 9,
                    1 + pick(whole.length + 2)])
                {
                    bytes.fill(UNTOUCHED);
                    const kept = unitsAt(text, { page, wide, room: Math.max(room - 1, 0) });
                    const label = `${JSON.stringify(text)} ${wide ? 'W' : 'A'} room ${room}`;
                    assert.equal(width.write(AT, text, room), kept.length, label);
                    assert.deepEqual(unitsIn(bytes, AT, unit, kept.length), kept, label);
                    const end = AT + (room > 0 ? kept.length + 1 : 0) * unit;
                    assert.ok(room === 0 || unitsIn(bytes, AT, unit, kept.length + 1).at(-1) === 0);
                    assert.ok(bytes.subarray(end).every(one=>one === UNTOUCHED), `${label} past`);
                    assert.ok(bytes.subarray(0, AT).every(one=>one === UNTOUCHED));
                    assert.equal(width.fit(text, room), unitsAt(text, { page, wide, room }).length);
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
}

test('a null pointer reads as null, no units as an empty text, a long text whole', ()=>{
    for (const page of PAGES)
    {
        const guest = guestOfPage(new Uint8Array(0x20000), page);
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
    }
});

test('a text with no terminator is written to its room and nothing after it', ()=>{
    for (const page of PAGES)
    {
        const bytes = new Uint8Array(SIZE).fill(UNTOUCHED);
        const guest = guestOfPage(bytes, page);
        for (const width of [guest.A, guest.W])
        {
            assert.equal(width.write(AT, 'abcd', 3, false), 3);
            assert.equal(width.counted(AT, 3), 'abc');
            assert.equal(bytes[AT + 3 * width.unit], UNTOUCHED);
        }
    }
});

test('page 932: a character whose second byte is a backslash is one character', ()=>{
    const guest = guestOfPage(new Uint8Array(SIZE), 932);
    // 0x835c and 0x955c: the letters a path split at bytes breaks on.
    assert.deepEqual([...guest.A.encode('ソ表')], [0x83, 0x5c, 0x95, 0x5c]);
    guest.A.write(AT, 'C:\\ソ表\\x');
    assert.equal(guest.cstr(AT), 'C:\\ソ表\\x');
    assert.equal(guest.A.write(AT, 'ソ表', 4), 2, 'half of the second is not written');
    assert.equal(guest.cstr(AT), 'ソ');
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
    const { A, W } = guestOfPage(new Uint8Array(SIZE), 1252);
    const table = paired({ A, W }, {
        GetName: { text: true, sig: 'int GetName(LPTSTR out, int room)', addresses: [0],
            handler: ([out, room], text, frame)=>[out, room, text, frame] },
        CharType: { text: true, sig: 'BOOL CharType(TCHAR one)', handler: ()=>1,
            A: { why: 'the A form reads no lead byte', handler: ()=>0 } },
        GetTick: { sig: 'DWORD GetTick(void)', handler: ()=>7 },
        lstrlen: { text: true, bare: true, sig: 'int lstrlen(LPCTSTR text)', handler: ()=>3 },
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

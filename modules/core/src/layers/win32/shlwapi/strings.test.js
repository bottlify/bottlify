/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTables } from '../common/run-tables.js';
import { roomy } from '../../cache/testing.fixture.js';
import { shlwapiMachine } from './memory.fixture.js';
import { createLocaleFunctions } from '../kernel32/locale.js';
import { testAtWidths } from '../common/guest.fixture.js';
import { STRRET } from '../common/strret.js';
import { byteSize, kbSize, timeInterval } from './strings.js';
import { argBytesOf } from '../../../system/signature.js';

const S_OK = 0;
const E_FAIL = 0x80004005;

const WIDTHS = /** @type {const} */ ([['A', false], ['W', true]]);

/** shlwapi over kernel32's own CompareString, as the win32 module wires them. */
function compared(){
    /** @type {any} */
    let kernel32 = null;
    const m = shlwapiMachine({ library: name=>(name === 'KERNEL32.dll' ? kernel32 : undefined) });
    kernel32 = createLocaleFunctions({ tables: runTables(roomy.api.space('tables',
        { idle: 'stay' })),
    guest: m.base.guest,
    setLastError: ()=>{},
    stringLength: (address, unit)=>{
        let length = 0;
        while ((unit === 1 ? m.memory[address + length]
            : m.view.getUint16(address + length * 2, true)) !== 0)
        {
            length++;
        }
        return length;
    },
    });
    return m;
}

test('StrChr finds the first place a character is, StrRChr the last', ()=>{
    // Wine's test_StrChrA, test_StrChrW, test_StrRChrA and test_StrRChrW.
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        const text = Array.from({ length: 96 }, (_, i)=>String.fromCharCode(32 + i)).join('');
        const at = m.put(text, wide);
        const unit = wide ? 2 : 1;
        for (let code = 33; code < 128; code++)
        {
            assert.equal(m.fns[`StrChr${suffix}`].handler([at, code]), at + (code - 32) * unit);
            assert.equal(m.fns[`StrChr${suffix}`].handler([at + (code - 31) * unit, code]), 0,
                'not in what follows it');
            assert.equal(m.fns[`StrRChr${suffix}`].handler([at, 0, code]),
                at + (code - 32) * unit);
            assert.equal(m.fns[`StrRChr${suffix}`].handler([at + (code - 31) * unit,
                at + 95 * unit, code]), 0);
        }
        const repeated = m.put('a.b.c', wide);
        assert.equal(m.fns[`StrChr${suffix}`].handler([repeated, 0x2e]), repeated + unit);
        assert.equal(m.fns[`StrRChr${suffix}`].handler([repeated, 0, 0x2e]), repeated + 3 * unit);
        assert.equal(m.fns[`StrRChr${suffix}`].handler([repeated, repeated + 3 * unit, 0x2e]),
            repeated + unit, 'the end is not searched');
        assert.equal(m.fns[`StrChr${suffix}`].handler([repeated, 0]), 0, 'never the terminator');
        assert.equal(m.fns[`StrChr${suffix}`].handler([0, 0x2e]), 0);
    }
    const m = shlwapiMachine();
    const wide = m.put('x\u4e2dy', true);
    assert.equal(m.fns.StrChrW.handler([wide, 0x4e2d]), wide + 2, 'a wide character beyond a byte');
    // Wine's test_StrChrW: a string of 16 352 characters is searched to its end.
    const long = m.put(Array.from({ length: 16352 }, (_, i)=>String.fromCharCode(32 + i)).join(''),
        true);
    assert.equal(m.fns.StrChrW.handler([long, 16383]), long + (16383 - 32) * 2);
    assert.equal(m.fns.StrChrW.handler([long + 2, 32]), 0);
    const narrow = m.put('x\u20acy');
    assert.equal(m.fns.StrChrA.handler([narrow, 0x80]), narrow + 1,
        'an ANSI byte is the page\'s character');
});

test('StrCmp, StrCmpI and the counted forms are CompareString less two', ()=>{
    // Wine's test_StrCmpA and test_StrCmpW.
    const m = compared();
    const abc = (/** @type {boolean} */ wide)=>m.put('abcdef', wide);
    const aBc = (/** @type {boolean} */ wide)=>m.put('aBcdef', wide);
    assert.notEqual(m.fns.StrCmpNA.handler([abc(false), aBc(false), 6]), 0);
    assert.equal(m.fns.StrCmpNIA.handler([abc(false), aBc(false), 6]), 0);
    assert.notEqual(m.fns.StrCmpNW.handler([abc(true), aBc(true), 5]), 0);
    assert.equal(m.fns.StrCmpNIW.handler([abc(true), aBc(true), 5]), 0);
    assert.equal(m.fns.StrCmpW.handler([m.put('abc', true), m.put('abc', true)]), 0);
    assert.equal(m.fns.StrCmpW.handler([m.put('abc', true), m.put('abd', true)]), -1);
    assert.equal(m.fns.StrCmpW.handler([m.put('abd', true), m.put('abc', true)]), 1);
    assert.equal(m.fns.StrCmpW.handler([m.put('ab', true), m.put('abc', true)]), -1);
    assert.equal(m.fns.StrCmpIW.handler([m.put('HeLLo', true), m.put('hello', true)]), 0);
    assert.equal(m.fns.StrCmpIW.handler([m.put('hellp', true), m.put('HELLO', true)]), 1);
    assert.equal(m.fns.StrCmpNW.handler([m.put('abcX', true), m.put('abcY', true), 3]), 0,
        'only the first three');
    assert.equal(m.fns.StrCmpNA.handler([m.put('ab'), m.put('abc'), 5]), -1,
        'a count past the end stops at the terminator');
    assert.equal(m.fns.StrCmpNIA.handler([m.put('x'), m.put('y'), 0]), 0, 'nothing compared');
    assert.equal(shlwapiMachine().fns.StrCmpIW.handler([0x10000, 0x10000]), 0,
        'without kernel32 the code units are compared');
});

test('StrCpyW, StrCpyNW and StrCatW copy and append', ()=>{
    // Wine's test_StrCpyW and test_StrXXX_overflows.
    const m = shlwapiMachine();
    const source = m.put('0123456789'.repeat(52), true, 0x800);
    let out = m.put('', true, 0x800);
    assert.equal(m.fns.StrCpyW.handler([out, source]), out);
    assert.equal(m.read(out, true), '0123456789'.repeat(52));

    out = m.put('', true, 0x800);
    m.memory.fill(0xbf, out, out + 0x800);
    assert.equal(m.fns.StrCpyNW.handler([out, source, 10]), out);
    assert.equal(m.view.getUint16(out + 18, true), 0);
    assert.equal(m.view.getUint16(out + 20, true), 0xbfbf);
    assert.equal(m.read(out, true), '012345678');

    m.memory.fill(0xbf, out, out + 0x800);
    assert.equal(m.fns.StrCpyNW.handler([out, 1, 1]), out, 'the source is not read');
    assert.deepEqual([m.view.getUint16(out, true), m.view.getUint16(out + 2, true)], [0, 0xbfbf]);
    m.memory.fill(0xbf, out, out + 0x800);
    assert.equal(m.fns.StrCpyNW.handler([out, 0, 10]), out, 'a null source is empty');
    assert.deepEqual([m.view.getUint16(out, true), m.view.getUint16(out + 2, true)], [0, 0xbfbf]);
    m.memory.fill(0xbf, out, out + 0x800);
    m.fns.StrCpyNW.handler([out, source, 0]);
    assert.equal(m.view.getUint16(out, true), 0xbfbf, 'no room, nothing written');

    out = m.put('abc', true);
    assert.equal(m.fns.StrCatW.handler([out, m.put('def', true)]), out);
    assert.equal(m.read(out, true), 'abcdef');
});

test('StrCatBuff cuts what it appends to the buffer, in both spellings', ()=>{
    // Wine's test_StrXXX_overflows.
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        const source = m.put('0123456789'.repeat(52), wide, 0x800);
        const out = m.put('', wide, 0x800);
        m.memory.fill(0xbf, out, out + 0x800);
        [...'012345678\0'].forEach((c, index)=>(wide
            ? m.view.setUint16(out + index * 2, c.charCodeAt(0), true)
            : m.memory.set([c.charCodeAt(0)], out + index)));
        assert.equal(m.fns[`StrCatBuff${suffix}`].handler([out, source, 100]), out);
        const at = (/** @type {number} */ index)=>(wide ? m.view.getUint16(out + index * 2, true)
            : m.memory[out + index]);
        assert.equal(at(99), 0);
        assert.equal(at(100), wide ? 0xbfbf : 0xbf);
        assert.equal(m.read(out, wide), `012345678${'0123456789'.repeat(9)}`);
        assert.equal(m.fns[`StrCatBuff${suffix}`].handler([out, source, 50]), out,
            'a buffer already full is left alone');
        assert.equal(m.read(out, wide).length, 99);
    }
});

test('StrDup copies into the heap, and an absent string is an empty one', ()=>{
    // Wine's test_StrDupA.
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        const copy = m.fns[`StrDup${suffix}`].handler([m.put('1.04 KB', wide)]);
        assert.notEqual(copy, 0);
        assert.equal(m.read(copy, wide), '1.04 KB');
        const empty = m.fns[`StrDup${suffix}`].handler([0]);
        assert.notEqual(empty, 0);
        assert.equal(m.read(empty, wide), '');
    }
});

testAtWidths('SHStrDup makes a wide copy from either spelling; no string is E_INVALIDARG',
    pointerSize=>{
        // Wine's test_SHStrDupN.
        for (const [suffix, wide] of WIDTHS)
        {
            const m = shlwapiMachine({ pointerSize });
            const out = m.count(0);
            m.memory.fill(0xcc, out, out + 8);
            assert.equal(m.fns[`SHStrDup${suffix}`].handler([m.put('GPU-Z', wide), out]), 0);
            const copy = m.base.guest.ptr(out);
            assert.notEqual(copy, 0);
            assert.equal(m.read(copy, true), 'GPU-Z', 'wide whichever spelling it came in');
            assert.equal(m.fns[`SHStrDup${suffix}`].handler([0, out]) >>> 0, 0x80070057);
            assert.equal(m.base.guest.ptr(out), 0);
            assert.equal(m.fns[`SHStrDup${suffix}`].handler([m.put('x', wide), 0]) >>> 0,
                0x80070057);
        }
    });

test('StrStr finds a string, case and all, and never an empty one', ()=>{
    // Wine's test_StrStrA and test_StrStrW.
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        const unit = wide ? 2 : 1;
        const hay = m.put('DeAdBeEf', wide);
        const cases = /** @type {[string, number | null][]} */ ([['', null], ['DeAd', 0],
            ['dead', null], ['AdBe', 2], ['adbe', null], ['BeEf', 4], ['beef', null]]);
        for (const [needle, index] of cases)
        {
            assert.equal(m.fns[`StrStr${suffix}`].handler([hay, m.put(needle, wide)]),
                index === null ? 0 : hay + index * unit, needle);
        }
        assert.equal(m.fns[`StrStr${suffix}`].handler([m.put('', wide), m.put('', wide)]), 0);
    }
});

test('StrStrI finds a string whatever its case, and never an empty one', ()=>{
    // Wine's test_StrStrIA and test_StrStrIW.
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        const unit = wide ? 2 : 1;
        const hay = m.put('DeAdBeEf', wide);
        const cases = /** @type {[string, number | null][]} */ ([['', null], ['DeAd', 0],
            ['dead', 0], ['AdBe', 2], ['adbe', 2], ['BeEf', 4], ['beef', 4], ['cafe', null]]);
        for (const [needle, index] of cases)
        {
            assert.equal(m.fns[`StrStrI${suffix}`].handler([hay, m.put(needle, wide)]),
                index === null ? 0 : hay + index * unit, needle);
        }
    }
});

testAtWidths('StrRetToBuf reads each kind of STRRET, frees a wide one, and cuts to the buffer',
    pointerSize=>{
        // Wine's test_StrXXX_overflows: XP's answer to a string cut short is S_OK.
        const m = shlwapiMachine({ pointerSize });
        const { pOleStr, uOffset, cStr } = STRRET.at(pointerSize);
        const strret = m.put('', false, 0x200);
        const long = '0123456789'.repeat(52);
        const out = m.put('', true, 0x800);

        m.memory.fill(0xbf, out, out + 0x800);
        const owned = m.put(long, true, 0x800);
        m.view.setUint32(strret, 0, true);
        m.base.guest.setPtr(strret + pOleStr, owned);
        assert.equal(m.fns.StrRetToBufW.handler([strret, 0, out, 10]), S_OK);
        assert.equal(m.read(out, true), '012345678');
        assert.equal(m.view.getUint16(out + 20, true), 0xbfbf);
        assert.deepEqual(m.freed, [owned], 'the string is the call\'s to free');

        m.view.setUint32(strret, 2, true);
        m.memory.set(new TextEncoder().encode(`${long.slice(0, 259)}\0`), strret + cStr);
        assert.equal(m.fns.StrRetToBufW.handler([strret, 0, out, 10]), S_OK);
        assert.equal(m.read(out, true), '012345678', 'STRRET_CSTR');

        m.view.setUint32(strret, 0, true);
        m.base.guest.setPtr(strret + pOleStr, 0);
        m.memory.fill(0xbf, out, out + 0x800);
        assert.equal(m.fns.StrRetToBufW.handler([strret, 0, out, 10]) >>> 0, E_FAIL, 'no string');
        assert.equal(m.read(out, true), '');
        m.view.setUint32(strret, 3, true);
        assert.equal(m.fns.StrRetToBufW.handler([strret, 0, out, 10]) >>> 0, E_FAIL,
            'no such kind');

        const item = m.put('\0\0name.txt', false);
        m.view.setUint32(strret, 1, true);
        m.view.setUint32(strret + uOffset, 2, true);
        const narrow = m.put('', false);
        assert.equal(m.fns.StrRetToBufA.handler([strret, item, narrow, 260]), S_OK,
            'STRRET_OFFSET');
        assert.equal(m.read(narrow), 'name.txt');
        assert.equal(m.fns.StrRetToBufA.handler([strret, 0, narrow, 260]) >>> 0, E_FAIL,
            'an offset into no item');
        assert.equal(m.fns.StrRetToBufA.handler([strret, item, 0, 260]) >>> 0, E_FAIL);
    });

test('each string function declares the arguments it pops', ()=>{
    const { fns } = shlwapiMachine();
    const expected = /** @type {Record<string, number>} */ ({
        StrChrA: 8, StrChrW: 8, StrRChrA: 12, StrRChrW: 12, StrCmpW: 8, StrCmpIW: 8,
        StrCmpNA: 12, StrCmpNW: 12, StrCmpNIA: 12, StrCmpNIW: 12, StrCpyW: 8, StrCpyNW: 12,
        StrCatW: 8, StrCatBuffA: 12, StrCatBuffW: 12, StrDupA: 4, StrDupW: 4, StrStrA: 8,
        StrStrW: 8, StrStrIA: 8, StrStrIW: 8, StrRetToBufA: 16, StrRetToBufW: 16,
        StrChrIA: 8, StrChrIW: 8, StrRStrIA: 12, StrRStrIW: 12, StrFromTimeIntervalA: 16,
        StrFromTimeIntervalW: 16,
    });
    for (const [name, bytes] of Object.entries(expected))
    {
        assert.equal(argBytesOf(fns[name]), bytes, name);
    }
});

test('StrCSpn counts the characters before one of the set, StrCSpnI ignoring case', ()=>{
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        const text = m.put('Data\\Maps.pff', wide);
        const call = (/** @type {string} */ name, /** @type {string} */ set)=>
            m.fns[`${name}${suffix}`].handler([text, m.put(set, wide)]);
        assert.equal(call('StrCSpn', '\\/'), 4);
        assert.equal(call('StrCSpn', 'm'), 13);
        assert.equal(call('StrCSpnI', 'm'), 5);
        assert.equal(call('StrCSpnI', 'D'), 0);
        assert.equal(call('StrCSpn', ''), 13);
        assert.equal(m.fns[`StrCSpnI${suffix}`].handler([0, text]), 0);
        assert.equal(argBytesOf(m.fns[`StrCSpnI${suffix}`]), 8);
    }
});

test('the I functions fold a unit at a time through Windows\' case table', ()=>{
    // A sharp s does not become two letters, and the dotless i is not i.
    const m = shlwapiMachine();
    const text = m.put('as', true);
    assert.equal(m.fns.StrCSpnIW.handler([text, m.put('ß', true)]), 2);
    assert.equal(m.fns.StrRChrIW.handler([m.put('ı', true), 0, 'i'.charCodeAt(0)]), 0);
    assert.equal(m.fns.StrStrIW.handler([m.put('ı', true), m.put('I', true)]), 0);
    const hay = m.put('xÿ', true);
    assert.equal(m.fns.StrStrIW.handler([hay, m.put('Ÿ', true)]), hay + 2);
});

test('StrChrI finds a character whatever its case', ()=>{
    // Wine's test_StrChrIA and test_StrChrIW: the capital comes first in the string.
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        const text = Array.from({ length: 96 }, (_, i)=>String.fromCharCode(32 + i)).join('');
        const at = m.put(text, wide);
        const unit = wide ? 2 : 1;
        for (let code = 0x41; code <= 0x58; code++)
        {
            const found = m.fns[`StrChrI${suffix}`].handler([at, code]);
            assert.equal(found, at + (code - 32) * unit);
            assert.notEqual(m.fns[`StrChrI${suffix}`].handler([found + unit, code]), 0,
                'the small letter after it');
        }
        for (let code = 0x61; code < 0x7a; code++)
        {
            assert.equal(m.fns[`StrChrI${suffix}`].handler([at + (code - 31) * unit, code]), 0);
        }
    }
});

test('StrRStrI finds the last match that starts before the end it is given', ()=>{
    // Wine's test_StrRStrI.
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        const unit = wide ? 2 : 1;
        const call = m.fns[`StrRStrI${suffix}`];
        const first = m.put('yAxxxxAy', wide);
        assert.equal(call.handler([first, first + 4 * unit, m.put('A', wide)]), first + unit);
        assert.equal(call.handler([first, first + 4 * unit, m.put('aX', wide)]), first + unit);
        assert.equal(call.handler([first, first + 4 * unit, m.put('Ay', wide)]), 0);
        const second = m.put('ABABABAB', wide);
        const ab = m.put('ab', wide);
        for (const [end, expected] of [[4, 2], [3, 2], [2, 0], [1, 0]])
        {
            assert.equal(call.handler([second, second + end * unit, ab]), second + expected * unit,
                `ending at ${end}`);
        }
        assert.equal(call.handler([second, second, ab]), 0);
        assert.equal(call.handler([second, 0, ab]), second + 6 * unit,
            'no end is the whole string');
    }
});

test('StrFromTimeInterval rounds to the second and cuts to the digits asked', ()=>{
    // Wine's test_StrFromTimeIntervalA, a sample of its table.
    for (const [ms, digits, text] of /** @type {[number, number, string][]} */ ([
        [1, 1, ' 0 sec'], [1, 7, ' 0 sec'], [1000000, 1, ' 10 min'], [1000000, 2, ' 16 min'],
        [1000000, 3, ' 16 min 40 sec'], [1999999, 1, ' 30 min'], [1999999, 3, ' 33 min 20 sec'],
        [3999997, 1, ' 1 hr'], [3999997, 2, ' 1 hr 6 min'], [3999997, 3, ' 1 hr 6 min 40 sec'],
        [149999851, 7, ' 41 hr 40 min 0 sec'], [150999850, 1, ' 40 hr'],
        [150999850, 3, ' 41 hr 50 min'], [150999850, 5, ' 41 hr 56 min 40 sec'],
    ]))
    {
        assert.equal(timeInterval(ms, digits), text, `${ms} to ${digits}`);
    }
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        const buffer = m.put(' '.repeat(32), wide);
        assert.equal(m.fns[`StrFromTimeInterval${suffix}`].handler([buffer, 32, 1000000, 3]), 14);
        assert.equal(m.read(buffer, wide), ' 16 min 40 sec');
        assert.equal(m.fns[`StrFromTimeInterval${suffix}`].handler([buffer, 5, 1000000, 3]), 4);
        assert.equal(m.read(buffer, wide), ' 16 ', 'cut to the buffer');
    }
});

test('a size is shown in bytes or three digits of its unit, and in kilobytes rounded up', ()=>{
    // Wine's StrFormatSize_results, against Windows.
    for (const [size, bytes, kb] of /** @type {[bigint, string, string][]} */ ([
        [-1023n, '-1023 bytes', '0 KB'], [309n, '309 bytes', '1 KB'], [10191n, '9.95 KB', '10 KB'],
        [100353n, '98.0 KB', '99 KB'], [1022286n, '998 KB', '999 KB'],
        [1046862n, '0.99 MB', '1,023 KB'], [1048574619n, '999 MB', '1,023,999 KB'],
        [1073741775n, '0.99 GB', '1,048,576 KB'],
        [0x0fffffffn << 32n | 0xfffffa9bn, '0.99 EB', '1,125,899,906,842,623 KB'],
    ]))
    {
        assert.equal(byteSize(size), bytes, `${size}`);
        assert.equal(kbSize(size), kb, `${size}`);
    }
    assert.equal(byteSize(2147483647n, true), '2.00 GB', 'rounded');
    assert.equal(byteSize(2147483647n), '1.99 GB', 'or cut');
    const m = shlwapiMachine();
    const out = m.put('', false, 0x40);
    assert.equal(m.fns.StrFormatByteSize64A.handler([10191, 0, out, 0x40]), out);
    assert.equal(m.read(out, false), '9.95 KB');
    assert.equal(m.fns.StrFormatKBSizeW.handler([1046862, 0, out, 0x20]), out);
    assert.equal(m.read(out, true), '1,023 KB');
    assert.equal(m.fns.StrFormatByteSizeEx.handler([0x7fffffff, 0, 1, out, 0x20]), S_OK);
    assert.equal(m.read(out, true), '2.00 GB');
    assert.equal(m.fns.StrFormatByteSizeEx.handler([1, 0, 10, out, 0x20]), 0x80070057 | 0);
    assert.equal(m.fns.StrFormatByteSizeEx.handler([1, 0, 2, out, 0]), 0x80070057 | 0);
});

test('the counted searches, the chained copy and the copies that say where they end', ()=>{
    // Wine's test_StrStrNW, test_StrStrNIW, test_StrCatChainW, test_StrCpyNXA, test_SHAnsiToAnsi.
    const m = shlwapiMachine();
    const text = m.put('DeAdBeEf', true);
    const beef = m.put('BeEf', true);
    assert.equal(m.fns.StrStrNW.handler([text, beef, 4]), 0, 'it must start within the count');
    assert.equal(m.fns.StrStrNW.handler([text, beef, 5]), text + 8);
    assert.equal(m.fns.StrStrNW.handler([text, m.put('beef', true), 9]), 0);
    assert.equal(m.fns.StrStrNIW.handler([text, m.put('beef', true), 9]), text + 8);
    assert.equal(m.fns.StrStrNIW.handler([text, m.put('', true), 9]), 0);
    assert.equal(m.fns.StrChrNW.handler([m.put('Testing String', true), 'r'.charCodeAt(0), 10]),
        0, 'not within the first ten');
    const buffer = m.put('', true, 0x40);
    m.memory.fill(0x11, buffer, buffer + 0x40);
    assert.equal(m.fns.StrCatChainW.handler([buffer, 4, 0, m.put('DeAd', true)]), 3);
    assert.equal(m.read(buffer, true), 'DeA');
    assert.equal(m.fns.StrCatChainW.handler([buffer, 4, 1, beef]), 3);
    assert.equal(m.read(buffer, true), 'DBe');
    assert.equal(m.view.getUint16(buffer + 8, true), 0x1111, 'nothing past the buffer');
    assert.equal(m.fns.StrCatChainW.handler([buffer, 32, -1, beef]), 7);
    assert.equal(m.read(buffer, true), 'DBeBeEf');
    assert.equal(m.fns.StrCatChainW.handler([buffer, 9, 10, beef]), 10, 'past the buffer');
    assert.equal(m.fns.StrCatChainW.handler([0, 0, 0, beef]), 0);
    const narrow = m.put('', false, 0x10);
    m.memory.fill(10, narrow, narrow + 8);
    assert.equal(m.fns.StrCpyNXA.handler([narrow, m.put('hello', false), 8]), narrow + 5);
    assert.deepEqual([...m.memory.slice(narrow, narrow + 8)], [...Buffer.from('hello'), 0, 10, 10]);
    assert.equal(m.fns.SHAnsiToAnsi.handler([m.put('hello', false), narrow, 8]), 6);
    assert.equal(m.fns.SHUnicodeToUnicode.handler([m.put('hello', true), buffer, 8]), 6);
    assert.equal(m.read(buffer, true), 'hello');
    assert.equal(m.fns.ChrCmpIA.handler([0x61, 0x41]), 0);
    assert.notEqual(m.fns.ChrCmpIW.handler([0x61, 0x42]), 0);
    assert.equal(m.fns.StrPBrkW.handler([text, m.put('xyB', true)]), text + 8);
});

test('wnsprintf formats as the C runtime does, and says when it did not fit', ()=>{
    // Wine's test_StrXXX_overflows.
    const m = shlwapiMachine();
    const buffer = m.put('', false, 0x40);
    const long = m.put('0123456789'.repeat(3), false);
    m.memory.fill(0xbf, buffer, buffer + 0x40);
    assert.equal(m.fns.wnsprintfA.handler([buffer, 10, m.put('%s', false), long]), -1);
    assert.equal(m.read(buffer, false), '012345678');
    assert.equal(m.memory[buffer + 10], 0xbf);
    assert.equal(m.fns.wnsprintfA.handler([buffer, 0x40, m.put('%d-%x', false), 42, 255]), 5);
    assert.equal(m.read(buffer, false), '42-ff');
    m.memory.fill(0xbf, buffer, buffer + 0x40);
    assert.equal(m.fns.wnsprintfA.handler([buffer + 1, 0, m.put('%s', false), long]), -1);
    assert.equal(m.memory[buffer + 1], 0xbf, 'no room, nothing written');
    assert.equal(m.fns.wnsprintfA.handler([buffer + 1, -1, m.put('%s', false), long]), -1);
    assert.deepEqual([m.memory[buffer], m.memory[buffer + 1], m.memory[buffer + 2]],
        [0xbf, 0, 0xbf], 'a negative size takes the terminator');
    const wide = m.put('', true, 0x40);
    assert.equal(m.fns.wnsprintfW.handler([wide, 0x20, m.put('%s!', true), m.put('hi', true)]), 3);
    assert.equal(m.read(wide, true), 'hi!');
    assert.equal(/** @type {any} */ (m.fns.wnsprintfW).convention, 'cdecl');
});

test('wvnsprintf formats as wnsprintf does, its arguments read from the list it is given', ()=>{
    // Watson's dw20 formats its report so; a list is the stack words it points at.
    const m = shlwapiMachine();
    const buffer = m.put('', false, 0x40);
    const list = m.put('', false, 0x40);
    m.view.setUint32(list, 42, true);
    m.view.setUint32(list + 4, m.put('x', false), true);
    assert.equal(argBytesOf(m.fns.wvnsprintfA), 16);
    assert.equal(m.fns.wvnsprintfA.handler([buffer, 0x40, m.put('%d-%s', false), list]), 4);
    assert.equal(m.read(buffer, false), '42-x');
    assert.equal(m.fns.wvnsprintfA.handler([buffer, 3, m.put('%d-%s', false), list]), -1);
    assert.equal(m.read(buffer, false), '42');
    const wide = m.put('', true, 0x40);
    m.view.setUint32(list + 4, m.put('y', true), true);
    assert.equal(m.fns.wvnsprintfW.handler([wide, 0x20, m.put('%d %s', true), list]), 4);
    assert.equal(m.read(wide, true), '42 y');
});

test('a 64-bit caller\'s variadic arguments are a slot of eight bytes each, passed or listed',
    ()=>{
        // %llu took the argument after it for its upper half, and the %s then read no pointer.
        const m = shlwapiMachine({ pointerSize: 8 });
        const buffer = m.put('', false, 0x80);
        const given = [-2, (1n << 40n) + 10n, m.put('end', false), 7];
        const format = m.put('%d|%llu|%s|%d', false);
        const list = m.put('', false, 0x200);
        given.forEach((value, at)=>m.view.setBigInt64(list + at * 8, BigInt(value), true));
        // The machine lays a variadic's arguments out as the caller does, and hands where.
        for (const [name, args] of /** @type {[string, any[]][]} */ ([
            ['wnsprintfA', given], ['wvnsprintfA', [list]]]))
        {
            m.memory.fill(0, buffer, buffer + 0x80);
            assert.equal(m.fns[name].handler([buffer, 0x80, format, ...args]), 22, name);
            assert.equal(m.read(buffer, false), '-2|1099511627786|end|7', name);
        }
    });

test('the C-locale comparisons order by character code, the I ones with case folded', ()=>{
    // Wine's string test (test_StrCmpC...): 'a' after 'B' by code, equal folded.
    const m = shlwapiMachine();
    for (const [suffix, wide] of WIDTHS)
    {
        const cmp = (/** @type {string} */ name, /** @type {string} */ a, /** @type {string} */ b,
            /** @type {number[]} */ ...rest)=>Math.sign(m.fns[`${name}${suffix}`].handler([
            m.put(a, wide), m.put(b, wide), ...rest]) | 0);
        assert.equal(cmp('StrCmpC', 'abc', 'abc'), 0);
        assert.equal(cmp('StrCmpC', 'a', 'B'), 1, 'by code, not by alphabet');
        assert.equal(cmp('StrCmpIC', 'a', 'B'), -1);
        assert.equal(cmp('StrCmpIC', 'ABC', 'abc'), 0);
        assert.equal(cmp('StrCmpNC', 'abcX', 'abcY', 3), 0);
        assert.equal(cmp('StrCmpNC', 'ab', 'abc', 3), -1, 'the shorter first');
        assert.equal(cmp('StrCmpNIC', 'ABCx', 'abcy', 3), 0);
    }
});

test('StrCmpLogicalW compares numbers by value and the rest without case', ()=>{
    const m = shlwapiMachine();
    const cmp = (/** @type {string} */ a, /** @type {string} */ b)=>
        m.fns.StrCmpLogicalW.handler([m.put(a, true), m.put(b, true)]);
    assert.equal(cmp('File2', 'File10'), -1);
    assert.equal(cmp('file10', 'FILE10'), 0);
    assert.equal(cmp('a', 'b'), -1);
    assert.equal(cmp('2', 'a'), -1, 'a number before a letter');
    assert.equal(cmp('x01', 'x1'), 1, 'leading zeros after');
    assert.equal(cmp('abc', 'ab'), 1);
});

test('StrNCat, StrRChrI, StrSpn and StrTrim work in place as documented', ()=>{
    const m = shlwapiMachine();
    for (const [suffix, wide] of WIDTHS)
    {
        const front = m.put('ab', wide, 64);
        assert.equal(m.fns[`StrNCat${suffix}`].handler([front, m.put('cdef', wide), 3]), front);
        assert.equal(m.read(front, wide), 'abcd', 'cchMax - 1 characters');
        const text = m.put('aXbxc', wide);
        assert.equal(m.fns[`StrRChrI${suffix}`].handler([text, 0, 0x78]),
            text + 3 * (wide ? 2 : 1), 'the last x of either case');
        assert.equal(m.fns[`StrRChrI${suffix}`].handler([text, 0, 0x71]), 0);
        assert.equal(m.fns[`StrSpn${suffix}`].handler([m.put('aabxa', wide), m.put('ab', wide)]),
            3);
        const padded = m.put('  word \t', wide);
        assert.equal(m.fns[`StrTrim${suffix}`].handler([padded, m.put(' \t', wide)]), 1);
        assert.equal(m.read(padded, wide), 'word');
        assert.equal(m.fns[`StrTrim${suffix}`].handler([padded, m.put(' ', wide)]), 0,
            'nothing to take');
    }
});

testAtWidths('StrRetToStr hands the text out in a block of the COM allocator, StrRetToBSTR as a'
    + ' BSTR, by an address of the program\'s width', pointerSize=>{
    /** @type {number[]} */
    const allocated = [];
    /** @type {Record<string, Record<string, { handler: (args: number[]) => number }>>} */
    const libraries = { 'ole32.dll': { CoTaskMemAlloc: { handler: ([size])=>{
        allocated.push(size);
        return 0x60000;
    } } }, 'OLEAUT32.dll': { SysAllocString: { handler: ()=>0x61000 } } };
    const m = shlwapiMachine({ pointerSize, library: name=>libraries[name] });
    const strret = m.put('', false, 0x120);
    m.view.setUint32(strret, 2, true);
    m.memory.set(new TextEncoder().encode('name\0'), strret + STRRET.at(pointerSize).cStr);
    const out = m.count(0);
    // What the caller's stack held there before.
    m.memory.fill(0xcc, out, out + 8);
    assert.equal(m.fns.StrRetToStrW.handler([strret, 0, out]), S_OK);
    assert.equal(m.base.guest.ptr(out), 0x60000);
    assert.equal(m.read(0x60000, true), 'name');
    assert.deepEqual(allocated, [10]);
    m.memory.fill(0xcc, out, out + 8);
    assert.equal(m.fns.StrRetToBSTR.handler([strret, 0, out]), S_OK);
    assert.equal(m.base.guest.ptr(out), 0x61000);
    assert.equal(m.fns.StrRetToStrA.handler([strret, 0, 0]) >>> 0, 0x80070057);
});

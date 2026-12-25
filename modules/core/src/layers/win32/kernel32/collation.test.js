/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NORM_IGNORECASE, NORM_IGNORENONSPACE, NORM_IGNORESYMBOLS, SORT_DIGITSASNUMBERS,
    SORT_STRINGSORT, compareAscii, compareText, sortKey } from './collation.js';

/** @param {Uint8Array} a @param {Uint8Array} b */
const compareKeys = (a, b)=>{
    for (let at = 0; at < Math.min(a.length, b.length); at++)
    {
        if (a[at] !== b[at])
        {
            return a[at] < b[at] ? -1 : 1;
        }
    }
    return Math.sign(a.length - b.length);
};

test('punctuation, then signs, then digits, then letters, a small letter before its capital', ()=>{
    // Wine's locale.c strings_sorted, as CompareString and the sort keys order them.
    const sorted = ['\'', '-', '!', '"', '.', ':', '\\', '_', '`', '{', '}', '+', '0', '1', '9',
        'a', 'A', 'b', 'B', 'c', 'C'];
    const shuffled = [...sorted].reverse();
    assert.deepEqual([...shuffled].sort((a, b)=>compareText(a, b, 0)), sorted);
    assert.deepEqual([...shuffled].sort((a, b)=>compareKeys(sortKey(a, 0), sortKey(b, 0))), sorted);
});

test('a word sort weighs the hyphen and the apostrophe last; a string sort as punctuation', ()=>{
    assert.equal(compareText('-o', '/m', 0), 1);
    assert.equal(compareText('-o', '/m', SORT_STRINGSORT), -1);
    assert.equal(compareText('\'o', '-o', 0), -1);
    assert.equal(compareText('a-', 'a', 0), 1);
    assert.equal(compareText('`o', '-m', 0), -1);
    assert.equal(compareText('`o', '-m', SORT_STRINGSORT), 1);
});

test('NUL counts for nothing; accents and case weigh after the letters; the flags drop them', ()=>{
    assert.equal(compareText('a\0\0', 'a', 0), 0);
    assert.equal(compareText('AAA', 'aab', 0), -1);
    assert.equal(compareText('AAA', 'aaa', 0), 1);
    assert.equal(compareText('ABC', 'ÁBC', 0), -1);
    assert.equal(compareText('ÁBC', 'ÁBC', 0), 0, 'composed or not');
    assert.equal(compareText('ABC', 'ÁBC', NORM_IGNORENONSPACE), 0);
    assert.equal(compareText('Salut', 'saLuT', NORM_IGNORECASE), 0);
    assert.equal(compareText('a.', 'a', NORM_IGNORESYMBOLS), 0);
    assert.equal(compareText('a', 'ą', 0), -1, 'Polish ą between a and b');
    assert.equal(compareText('ą', 'b', 0), -1);
    assert.equal(compareText('i', 'ı', 0), -1, 'Turkish dotless i after i');
    assert.equal(compareText('İ', 'ı', 0), 1, 'and before the dotted capital');
});

test('kana, widths and numbers as Windows orders them', ()=>{
    assert.equal(compareText('フ', 'ふ', 0), -1, 'katakana before hiragana');
    assert.equal(compareText('タ', 'ﾀ', 0), 1, 'a halfwidth form before the plain one');
    assert.equal(compareText('ビ', 'ピ', 0), -1, 'the voiced mark before the semi-voiced');
    assert.equal(compareText('1230', '321', 0), -1);
    assert.equal(compareText('1230', '321', SORT_DIGITSASNUMBERS), 1);
});

test('a sort key\'s levels end in 0x01, the key in 0x00, and order as the comparison does', ()=>{
    const key = sortKey('aB', 0);
    assert.equal(key[key.length - 1], 0);
    assert.equal(key.filter(byte=>byte === 1).length, 3);
    assert.ok([...key.subarray(0, key.length - 1)].every(byte=>byte >= 1));
    for (const [a, b] of [['a', 'A'], ['ab', 'aB'], ['-o', '/m'], ['é', 'e']])
    {
        assert.equal(compareKeys(sortKey(a, 0), sortKey(b, 0)), compareText(a, b, 0), `${a} ${b}`);
    }
    assert.deepEqual(sortKey('\tJUST! A\r\n', NORM_IGNORESYMBOLS | NORM_IGNORECASE),
        sortKey('justa', 0));
});

test('word sorting keeps both direction marks and ignores a zero-width space', ()=>{
    for (const mark of ['\u200e', '\u200f'])
    {
        assert.notEqual(compareText('a' + mark, 'a', 0), 0);
    }
    assert.equal(compareText('a\u200b', 'a', 0), 0);
});

test('numeric sorting counts all three Latin-1 superscripts as digits', ()=>{
    assert.equal(compareText('¹²³', '123', SORT_DIGITSASNUMBERS), 0);
});

test('ASCII texts compared in place order as their weights do, at either width', ()=>{
    let seed = 7;
    const draw = (/** @type {number} */ below)=>{
        seed = Math.imul(seed, 1103515245) + 12345 >>> 0;
        return (seed >>> 8) % below;
    };
    const bytes = new DataView(new ArrayBuffer(256));
    const guest = { u8: (/** @type {number} */ at)=>bytes.getUint8(at),
        u16: (/** @type {number} */ at)=>bytes.getUint16(at, true) };
    // Few characters, so that many pairs are equal but for a later level.
    const letters = 'aAbB-\'1 .+_\0\x01';
    const seen = new Set();
    for (let round = 0; round < 40000; round++)
    {
        const flags = [0, NORM_IGNORECASE, SORT_STRINGSORT, NORM_IGNORESYMBOLS,
            NORM_IGNORECASE | SORT_STRINGSORT, NORM_IGNORENONSPACE][draw(6)];
        const unit = /** @type {1 | 2} */ (1 + draw(2));
        const texts = [0, 0].map(()=>Array.from({ length: draw(6) }, ()=>(draw(4) === 0
            ? String.fromCharCode(draw(128)) : letters[draw(letters.length)])).join(''));
        texts.forEach((text, which)=>[...text].forEach((character, at)=>(unit === 1
            ? bytes.setUint8(which * 128 + at, character.charCodeAt(0))
            : bytes.setUint16(which * 128 + at * 2, character.charCodeAt(0), true))));
        const order = compareAscii(guest, 0, texts[0].length, 128, texts[1].length, unit, flags);
        assert.equal(order, compareText(texts[0], texts[1], flags),
            `${JSON.stringify(texts)} ${flags}`);
        seen.add(order);
    }
    assert.equal(seen.size, 3);
});

test('a text to its terminator is compared in place, another than ASCII is not', ()=>{
    const bytes = new Uint8Array(64);
    const guest = { u8: (/** @type {number} */ at)=>bytes[at], u16: ()=>0 };
    bytes.set([0x61, 0x62, 0, 0x7a], 0);
    bytes.set([0x61, 0x62, 0, 0x79], 32);
    assert.equal(compareAscii(guest, 0, -1, 32, -1, 1, 0), 0);
    assert.equal(compareAscii(guest, 0, 4, 32, 4, 1, 0), 1);
    bytes[33] = 0xe9;
    assert.equal(compareAscii(guest, 0, -1, 32, -1, 1, 0), null);
    assert.equal(compareAscii(guest, 0, 1, 0, 1, 1, SORT_DIGITSASNUMBERS), null);
});

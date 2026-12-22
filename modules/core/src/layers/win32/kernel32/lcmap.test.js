/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LCMAP_FULLWIDTH, LCMAP_HALFWIDTH, LCMAP_HIRAGANA, LCMAP_KATAKANA, LCMAP_LOWERCASE,
    LCMAP_SORTKEY, LCMAP_TITLECASE, LCMAP_UPPERCASE, mapText, validMapFlags } from './lcmap.js';
import { isSymbol } from './collation.js';

const NORM_IGNORENONSPACE = 0x2;
const NORM_IGNORESYMBOLS = 0x4;
/** @param {string} text @param {number} flags */
const map = (text, flags)=>mapText(text, flags, isSymbol, false);

test('case, one character for one', ()=>{
    assert.equal(map('\tjust! a, 1/*+-.', LCMAP_UPPERCASE), '\tJUST! A, 1/*+-.');
    assert.equal(map('STRAßE', LCMAP_LOWERCASE), 'straße');
    assert.equal(map('straße', LCMAP_UPPERCASE), 'STRAßE', 'the sharp s has no capital');
    assert.equal(mapText('i', LCMAP_UPPERCASE | 0x01000000, isSymbol, true), 'İ');
});

test('the simple case mapping: a titlecase capital, and the dotted and dotless i kept', ()=>{
    // Wine's locale.c test_LCMapStringEx.
    assert.equal(map('ᾀᾳ', LCMAP_UPPERCASE), 'ᾈᾼ');
    assert.equal(map('ᾲ', LCMAP_UPPERCASE), 'ᾲ', 'no simple capital: kept');
    assert.equal(map('ᾈ', LCMAP_LOWERCASE), 'ᾀ');
    assert.equal(map('İ', LCMAP_LOWERCASE), 'İ');
    assert.equal(map('ı', LCMAP_UPPERCASE), 'ı');
    assert.equal(map('İ', LCMAP_LOWERCASE | 0x01000000), 'i', 'linguistic casing');
    assert.equal(map('ı', LCMAP_UPPERCASE | 0x01000000), 'I');
    assert.equal(map('i', LCMAP_UPPERCASE | 0x01000000), 'I', 'not Turkish');
});

test('kana and widths, the sound marks with their letters', ()=>{
    // Wine's locale.c test_lcmapstring_unicode.
    assert.equal(map('イハヴヵ', LCMAP_HIRAGANA), 'いはゔゕ');
    assert.equal(map('いゝの', LCMAP_KATAKANA), 'イヽノ');
    assert.equal(map('ガ、', LCMAP_HALFWIDTH), 'ｶﾞ､');
    assert.equal(map('ｳﾞ､', LCMAP_FULLWIDTH), 'ヴ、');
    assert.equal(map('𝐀𝕒', LCMAP_FULLWIDTH), 'Aa', 'mathematical letters');
    assert.equal(map('←○', LCMAP_HALFWIDTH), '←○');
    assert.equal(map('￩', LCMAP_FULLWIDTH), '￩');
    assert.equal(map('い', LCMAP_HALFWIDTH), 'い', 'hiragana has no halfwidth form');
});

test('NORM_IGNORESYMBOLS and NORM_IGNORENONSPACE as mappings', ()=>{
    assert.equal(map('\tjust! a, test; 1/*+-.\r\n', NORM_IGNORESYMBOLS), 'justatest1');
    assert.equal(map('àç é,î', NORM_IGNORENONSPACE), 'ac e,i');
});

test('flags taken alone or together as Windows takes them', ()=>{
    for (const flags of [0, LCMAP_HIRAGANA | LCMAP_KATAKANA, LCMAP_HALFWIDTH | LCMAP_FULLWIDTH,
        LCMAP_UPPERCASE | NORM_IGNORESYMBOLS, LCMAP_HIRAGANA | NORM_IGNORENONSPACE,
        LCMAP_SORTKEY | LCMAP_UPPERCASE, LCMAP_LOWERCASE | 0x1000])
    {
        assert.equal(validMapFlags(flags), false, flags.toString(16));
    }
    for (const flags of [LCMAP_LOWERCASE, LCMAP_FULLWIDTH | LCMAP_HIRAGANA, LCMAP_SORTKEY | 0x1000,
        NORM_IGNORESYMBOLS | NORM_IGNORENONSPACE])
    {
        assert.equal(validMapFlags(flags), true, flags.toString(16));
    }
});

test('title case keeps the word open across either apostrophe', ()=>{
    assert.equal(map("DON'T DON\u2019T RE-DO", LCMAP_TITLECASE), "Don't Don\u2019t Re-Do");
});

test('the titlecase letters are looked for once a letter needs one, and where they are',
    async()=>{
        const { fromCharCode } = String;
        let looked = 0;
        String.fromCharCode = (...codes)=>{
            looked += codes.length;
            return fromCharCode(...codes);
        };
        try
        {
            const fresh = await import(new URL('./lcmap.js?fresh', import.meta.url).href);
            const upper = (/** @type {string} */ text)=>
                fresh.mapText(text, LCMAP_UPPERCASE, isSymbol, false);
            assert.ok(looked < 200, `${looked} characters made as the module loads`);
            assert.equal(upper('abc'), 'ABC');
            assert.ok(looked < 200, `${looked} once plain letters are mapped`);
            assert.equal(upper('ᾳ'), 'ᾼ');
            assert.ok(looked < 400, `${looked} once a titlecase letter is asked for`);
        }
        finally
        {
            String.fromCharCode = fromCharCode;
        }
    });

test('every small letter whose capital is a titlecase letter has it, of all there are', ()=>{
    let found = 0;
    for (let code = 0; code < 0x10000; code++)
    {
        const title = String.fromCharCode(code);
        const small = title.toLowerCase();
        if (/\p{Lt}/u.test(title) && small.length === 1 && small.toUpperCase().length > 1)
        {
            found++;
            assert.equal(map(small, LCMAP_UPPERCASE), title, code.toString(16));
        }
    }
    assert.equal(found, 27);
});

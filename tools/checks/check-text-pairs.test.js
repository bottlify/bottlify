/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, countsOf, placesIn } from './check-text-pairs.mjs';

/** @param {string[]} texts */
const counted = (...texts)=>countsOf(placesIn(texts));

test('a pair is counted by both its keys, over a library\'s files, and one alone is not', ()=>{
    const ansi = 'const a = { LoadIconA: { handler: ()=>load(false) }, GetACP: {}, ToolA: {} };';
    const wide = 'const b = { LoadIconW: signed("x", load(true)), \'OnlyW\': {} };';
    assert.deepEqual(counted(ansi, wide), { pairs: 1, bodies: 0, flags: 0, factories: 0 });
    assert.equal(counted(ansi).pairs, 0);
    assert.equal(counted('// LoadIconA: {}, LoadIconW: {}').pairs, 0);
    assert.equal(counted('({ CreateDCA: {}, CreateDCW: {}, GETITEMA: 0x1005, GETITEMW: 7 })').pairs,
        1, 'a base may end in a capital; two message numbers are two messages');
});

test('two bodies are a pair whose handlers both hold logic', ()=>{
    const body = '{ handler: ([at])=>{ const text = read(at); return text.length; } }';
    const call = '{ handler: ([at])=>shared(at) }';
    assert.equal(counted(`({ NameA: ${body}, NameW: ${body} })`).bodies, 1);
    assert.equal(counted(`({ NameA: ${body}, NameW: ${call} })`).bodies, 0);
});

test('a width given as a flag and an export named from its base are counted', ()=>{
    const named = ['A', 'W'].map(letter=>`[\`\${name}${letter}\`]: 1`).join();
    const found = placesIn(['const load = (id, wide)=>id; function f(isWide){} const g = widen=>1;'
        + `const both = name=>({ ${named}, [\`x\${name}\`]: 3 });`]);
    assert.deepEqual(found.map(({ kind, name })=>`${kind} ${name}`),
        ['flags load', 'flags f', `factories [\`\${name}A\`]`]);
});

test('a count past the baseline grew, one under it fell', ()=>{
    const known = { gdi32: { pairs: 2, bodies: 1, flags: 0, factories: 0 } };
    assert.deepEqual(compare(known, known), { grew: [], fell: [] });
    const now = compare({ gdi32: { pairs: 3, bodies: 0, flags: 0, factories: 0 } }, known);
    assert.deepEqual(now, { grew: ['gdi32: 3 pairs, 2 known'],
        fell: ['gdi32: 0 bodies, 1 known'] });
    assert.equal(compare({}, known).fell.length, 2);
});

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * check-method-signatures.mjs's reading of a file, which methods it finds declared by a count
 * alone, and how the counts are held to the baseline. The sweep over the layers is the check
 * itself (`npm run check:boundaries`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, unsigned } from './check-method-signatures.mjs';

test('a slot of a name and a count, and an object with its bytes counted, say nothing', ()=>{
    const code = [
        "const SLOTS = [['GetDesc', 1], ['Lock', 3],",
        "    ['Unlock', 0]];",
        'const methods = [{',
        "    name: 'Load', argBytes: 12, invoke: (self, [at])=>{ return at ? 0 : 1; },",
        '}, { argBytes: 4 + words * 4, invoke: implemented[name] }];',
    ].join('\n');
    assert.deepEqual(unsigned(code), ['GetDesc', 'Lock', 'Unlock', 'Load', '(built)']);
});

test('a signature, a comment, a constant and a function\'s spec are no such method', ()=>{
    const code = [
        "const SLOTS = slotsOf(['HRESULT GetDesc(DESC *desc)']);",
        "const one = { sig: 'HRESULT Load(IStream *stream)', argBytes: 12, invoke: load };",
        "// ['GetCaps', 1]",
        "const ERRORS = [['E_FAIL', 5], ['S_OK', 0]];",
        'const spec = { argBytes: 8, handler: ([a, b])=>a + b };',
        'const outer = { argBytes: 8, methods: { invoke: ()=>0 } };',
    ].join('\n');
    assert.deepEqual(unsigned(code), []);
});

test('the counts only shrink, and a smaller one is asked for', ()=>{
    assert.deepEqual(compare({ 'a.js': 2 }, { 'a.js': 2 }), []);
    assert.match(compare({ 'a.js': 3 }, { 'a.js': 2 })[0], /3 methods without a signature, 2/);
    assert.match(compare({ 'b.js': 1 }, {})[0], /1 methods without a signature, 0/);
    assert.match(compare({}, { 'a.js': 2 })[0], /0, the baseline says 2 - lower it/);
});

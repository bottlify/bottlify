/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The bytes counted by the commas against those of the whole declaration, for every signature
 * the sources write: the count places an export's stub, the declaration reads its call.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { declarationOf, stackBytesOf } from './signature.js';

/** Each `RET Name(params)` written as a string, or as strings joined over lines. */
function written(){
    const layers = new URL('../layers/', import.meta.url);
    /** @type {Set<string>} */
    const found = new Set();
    for (const file of readdirSync(layers, { recursive: true }).map(String))
    {
        if (!file.endsWith('.js') || /\.(?:test|itest)\.js$/.test(file))
        {
            continue;
        }
        const text = readFileSync(new URL(file.replaceAll('\\', '/'), layers), 'utf8')
            .replace(/'\s*\n\s*\+ '/g, '');
        for (const [, one] of text.matchAll(/'([\w ]+[ *]+\w+\((?:[^'\n]|\\')*\))'/g))
        {
            found.add(one);
        }
    }
    return found;
}

test('the bytes of every signature written are its declaration\'s', ()=>{
    const all = written();
    assert.ok(all.size > 5000, `${all.size} signatures found`);
    const wrong = [...all].filter(sig=>stackBytesOf(sig) !== declarationOf(sig).argBytes);
    assert.deepEqual(wrong, []);
});

test('a list the commas do not count is read whole', ()=>{
    for (const [sig, bytes] of /** @type {[string, number][]} */ ([
        ['int F(void)', 0], ['int F()', 0], ['int F( VOID )', 0], ['int F(void *p)', 4],
        ['int F(const char *format, ...)', 4], ['int F(...)', 0],
        ['int F(int (*compare)(const void *, const void *), void)', 8],
        ['void F(GLdouble *x, y)', 12], ['void F(GLdouble x, *y)', 12],
        ['void F(LONGLONG)', 8], ['void F(const LONGLONG *at)', 4], ['void F(RECT r, RECT *p)', 20],
        ['BOOL F(LPCSTR/LPCWSTR name,\n * DWORD flags)', 8]]))
    {
        assert.equal(declarationOf(sig).argBytes, bytes, `${sig}, declared`);
        assert.equal(stackBytesOf(sig), bytes, sig);
    }
    assert.throws(()=>stackBytesOf('int F(int a'), SyntaxError);
});

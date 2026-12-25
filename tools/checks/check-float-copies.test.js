/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * check-float-copies.mjs's reading of one source: which stores move a float with nothing
 * computed on it, and which it leaves; and how a scan is held to the baseline.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { FLOOR, counted, floatCopies, problems } from './check-float-copies.mjs';

/** The kinds found in a source, in its order. @param {string} body */
function kinds(body){
    const file = '/one.js';
    const text = `/** @param {Float32Array} a @param {Float32Array} b @param {DataView} v
 * @param {ArrayLike<number>} list @param {Float64Array} d @param {any} guest */
export function f(a, b, v, list, d, guest){\n${body}\n}`;
    const options = { allowJs: true, checkJs: true, noEmit: true, target: ts.ScriptTarget.ES2022,
        lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'] };
    const host = ts.createCompilerHost(options);
    const own = host.getSourceFile;
    host.getSourceFile = (name, ...rest)=>(name === file
        ? ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS)
        : own.call(host, name, ...rest));
    host.fileExists = name=>name === file || ts.sys.fileExists(name);
    return floatCopies(ts.createProgram([file], options, host),
        name=>(name === file ? name : null)).places.map(({ kind })=>kind);
}

test('a float moved and not computed with is found however it is read', ()=>{
    assert.deepEqual(kinds('a[0] = b[1];'), ['element']);
    assert.deepEqual(kinds('a[0] = list[1] ?? 0;'), ['element']);
    assert.deepEqual(kinds('a[0] = d ? 1 : (b[1]);'), ['element']);
    assert.deepEqual(kinds('const x = b[1]; a[0] = x;'), ['element']);
    assert.deepEqual(kinds('v.setFloat32(0, v.getFloat32(4, true), true);'), ['write']);
    assert.deepEqual(kinds('guest.setF32(0, guest.f32(4));'), ['write']);
    assert.deepEqual(kinds('return Float32Array.from({ length: 4 }, (_, i)=>list[i]);'),
        ['from']);
});

test('a float computed with, a double, a copy by bits and guest code are left', ()=>{
    for (const body of ['a[0] = b[1] * 2;', 'a[0] = Math.max(b[0], b[1]);', 'd[0] = b[1];',
        'd[0] = d[1];', 'a.set(b);', 'return b.slice(0, 4);', 'a[0] = 1;',
        'v.setFloat32(0, b[0] + 1, true);', 'v.setUint32(0, v.getUint32(4, true), true);',
        '/** @guestCode */ function g(){ guest.setF32(0, guest.f32(4)); }'])
    {
        assert.deepEqual(kinds(body), [], body);
    }
});

test('a new place, one gone and a tree not seen each fail', ()=>{
    const place = { file: 'a.js', line: 3, kind: 'element', text: 'a[0] = b[1]' };
    const found = { places: [place], reads: FLOOR };
    assert.deepEqual(problems(found, counted([place])), []);
    assert.match(problems(found, {})[0], /a\.js:3: a\[0\] = b\[1\]/);
    assert.match(problems({ places: [], reads: FLOOR }, counted([place]))[0], /--write/);
    assert.match(problems({ places: [], reads: 0 }, {})[0], /not where the check looks/);
});

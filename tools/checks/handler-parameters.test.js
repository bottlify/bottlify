/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What handler-parameters.mjs reads of a source: each handler, and the patches on its parameters. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { declaredOf, handlersOf, settled, sourceOf } from './handler-parameters.mjs';

/** @param {string} code */
const read = code=>handlersOf(sourceOf('one.js', code)).map(({ key, sites })=>
    [key, sites.map(site=>[site.patch, site.place])]);

test('each patch on a parameter is found by its dword, whichever way the list is taken', ()=>{
    assert.deepEqual(read(`const specs = {
        One: { handler: ([hwnd, at, flags])=>use(wholeAddress(at), flags >>> 0, hwnd | 0) },
        Two: { handler: args=>(args[1] === -1 ? pointerArg(args, 2) : lowDword(args[0])) },
        Three: { long(args){ return forwarded(args, 3, true); } },
    }; const method = { invoke: (self, [riid, out])=>{ return ()=>wholeAddress((out)); } };`), [
        ['handler', [['wholeAddress', 1], ['>>> 0', 2], ['| 0', 0]]],
        ['handler', [['=== -1', 1], ['pointerArg', 2], ['lowDword', 0]]],
        ['long', [['forwarded', 3]]],
        ['invoke', [['wholeAddress', 1]]],
    ]);
});

test('a handler handed to a call after its signature is one, whatever the call adds to it', ()=>{
    const code = `table.f = { ...cdecl('void *f(void *out)', ([out])=>wholeAddress(out)),
            noRoom: 0 };
        table.g = nothing('g(int code, ' + 'void *at)', args=>use(args[0] | 0, args[1] >>> 0));
        table.h = made(\`int h(\${text}name, int *error)\`, async([name, error])=>error >>> 0);
        told('an address: whole (or none)', ([at])=>wholeAddress(at));
        list.map(([at])=>wholeAddress(at));`;
    assert.deepEqual(read(code), [['handler', [['wholeAddress', 0]]],
        ['handler', [['| 0', 0], ['>>> 0', 1]]], ['handler', [['>>> 0', 1]]]]);
    assert.deepEqual(handlersOf(sourceOf('one.js', code)).map(({ spec, sites })=>
        sites.map(({ patch, place })=>settled(patch, declaredOf(spec)?.get(place)))),
    [[true], [true, true], [true]]);
});

test('a constant made of a parameter is it under another name', ()=>{
    assert.deepEqual(read(`const One = { handler: args=>{
        const [out, , flags] = args;
        const at = out;
        const last = args[3];
        if (flags) { const again = at; use(again >>> 0); }
        return use(flags | 0, wholeAddress(last));
    } }; const Two = { handler: ([callback])=>{
        const at = callback;
        let moved = callback;
        const sum = callback + 1;
        return use(at >>> 0, moved >>> 0, sum >>> 0);
    } };`), [['handler', [['>>> 0', 0], ['| 0', 2], ['wholeAddress', 3]]],
        ['handler', [['>>> 0', 0]]]]);
});

test('another value is no parameter: one computed, one declared again, an object\'s own', ()=>{
    assert.deepEqual(read(`const spec = { handler: ([at, size])=>{
        const next = (at + size) >>> 0;
        list.map(at=>wholeAddress(at));
        { const size = 4; use(size >>> 0); }
        return next === -1 ? self.at >>> 0 : size >>> 2;
    } }; const other = { method: ([at])=>wholeAddress(at) };`), [['handler', []]]);
});

test('a patch is needless by the type the signature states; one that changes a sign is not', ()=>{
    const [{ spec, sites }] = handlersOf(sourceOf('one.js', `const One = {
        sig: 'BOOL One(HWND hwnd, LONGLONG far, '
            + 'const void *at, int index, SIZE_T size, LPARAM param)',
        handler: ([hwnd, low, high, at, index, size, param])=>[wholeAddress(at), hwnd >>> 0,
            hwnd === -1, index | 0, index >>> 0, index === -1, size >>> 0, low >>> 0,
            param | 0] };`));
    const declared = declaredOf(spec);
    assert.deepEqual(sites.map(({ patch, place })=>settled(patch, declared?.get(place))),
        [true, true, true, true, false, false, true, false, false]);
    const [helped] = handlersOf(sourceOf('two.js',
        'const made = sig=>({ sig, handler: ([at])=>wholeAddress(at) });'));
    assert.equal(declaredOf(helped.spec), undefined, 'its signature is not written there');
});

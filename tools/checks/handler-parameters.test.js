/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What handler-parameters.mjs reads of a source: each handler, and the patches on its parameters. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handlersOf, sourceOf } from './handler-parameters.mjs';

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

test('another value is no parameter: one computed, one declared again, an object\'s own', ()=>{
    assert.deepEqual(read(`const spec = { handler: ([at, size])=>{
        const next = (at + size) >>> 0;
        list.map(at=>wholeAddress(at));
        { const size = 4; use(size >>> 0); }
        return next === -1 ? self.at >>> 0 : size >>> 2;
    } }; const other = { method: ([at])=>wholeAddress(at) };`), [['handler', []]]);
});

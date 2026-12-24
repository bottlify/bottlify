/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What prototype.mjs takes of a `@guestCode` function's comment, and what it refuses. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prototypeOf } from './prototype.mjs';

const SCALING = `*
 * D3DXMATRIX *Scaling(D3DXMATRIX *out, FLOAT x,
 *     FLOAT y) -- the two on the diagonal.
 *
 * @guestCode stdcall
 `;

test('the prototype a comment opens with is the function\'s, on one line', ()=>{
    assert.equal(prototypeOf(SCALING, { name: 'Scaling', params: ['ptr', 'f32bits', 'f32'],
        returns: 'ptr' }), 'D3DXMATRIX *Scaling(D3DXMATRIX *out, FLOAT x, FLOAT y)');
    assert.equal(prototypeOf('* int isalpha(int c), by the table.', { name: 'isalpha',
        params: ['i32'], returns: 'i32' }), 'int isalpha(int c)');
});

test('a type the code was not compiled for is refused: a FLOAT is in an XMM register', ()=>{
    assert.throws(()=>prototypeOf(SCALING, { name: 'Scaling', params: ['ptr', 'u32', 'f32'],
        returns: 'ptr' }), /FLOAT x is a float in its prototype and an integer in its code/);
    assert.throws(()=>prototypeOf(SCALING, { name: 'Scaling', params: ['ptr', 'f32', 'f32'],
        returns: 'i32' }), /the result is an address/);
});

test('a method without its object, an x87 argument and prose have no prototype', ()=>{
    assert.equal(prototypeOf('* HRESULT End()', { name: 'End', params: ['ptr'],
        returns: 'u32' }), undefined);
    assert.equal(prototypeOf('* void Draw(this, UINT count)', { name: 'Draw',
        params: ['ptr', 'u32'], returns: 'u32' }), undefined);
    assert.equal(prototypeOf('* int _ftol(double x)', { name: '_ftol', params: ['x87'],
        returns: 'i64' }), undefined);
    assert.equal(prototypeOf('* Renders what `text(at)` gives.', { name: 'text',
        params: ['ptr'], returns: 'i32' }), undefined);
});

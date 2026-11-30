/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kindOf, parametersOf, pointersOf, resultKindOf } from './signature.js';

test('each parameter has the kind its typedef names, and its dwords of the 32-bit stack', ()=>{
    const params = parametersOf('HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam,'
        + ' REFERENCE_TIME t, double d, float f, GUID g, POINT pt, const RECT *rc,'
        + ' unsigned short n, WORD w, char c, BOOL b, HMODULE m, WNDPROC proc, MYSTERY x');
    assert.deepEqual(params.map(p=>p.kind), ['handle', 'u32', 'size', 'iptr', 'i64', 'f64',
        'f32', 'struct', 'struct', 'ptr', 'u16', 'u16', 'i8', 'i32', 'ptr', 'ptr', null]);
    assert.deepEqual(params.map(p=>p.words), [1, 1, 1, 1, 2, 2, 1, 4, 2, 1, 1, 1, 1, 1, 1, 1, 1]);
    assert.deepEqual(parametersOf('void'), []);
    assert.deepEqual(parametersOf('LPCSTR fmt, ...').map(p=>p.kind), ['ptr']);
});

test('a result has a kind too, void its own', ()=>{
    assert.equal(resultKindOf('void'), 'void');
    assert.equal(resultKindOf('LPVOID WINAPI'), 'ptr');
    assert.equal(resultKindOf('size_t'), 'size');
    assert.equal(resultKindOf('LRESULT CALLBACK'), 'iptr');
    assert.equal(resultKindOf('HANDLE'), 'handle');
    assert.equal(kindOf('enum D3DFORMAT fmt'), 'i32');
});

test('the address places count each wide parameter before them as the stack has it', ()=>{
    assert.deepEqual(pointersOf('REFERENCE_TIME a, LPVOID p, GUID g, void *q'), [2, 7]);
});

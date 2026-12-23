/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { asDeclared } from './com-declared.fixture.js';

const IID_ICLASS_FACTORY = '{00000001-0000-0000-C000-000000000046}';
const CREATE = 'HRESULT CreateInstance(IUnknown *outer, REFIID riid, void **out)';
const LOCK = 'HRESULT LockServer(BOOL lock)';
/** IUnknown's three, then methods by their signatures. @param {(string | undefined)[]} sigs */
const table = (...sigs)=>[...['QueryInterface', 'AddRef', 'Release'].map(name=>({ name })),
    ...sigs.map(sig=>({ sig, name: /(\w+)\(/.exec(sig ?? 'Bare(')?.[1] ?? '', invoke: ()=>0 }))];

test('a table is held to its header: the order, the arguments, a signature, something behind', ()=>{
    const wrong = (/** @type {any[]} */ methods)=>asDeclared(IID_ICLASS_FACTORY, methods);
    assert.equal(wrong(table(CREATE, LOCK)), null);
    assert.equal(wrong(table(CREATE, LOCK, LOCK)), null, 'a derived interface shares the pointer');
    for (const methods of [table(LOCK, CREATE), table(CREATE), table(CREATE, undefined),
        table(CREATE, 'HRESULT LockServer(BOOL lock, DWORD more)'),
        table(CREATE, 'HRESULT LockServer(LONGLONG lock)')])
    {
        assert.match(String(wrong(methods)), /not as its header/);
    }
    const [silent] = table(CREATE, LOCK).slice(-1);
    assert.match(String(wrong([...table(CREATE), { ...silent, invoke: undefined }])),
        /answers nothing at LockServer/);
    assert.match(String(asDeclared('{00000001-1111-0000-C000-000000000046}', table(LOCK))),
        /no header declares/);
});

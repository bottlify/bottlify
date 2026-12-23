/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fromHeader, fromIdl } from './com-interfaces.mjs';

test('an .idl\'s interface is its methods in order, attributes, types and call_as aside', ()=>{
    const [one, two] = fromIdl(`
        /* IFirst */
        [ object, uuid("00000001-0002-0003-0004-000000000005"), pointer_default(unique) ]
        interface IFirst : IUnknown
        {
            typedef struct tagX { DWORD a; } X;
            const long LIMIT = 5;
            [local] HRESULT Next([in] ULONG n, [out, size_is(n), length_is(*got)] X items[],
                [out] ULONG *got);
            [call_as(Next)] HRESULT RemoteNext([in] ULONG n);
            [propget, id(3)] HRESULT Volume([out, retval] long *out);
            [propput, id(3)] HRESULT Volume([in] VARIANT value);
        }
        [ object, uuid(00000001-0002-0003-0004-000000000006) ]
        interface ISecond : IFirst
        { HRESULT Seek([in] LONGLONG at, [in] double rate, LPARAM l); }`);
    assert.deepEqual(one, { name: 'IFirst', base: 'IUnknown',
        iid: '00000001-0002-0003-0004-000000000005',
        methods: ['Next:wpp', 'get_Volume:p', 'put_Volume:s4'] });
    assert.deepEqual([two.name, two.base, two.methods], ['ISecond', 'IFirst', ['Seek:qdn']]);
});

test('a .h\'s interface is its STDMETHODs, by the GUID the header defines', ()=>{
    const { found, guids } = fromHeader(`
DEFINE_GUID(IID_IThing, 0x1, 0x2, 0x3, 0x04,0x05,0x06,0x07,0x08,0x09,0x0a,0x0b);
DECLARE_INTERFACE_(IThing,IUnknown)
{
    STDMETHOD_(HRESULT,QueryInterface)(THIS_ REFIID riid, void** ppv) PURE;
    STDMETHOD(Tell)(THIS_ LONG volume, DWORD duration) PURE;
    STDMETHOD_(ULONG,Count)(THIS) PURE;
};`);
    assert.equal(guids.get('IThing'), '00000001-0002-0003-0405-060708090A0B');
    assert.deepEqual(found, [{ name: 'IThing', base: 'IUnknown', iid: null,
        methods: ['QueryInterface:pp', 'Tell:ww', 'Count:'] }]);
});

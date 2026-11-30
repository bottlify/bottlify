/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// The advise holders as MSDN documents IDataAdviseHolder and
// IOleAdviseHolder: connections numbered from one, a reference on each
// sink, and the ADVF_* flags of each connection honoured.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAdviseFunctions } from './advise.js';
import { E_INVALIDARG, S_FALSE, S_OK, oleProcess } from './ole2.fixture.js';
import { argBytesOf } from '../../../system/signature.js';

const OLE_E_NOCONNECTION = 0x80040004 | 0;
const ADVF_NODATA = 1;
const ADVF_PRIMEFIRST = 2;
const ADVF_ONLYONCE = 4;
const CF_TEXT = 1;

/** IDataAdviseHolder's and IOleAdviseHolder's slots. */
const DATA = Object.freeze({ ADVISE: 3, UNADVISE: 4, ENUM: 5, SEND: 6 });
const OLE = Object.freeze({ ADVISE: 3, UNADVISE: 4, ENUM: 5, RENAME: 6, SAVE: 7, CLOSE: 8 });

/** @param {4 | 8} [pointerSize] */
function setup(pointerSize = 4){
    const p = oleProcess({ pointerSize });
    const fns = createAdviseFunctions(p.env);
    /** @type {string[]} */
    const told = [];
    /** A sink of the program's that writes down what it is told. @param {string} name */
    const sink = name=>p.guestObject([], {
        3: ([format, medium])=>{
            told.push(`${name} data ${p.u32(format)} ${p.u32(medium)}`);
        },
        5: ([moniker])=>{
            told.push(`${name} rename ${moniker}`);
        },
        6: ()=>{
            told.push(`${name} save`);
        },
        7: ()=>{
            told.push(`${name} close`);
        },
    });
    /** A data object of the program's whose GetData hands out a block of text. */
    const data = p.guestObject([], {
        3: ([, medium])=>{
            const block = p.heap.allocate(4);
            p.put(medium, 1);
            p.put(medium + 4, block);
            p.put(medium + 8, 0);
            return S_OK;
        },
    });
    const format = p.out(0, 20);
    p.put(format, CF_TEXT);
    p.put(format + 8, 1);
    p.put(format + 12, -1);
    p.put(format + 16, 1);
    return { p, fns, told, sink, data, format };
}

test('a data advise holder tells each sink of a change, with the data it asked for', async()=>{
    const { p, fns, told, sink, data, format } = setup();
    assert.equal(argBytesOf(fns.CreateDataAdviseHolder), 4);
    assert.equal(fns.CreateDataAdviseHolder.handler([0]), E_INVALIDARG);
    const out = p.out();
    assert.equal(fns.CreateDataAdviseHolder.handler([out]), S_OK);
    const holder = p.u32(out);

    const first = sink('first');
    const second = sink('second');
    const connection = p.out();
    assert.equal(await p.callMethod(holder, DATA.ADVISE, [0, format, 0, first.pointer,
        connection]), S_OK);
    assert.equal(p.u32(connection), 1, 'numbered from one');
    assert.equal(await p.callMethod(holder, DATA.ADVISE, [0, format, ADVF_NODATA,
        second.pointer, connection]), S_OK);
    assert.equal(p.u32(connection), 2);
    assert.deepEqual([first.refs, second.refs], [2, 2], 'the holder holds each');

    assert.equal(await p.callMethod(holder, DATA.SEND, [data.pointer, 0, 0]), S_OK);
    assert.equal(told.length, 2);
    assert.match(told[0], /^first data 1 1$/, 'the format, and an HGLOBAL medium');
    assert.equal(told[1], 'second data 1 0', 'ADVF_NODATA: an empty medium');
    assert.equal(p.releasedMedia.length, 1, 'the data released after the notice');

    assert.equal(await p.callMethod(holder, DATA.UNADVISE, [1]), S_OK);
    assert.equal(first.refs, 1);
    assert.equal(await p.callMethod(holder, DATA.UNADVISE, [1]), OLE_E_NOCONNECTION);
    assert.equal(await p.callMethod(holder, DATA.ADVISE, [0, 0, 0, first.pointer, connection]),
        E_INVALIDARG, 'no format');
    assert.equal(p.u32(connection), 0);

    // Counted before anything else runs: the sinks go inside the Release.
    const left = p.callMethod(holder, 2, []).then(answer=>[answer, second.refs]);
    assert.deepEqual(await left, [0, 1], 'the last release lets every sink go');
});

test('ADVF_PRIMEFIRST tells a sink at once, ADVF_ONLYONCE only once', async()=>{
    const { p, fns, told, sink, data, format } = setup();
    const out = p.out();
    fns.CreateDataAdviseHolder.handler([out]);
    const holder = p.u32(out);
    const once = sink('once');
    const connection = p.out();
    assert.equal(await p.callMethod(holder, DATA.ADVISE, [data.pointer, format,
        ADVF_PRIMEFIRST, once.pointer, connection]), S_OK);
    assert.equal(told.length, 1, 'told on advising');
    assert.equal(await p.callMethod(holder, DATA.ADVISE, [data.pointer, format, ADVF_ONLYONCE,
        once.pointer, connection]), S_OK);
    await p.callMethod(holder, DATA.SEND, [data.pointer, 0, 0]);
    await p.callMethod(holder, DATA.SEND, [data.pointer, 0, 0]);
    assert.equal(told.length, 1 + 2 + 1, 'the once-only sink told one time');
    assert.equal(once.refs, 2, 'and let go of');
    await p.callMethod(holder, 2, []);
    assert.equal(once.refs, 1);
});

test('EnumAdvise lists the connections, each sink handed out with a reference', async()=>{
    const { p, fns, sink, format } = setup();
    const out = p.out();
    fns.CreateDataAdviseHolder.handler([out]);
    const holder = p.u32(out);
    const one = sink('one');
    await p.callMethod(holder, DATA.ADVISE, [0, format, ADVF_NODATA, one.pointer, 0]);
    const enumOut = p.out();
    assert.equal(await p.callMethod(holder, DATA.ENUM, [enumOut]), S_OK);
    const enumerator = p.u32(enumOut);
    const statdata = p.out(0, 64);
    const fetched = p.out();
    assert.equal(await p.callMethod(enumerator, 3, [2, statdata, fetched]), S_FALSE);
    assert.equal(p.u32(fetched), 1);
    assert.deepEqual([p.u32(statdata), p.u32(statdata + 20), p.u32(statdata + 24),
        p.u32(statdata + 28)], [CF_TEXT, ADVF_NODATA, one.pointer, 1]);
    assert.equal(one.refs, 4, 'the holder, the snapshot and the caller');
    await p.callMethod(one.pointer, 2, []);
    assert.deepEqual(await p.callMethod(enumerator, 2, []).then(()=>one.refs), 2,
        'the snapshot lets go inside the enumerator\'s last Release');
});

test('an OLE advise holder sends renames, saves and closes to every sink', async()=>{
    const { p, fns, told, sink } = setup();
    assert.equal(argBytesOf(fns.CreateOleAdviseHolder), 4);
    const out = p.out();
    assert.equal(fns.CreateOleAdviseHolder.handler([out]), S_OK);
    const holder = p.u32(out);
    const a = sink('a');
    const b = sink('b');
    const connection = p.out();
    assert.equal(await p.callMethod(holder, OLE.ADVISE, [a.pointer, connection]), S_OK);
    assert.equal(p.u32(connection), 1);
    assert.equal(await p.callMethod(holder, OLE.ADVISE, [b.pointer, connection]), S_OK);
    assert.equal(await p.callMethod(holder, OLE.ADVISE, [b.pointer, 0]), E_INVALIDARG);
    assert.equal(await p.callMethod(holder, OLE.RENAME, [0x1234]), S_OK);
    assert.equal(await p.callMethod(holder, OLE.SAVE, []), S_OK);
    assert.equal(await p.callMethod(holder, OLE.UNADVISE, [1]), S_OK);
    assert.equal(await p.callMethod(holder, OLE.CLOSE, []), S_OK);
    assert.deepEqual(told, [`a rename ${0x1234}`, `b rename ${0x1234}`, 'a save', 'b save',
        'b close']);
    assert.equal(await p.callMethod(holder, OLE.UNADVISE, [7]), OLE_E_NOCONNECTION);
    const enumOut = p.out();
    assert.equal(await p.callMethod(holder, OLE.ENUM, [enumOut]), S_OK);
    await p.callMethod(p.u32(enumOut), 2, []);
    await p.callMethod(holder, 2, []);
    assert.deepEqual([a.refs, b.refs], [1, 1]);
});

test('a 64-bit EnumAdvise lays STATDATA out with its FORMATETC and sink at eight-byte places',
    async()=>{
        const { p, fns, sink } = setup(8);
        const g = p.env.guest;
        // FORMATETC at 64 bits: cfFormat, ptd at 8, dwAspect at 16, lindex at 20, tymed at 24.
        const format = p.out(0, 32);
        g.set16(format, CF_TEXT);
        g.set32(format + 16, 1);
        g.set32(format + 20, -1);
        g.set32(format + 24, 1);
        const out = p.out();
        fns.CreateDataAdviseHolder.handler([out]);
        const holder = g.ptr(out);
        const one = sink('one');
        await p.callMethod(holder, DATA.ADVISE, [0, format, ADVF_NODATA, one.pointer, 0]);
        const enumOut = p.out();
        assert.equal(await p.callMethod(holder, DATA.ENUM, [enumOut]), S_OK);
        const statdata = p.out(0xffffffff, 128);
        g.fill(statdata, 0xff, 128);
        const fetched = p.out();
        assert.equal(await p.callMethod(g.ptr(enumOut), 3, [1, statdata, fetched]), S_OK);
        // STATDATA: the FORMATETC's 32 bytes, advf at 32, pAdvSink at 40, dwConnection at 48.
        assert.deepEqual([g.u16(statdata), g.u32(statdata + 16), g.i32(statdata + 20),
            g.u32(statdata + 24)], [CF_TEXT, 1, -1, 1]);
        assert.deepEqual([g.u32(statdata + 32), g.ptr(statdata + 40), g.u32(statdata + 48)],
            [ADVF_NODATA, one.pointer, 1]);
    });

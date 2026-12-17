/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { oleProcess } from './ole2.fixture.js';
import { createOleUtil } from './oleutil.js';
import { createOle2Functions } from './ole2.js';
import { createDataCaches, CLSID_PICTURE_DIB, IID_IOLECACHE2 } from './datacache.js';
import { createDefaultHandlers, IID_IOLEOBJECT } from './defhandler.js';

const S_OK = 0;
const S_FALSE = 1;
const GUID_NULL = '{00000000-0000-0000-0000-000000000000}';
const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';
const IID_IDATAOBJECT = '{0000010E-0000-0000-C000-000000000046}';
const IID_IVIEWOBJECT2 = '{00000127-0000-0000-C000-000000000046}';
const IID_IPERSISTSTORAGE = '{0000010A-0000-0000-C000-000000000046}';
const IID_IRUNNABLEOBJECT = '{00000126-0000-0000-C000-000000000046}';
const OLE_E_BLANK = 0x80040007 | 0;
const OLE_E_NOTRUNNING = 0x80040005 | 0;
const DV_E_FORMATETC = 0x80040064 | 0;
const DV_E_TYMED = 0x80040069 | 0;
const CACHE_S_FORMATETC_NOTSUPPORTED = 0x00040170;
const CACHE_S_SAMECACHE = 0x00040171;
const E_ABORT = 0x80004004 | 0;
const CF_BITMAP = 2;
const CF_METAFILEPICT = 3;
const CF_DIB = 8;
const CF_TEXT = 1;
const TYMED_HGLOBAL = 1;
const TYMED_GDI = 16;
const TYMED_MFPICT = 32;
const DVASPECT_CONTENT = 1;
const DVASPECT_ICON = 4;

/** IOleCache2's, IDataObject's, IViewObject2's and IPersistStorage's slots. */
const C = Object.freeze({ Cache: 3, Uncache: 4, EnumCache: 5, SetData: 7 });
const D = Object.freeze({ GetData: 3 });
const V = Object.freeze({ Draw: 3, GetExtent: 9 });
const P = Object.freeze({ IsDirty: 4, Save: 7, Load: 6, InitNew: 5 });

/** A 2x1 32-bit DIB at 200 by 400 pels per metre. */
const DIB = Uint8Array.from([
    0x28, 0, 0, 0, 2, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0x20, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0xc8, 0, 0, 0, 0x90, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff,
    0xff, 0xff, 0xff, 0xff,
]);

function setup(){
    const p = oleProcess();
    const util = createOleUtil(p.env);
    /** @type {number[][]} */
    const continued = [];
    let goOn = 1;
    const caches = createDataCaches({ ole: p.env, util,
        callFunction: async(_entry, args)=>{
            continued.push(args);
            return goOn;
        } });
    const ole2 = /** @type {Record<string, { handler: Function }>} */ (createOle2Functions(p.env));
    const handlers = createDefaultHandlers({ ole: p.env, util, caches,
        callExport: async(name, guids, args)=>(await ole2[name].handler(
            args(guids.map(guid=>p.guid(guid))))) | 0 });
    /** @param {string} clsid */
    const cache = clsid=>{
        const object = /** @type {any} */ (caches.create(0, clsid));
        return p.env.publish(object, caches.primary(object, IID_IOLECACHE2)) >>> 0;
    };
    /** @param {number} pointer @param {string} iid */
    const query = async(pointer, iid)=>{
        const found = await p.queryPointer(pointer, iid);
        assert.ok(found, `no ${iid}`);
        return found;
    };
    /** A FORMATETC. @param {number} format @param {number} aspect @param {number} tymed */
    const formatEtc = (format, aspect, tymed)=>{
        const at = p.out(0, 20);
        [format, 0, aspect, -1, tymed].forEach((word, index)=>p.put(at + index * 4, word));
        return at;
    };
    /** @param {number} pointer @param {number} slot @param {...number} args */
    const m = async(pointer, slot, ...args)=>(await p.callMethod(pointer, slot, args)) | 0;
    /** The cache's entries as EnumCache lists them: format, aspect, tymed, connection. */
    const listed = async(/** @type {number} */ pointer)=>{
        const out = p.out();
        assert.equal(await m(pointer, C.EnumCache, out), S_OK);
        const record = p.out(0, 32);
        /** @type {number[][]} */
        const items = [];
        while (await m(p.u32(out), 3, 1, record, 0) === S_OK)
        {
            items.push([p.u32(record), p.u32(record + 8), p.u32(record + 16), p.u32(record + 28)]);
        }
        await m(p.u32(out), 2);
        return items;
    };
    /** An HGLOBAL medium of these bytes. @param {Uint8Array} bytes */
    const hglobal = bytes=>{
        const block = p.heap.allocate(bytes.length);
        p.bytes.set(bytes, block);
        const medium = p.out(0, 12);
        p.put(medium, TYMED_HGLOBAL);
        p.put(medium + 4, block);
        return medium;
    };
    return { p, util, caches, handlers, cache, query, formatEtc, m, listed, hglobal, continued,
        /** @param {number} value */
        setContinue: value=>{
            goOn = value;
        } };
}

test('a multipart presentation makes one stream Write with the complete guest payload', async()=>{
    const p = oleProcess();
    const before = p.heap.live.size;
    const source = Uint8Array.of(9, 1, 2, 3, 4);
    let writes = 0;
    const util = createOleUtil({ ...p.env, callMethod: async(stream, slot, args)=>{
        assert.equal(slot, 4);
        writes++;
        source.fill(0);
        const [at, length] = args.map(Number);
        assert.equal(length, 6);
        assert.deepEqual([...p.env.guest.view(at, length)], [7, 8, 1, 2, 3, 4]);
        return S_OK;
    } });
    assert.equal(await util.writeStream(1, [Uint8Array.of(7, 8), source.subarray(1),
        new Uint8Array(0)], p.thread), S_OK);
    assert.equal(writes, 1);
    assert.equal(p.heap.live.size, before);
});

test('one temporary stream block is returned even on a rejected Open, Create or Write', async()=>{
    const p = oleProcess();
    const before = p.heap.live.size;
    const util = createOleUtil({ ...p.env, callMethod: async(stream, slot, args)=>{
        assert.equal(p.heap.live.size, before + 1);
        if (stream === 1)
        {
            assert.equal(p.env.guest.wstr(Number(args[0]), 8), '€a');
            assert.equal(p.env.guest.ptr(Number(args[4])), 0);
        }
        throw new Error('call failed');
    } });
    for (const create of [false, true])
    {
        await assert.rejects(util.openStream(1, '€a', 0, create, p.thread), /call failed/);
        assert.equal(p.heap.live.size, before);
    }
    await assert.rejects(util.writeStream(2, Uint8Array.of(1, 2), p.thread), /call failed/);
    assert.equal(p.heap.live.size, before);
    const formats = createOleUtil({ ...p.env, system: async()=>{ throw new Error('failed'); } });
    await assert.rejects(formats.registerFormat('a', p.thread), /failed/);
    await assert.rejects(formats.formatName(0xc000, p.thread), /failed/);
    assert.equal(p.heap.live.size, before);
});

test('a short presentation holds only its bytes and a failed Read releases scratch', async()=>{
    const p = oleProcess();
    const before = p.heap.live.size;
    const util = createOleUtil({ ...p.env, callMethod: async(stream, slot, args)=>{
        if (stream === 2)
        {
            throw new Error('read failed');
        }
        p.env.guest.setBytes(Number(args[0]), Uint8Array.of(7, 8, 9));
        p.env.guest.set32(Number(args[2]), 3);
        return S_FALSE;
    } });
    const read = await util.readStream(1, p.thread);
    const fields = read.file.fields();
    assert.ok(fields instanceof DataView);
    assert.equal(fields.buffer, p.bytes.buffer);
    assert.equal(fields.byteLength, 3);
    assert.deepEqual([fields.getUint8(0), fields.getUint8(1), fields.getUint8(2)], [7, 8, 9]);
    read.file.dispose();
    await assert.rejects(util.readStream(2, p.thread), /read failed/);
    assert.equal(p.heap.live.size, before);
});

test('the cache keeps the formats Windows keeps, numbered from 2, a DIB listed as a bitmap too',
    async()=>{
        // ole2.c test_data_cache and test_data_cache_cache.
        const t = setup();
        const cache = t.cache(GUID_NULL);
        const unknown = await t.query(cache, IID_IUNKNOWN);
        assert.equal(unknown, cache, 'one pointer for IUnknown and IOleCache2');
        await t.m(unknown, 2);
        const conn = t.p.out();
        assert.equal(await t.m(cache, C.Cache, t.formatEtc(CF_DIB, DVASPECT_CONTENT,
            TYMED_HGLOBAL), 0, conn), S_OK);
        assert.equal(t.p.u32(conn), 2);
        assert.deepEqual(await t.listed(cache), [[CF_DIB, 1, TYMED_HGLOBAL, 2],
            [CF_BITMAP, 1, TYMED_GDI, 2]]);
        assert.equal(await t.m(cache, C.Cache, t.formatEtc(CF_BITMAP, DVASPECT_CONTENT, TYMED_GDI),
            0, conn), CACHE_S_SAMECACHE);
        assert.equal(await t.m(cache, C.Cache, t.formatEtc(CF_TEXT, DVASPECT_CONTENT,
            TYMED_HGLOBAL), 0, conn), CACHE_S_FORMATETC_NOTSUPPORTED);
        assert.equal(await t.m(cache, C.Cache, t.formatEtc(CF_METAFILEPICT, DVASPECT_CONTENT,
            TYMED_HGLOBAL), 0, conn), CACHE_S_FORMATETC_NOTSUPPORTED);
        assert.equal(await t.m(cache, C.Cache, t.formatEtc(CF_METAFILEPICT, DVASPECT_CONTENT, 4),
            0, conn), DV_E_TYMED);
        assert.equal(await t.m(cache, C.Cache, t.formatEtc(CF_DIB, DVASPECT_ICON, TYMED_HGLOBAL),
            0, conn), DV_E_FORMATETC, 'the icon is a metafile picture or nothing');
        assert.equal(await t.m(cache, C.Cache, t.formatEtc(0, DVASPECT_ICON, TYMED_HGLOBAL), 0,
            conn), S_OK);
        assert.deepEqual((await t.listed(cache)).at(-1), [CF_METAFILEPICT, DVASPECT_ICON,
            TYMED_MFPICT, t.p.u32(conn)]);

        const picture = t.cache(CLSID_PICTURE_DIB);
        assert.deepEqual(await t.listed(picture), [[CF_DIB, 1, TYMED_HGLOBAL, 1],
            [CF_BITMAP, 1, TYMED_GDI, 1]], 'a static class has its own entry');
        assert.equal(await t.m(picture, C.Cache, t.formatEtc(CF_METAFILEPICT, DVASPECT_CONTENT,
            TYMED_MFPICT), 0, conn) < 0, true);
    });

test('metafile cache frees the guest block when reading either kind of bits fails', async()=>{
    for (const enhanced of [false, true])
    {
        const t = setup();
        const cache = t.cache(GUID_NULL);
        const kind = enhanced ? 64 : TYMED_MFPICT;
        const format = t.formatEtc(enhanced ? 14 : CF_METAFILEPICT, DVASPECT_CONTENT, kind);
        assert.equal(await t.m(cache, C.Cache, format, 0, t.p.out()), S_OK);
        const medium = t.p.out(0, 12);
        const picture = t.p.out(0, 16);
        t.p.put(picture + 12, 0x41);
        t.p.put(medium, kind);
        t.p.put(medium + 4, enhanced ? 0x41 : picture);
        const before = t.p.heap.live.size;
        const name = enhanced ? 'GetEnhMetaFileBits' : 'GetMetaFileBitsEx';
        t.p.exports[`GDI32.dll!${name}`] = ([handle, size])=>{
            assert.equal(handle, 0x41);
            if (!size)
            {
                return 48;
            }
            assert.equal(t.p.heap.live.size, before + 1);
            throw new Error('bits failed');
        };
        await assert.rejects(t.m(cache, C.SetData, format, medium, 0), /bits failed/);
        assert.equal(t.p.heap.live.size, before);
        for (const available of [0, 47])
        {
            t.p.exports[`GDI32.dll!${name}`] = ([, size])=>size ? available : available && 48;
            assert.equal(await t.m(cache, C.SetData, format, medium, 1), DV_E_TYMED);
            assert.equal(t.p.heap.live.size, before);
            assert.equal(t.p.releasedMedia.length, 0, 'a refusal leaves the medium with its owner');
        }
    }
});

test('a cached GDI bitmap uses one contiguous guest DIB and releases it on failure', async()=>{
    const t = setup();
    const cache = t.cache(GUID_NULL);
    const format = t.formatEtc(CF_DIB, DVASPECT_CONTENT, TYMED_HGLOBAL);
    await t.m(cache, C.Cache, format, 0, t.p.out());
    const medium = t.p.out(0, 12);
    t.p.put(medium, TYMED_GDI);
    t.p.put(medium + 4, 0x41);
    const before = t.p.heap.live.size;
    let released = 0;
    let dib = 0;
    t.p.exports['GDI32.dll!GetObjectW'] = ([, size, at])=>{
        t.p.put(at + 4, 2);
        t.p.put(at + 8, 1);
        return size;
    };
    t.p.exports['USER32.dll!GetDC'] = ()=>0x42;
    t.p.exports['USER32.dll!ReleaseDC'] = ()=>++released;
    t.p.exports['GDI32.dll!GetDIBits'] = ([, , , , pixels, info])=>{
        assert.equal(t.p.heap.live.size, before + 1);
        dib = Number(info);
        assert.equal(pixels, info + 40);
        assert.equal(t.p.u32(info + 20), 8);
        t.p.bytes.set(DIB.subarray(40), pixels);
        return 1;
    };
    assert.equal(await t.m(cache, C.SetData, format, medium, 0), S_OK);
    assert.equal(t.p.heap.live.size, before + 1);
    t.p.exports['GDI32.dll!GetDIBits'] = ()=>{ throw new Error('DIB failed'); };
    await assert.rejects(t.m(cache, C.SetData, format, medium, 0), /DIB failed/);
    assert.equal(t.p.heap.live.size, before + 1);
    assert.equal(released, 2);
    t.p.exports['GDI32.dll!GetObjectW'] = ([, size, at])=>{
        t.p.put(at + 4, 2);
        t.p.put(at + 8, 2);
        return size;
    };
    t.p.exports['GDI32.dll!GetDIBits'] = ()=>1;
    assert.equal(await t.m(cache, C.SetData, format, medium, 1), DV_E_TYMED);
    assert.equal(released, 3, 'short read still gives the DC back');
    t.p.exports['USER32.dll!GetDC'] = ()=>0;
    t.p.exports['GDI32.dll!GetDIBits'] = ()=>assert.fail('read without a DC');
    assert.equal(await t.m(cache, C.SetData, format, medium, 1), DV_E_TYMED);
    assert.equal(released, 3);
    assert.equal(t.p.releasedMedia.length, 0);
    assert.equal(t.p.heap.live.size, before + 1);
    const view = await t.query(cache, IID_IVIEWOBJECT2);
    t.p.exports['GDI32.dll!StretchDIBits'] = args=>{
        assert.equal(args[10], dib, 'Draw uses the exact block filled by GetDIBits');
        return 1;
    };
    assert.equal(await t.m(view, V.Draw, DVASPECT_CONTENT, -1, 0, 0, 0, 0x40,
        t.p.out(0, 16), 0, 0, 0), S_OK);
    const data = await t.query(cache, IID_IDATAOBJECT);
    assert.equal(await t.m(data, D.GetData, format, medium), S_OK);
    const at = t.p.u32(medium + 4);
    assert.deepEqual(t.p.bytes.slice(at + 40, at + 48), DIB.slice(40));
});

test('a nested GetData keeps the drawing call’s DIB live until StretchDIBits returns', async()=>{
    const t = setup();
    const cache = t.cache(GUID_NULL);
    const format = t.formatEtc(CF_DIB, DVASPECT_CONTENT, TYMED_HGLOBAL);
    await t.m(cache, C.Cache, format, 0, t.p.out());
    const source = t.hglobal(DIB);
    const at = t.p.u32(source + 4);
    const before = t.p.heap.live.size;
    assert.equal(await t.m(cache, C.SetData, format, source, 1), S_OK);
    assert.equal(t.p.heap.live.size, before);
    const medium = t.p.out(0, 12);
    const data = await t.query(cache, IID_IDATAOBJECT);
    const view = await t.query(cache, IID_IVIEWOBJECT2);
    const bounds = t.p.out(0, 16);
    let lent = 0;
    t.p.env.system = async(library, name, args)=>{
        assert.equal(name, 'StretchDIBits');
        lent = Number(args[10]);
        assert.equal(lent, at, 'SetData transferred its fixed HGLOBAL');
        assert.ok(t.p.heap.live.has(lent));
        assert.equal(await t.m(data, D.GetData, format, medium), S_OK);
        assert.equal(await t.m(cache, C.SetData, format, t.hglobal(DIB), 0), S_OK);
        assert.ok(t.p.heap.live.has(lent), 'still owned by the outer Draw');
        return 1;
    };
    assert.equal(await t.m(view, V.Draw, DVASPECT_CONTENT, -1, 0, 0, 0, 0x40, bounds, 0, 0, 0),
        S_OK);
    assert.ok(lent);
    assert.equal(t.p.heap.live.has(lent), false);
});

test('a DIB set in the cache is handed back with a resolution, sized and drawn', async()=>{
    const t = setup();
    const cache = t.cache(GUID_NULL);
    const format = t.formatEtc(CF_DIB, DVASPECT_CONTENT, TYMED_HGLOBAL);
    const conn = t.p.out();
    await t.m(cache, C.Cache, format, 0, conn);
    const data = await t.query(cache, IID_IDATAOBJECT);
    const medium = t.p.out(0, 12);
    assert.equal(await t.m(data, D.GetData, format, medium), OLE_E_BLANK);
    const zero = DIB.slice();
    zero.fill(0, 24, 32);
    assert.equal(await t.m(cache, C.SetData, format, t.hglobal(zero), 0), S_OK);
    assert.equal(await t.m(data, D.GetData, format, medium), S_OK);
    const block = t.p.u32(medium + 4);
    assert.deepEqual([t.p.u32(block + 24), t.p.u32(block + 28)], [3780, 3780],
        'the screen\'s 96 DPI where it names none');

    t.p.put(block + 24, 42);
    t.p.put(block + 40, 0x1234);
    assert.equal(await t.m(data, D.GetData, format, medium), S_OK);
    const again = t.p.u32(medium + 4);
    assert.notEqual(again, block);
    assert.equal(t.p.u32(again + 24), 3780);
    assert.deepEqual(t.p.bytes.slice(again + 40, again + DIB.length), zero.slice(40));
    const view = await t.query(cache, IID_IVIEWOBJECT2);
    const size = t.p.out(0, 8);
    assert.equal(await t.m(view, V.GetExtent, DVASPECT_CONTENT, -1, 0, size), S_OK);
    assert.deepEqual([t.p.u32(size), t.p.u32(size + 4)], [52, 26]);
    assert.equal(await t.m(cache, C.SetData, format, t.hglobal(DIB), 0), S_OK);
    assert.equal(await t.m(view, V.GetExtent, DVASPECT_CONTENT, -1, 0, size), S_OK);
    assert.deepEqual([t.p.u32(size), t.p.u32(size + 4)], [1000, 250]);

    const bounds = t.p.out(0, 16);
    t.p.put(bounds + 8, 100);
    t.p.put(bounds + 12, 100);
    assert.equal(await t.m(view, V.Draw, DVASPECT_ICON, -1, 0, 0, 0, 0x40, bounds, 0, 0x5000,
        7), OLE_E_BLANK);
    t.setContinue(0);
    assert.equal(await t.m(view, V.Draw, DVASPECT_CONTENT, -1, 0, 0, 0, 0x40, bounds, 0, 0x5000,
        7), E_ABORT, 'a continue callback that answers FALSE');
    assert.deepEqual(t.continued, [[7]]);
});

test('the name and data of a registered format survive a presentation round trip', async()=>{
    const t = setup();
    const storage = t.p.docfile();
    const cache = t.cache(GUID_NULL);
    t.p.user32.names.set(0xc000, 'Custom');
    const format = t.formatEtc(0xc000, DVASPECT_CONTENT, TYMED_HGLOBAL);
    const payload = new Uint8Array(4097).fill(0x82);
    payload[4096] = 0xfe;
    await t.m(cache, C.Cache, format, 0, t.p.out());
    assert.equal(await t.m(cache, C.SetData, format, t.hglobal(payload), 0), S_OK);
    const persist = await t.query(cache, IID_IPERSISTSTORAGE);
    assert.equal(await t.m(persist, P.InitNew, storage), S_OK);
    assert.equal(await t.m(persist, P.Save, storage, 1), S_OK);
    t.p.user32.names.clear();
    const loaded = t.cache(GUID_NULL);
    const loader = await t.query(loaded, IID_IPERSISTSTORAGE);
    const view = t.p.env.guest.view;
    t.p.env.guest.view = (address, length)=>{
        assert.ok(length < payload.length, 'cache only needs the guest header');
        return view(address, length);
    };
    try
    {
        assert.equal(await t.m(loader, P.Load, storage), S_OK);
    }
    finally
    {
        t.p.env.guest.view = view;
    }
    assert.equal(t.p.user32.names.get(0xc000), 'Custom');
    const data = await t.query(loaded, IID_IDATAOBJECT);
    const medium = t.p.out(0, 12);
    assert.equal(await t.m(data, D.GetData, format, medium), S_OK);
    const at = t.p.u32(medium + 4);
    assert.deepEqual(t.p.bytes.slice(at, at + payload.length), payload);
});

test('the cache saves to numbered presentation streams and loads them back', async()=>{
    const t = setup();
    const storage = t.p.docfile();
    const cache = t.cache(GUID_NULL);
    const format = t.formatEtc(CF_DIB, DVASPECT_CONTENT, TYMED_HGLOBAL);
    await t.m(cache, C.Cache, format, 0, t.p.out());
    await t.m(cache, C.SetData, format, t.hglobal(DIB), 0);
    const persist = await t.query(cache, IID_IPERSISTSTORAGE);
    assert.equal(await t.m(persist, P.InitNew, storage), S_OK);
    assert.equal(await t.m(persist, P.IsDirty), S_OK);
    assert.equal(await t.m(persist, P.Save, storage, 1), S_OK);

    const again = t.cache(GUID_NULL);
    const loader = await t.query(again, IID_IPERSISTSTORAGE);
    assert.equal(await t.m(loader, P.Load, storage), S_OK);
    assert.equal(await t.m(loader, P.IsDirty), S_FALSE);
    assert.deepEqual(await t.listed(again), [[CF_DIB, 1, TYMED_HGLOBAL, 2],
        [CF_BITMAP, 1, TYMED_GDI, 2]]);
    const data = await t.query(again, IID_IDATAOBJECT);
    const medium = t.p.out(0, 12);
    assert.equal(await t.m(data, D.GetData, format, medium), S_OK);
    assert.deepEqual([...t.p.bytes.slice(t.p.u32(medium + 4), t.p.u32(medium + 4) + DIB.length)],
        [...DIB]);
});

test('the default handler answers for a server that is not running, and writes \\1Ole', async()=>{
    // ole2.c test_default_handler, defaulthandler.c test_olestream.
    const t = setup();
    const out = t.p.out();
    const clsid = '{9474BA1A-258B-490B-BC13-516E9239ACE0}';
    assert.equal(await t.handlers.create(clsid, 0, 0, 0, IID_IOLEOBJECT, out, t.p.thread), S_OK);
    const object = t.p.u32(out);
    assert.equal(await t.m(object, 9, 0, 1, 0), OLE_E_NOTRUNNING, 'InitFromData');
    assert.equal(await t.m(object, 14), OLE_E_NOTRUNNING, 'IsUpToDate');
    assert.equal(await t.m(object, 17, 1, t.p.out(0, 8)), OLE_E_NOTRUNNING, 'SetExtent');
    assert.equal(await t.m(object, 18, 1, t.p.out(0, 8)), OLE_E_BLANK, 'GetExtent: nothing cached');
    const moniker = t.p.out();
    assert.equal(await t.m(object, 8, 1, 2, moniker), 0x80004005 | 0, 'no site, no moniker');
    const runnable = await t.query(object, IID_IRUNNABLEOBJECT);
    assert.equal(await t.m(runnable, 4), 0x80040154 | 0, 'Run: the class is not registered');
    assert.equal(await t.m(runnable, 5), 0, 'IsRunning');

    const storage = t.p.docfile();
    const persist = await t.query(object, IID_IPERSISTSTORAGE);
    assert.equal(await t.m(persist, P.InitNew, storage), S_OK);
    const name = t.p.wide('\x01Ole');
    const stream = t.p.out();
    assert.equal(await t.m(storage, 4, name, 0, 0x10, 0, stream), S_OK);
    const header = t.p.out(0, 20);
    await t.m(t.p.u32(stream), 3, header, 20, 0);
    assert.deepEqual([0, 4, 8, 12, 16].map(offset=>t.p.u32(header + offset)),
        [0x02000001, 0, 0, 0, 0]);
});

test('an embedding helper passes what it lacks to its server, whatever the server answers',
    async()=>{
        // ole2.c test_default_handler: the delegate's failure is the answer.
        const t = setup();
        const server = t.p.guestObject([], {
            0: (/** @type {number[]} */ [, out])=>{
                t.p.put(out, 0);
                return 0x87654321 | 0;
            },
        });
        const factory = t.p.guestObject([], {
            3: (/** @type {number[]} */ [, , out])=>{
                t.p.put(out, server.pointer);
                server.refs++;
                return S_OK;
            },
        });
        const out = t.p.out();
        assert.equal(await t.handlers.create('{9474BA1A-258B-490B-BC13-516E9239ACE0}', 0, 1,
            factory.pointer, IID_IOLEOBJECT, out, t.p.thread), S_OK);
        const wanted = t.p.guid('{12345678-1111-2222-3333-444444444444}');
        assert.equal(await t.m(t.p.u32(out), 0, wanted, t.p.out()), 0x87654321 | 0);
        assert.equal(await t.m(t.p.u32(out), 0, t.p.guid(IID_IPERSISTSTORAGE), t.p.out()), S_OK,
            'what the handler has itself is its own');
    });

test('a presentation keeps its own exact bytes across repeated reads into one COM block', async()=>{
    const p = oleProcess();
    const before = p.heap.live.size;
    let calls = 0;
    const util = createOleUtil({ ...p.env, callMethod: async(stream, slot, args)=>{
        const count = ++calls === 5 ? 13 : Number(args[1]);
        p.env.guest.fill(Number(args[0]), calls, count);
        p.env.guest.set32(Number(args[2]), count);
        return calls === 5 ? S_FALSE : S_OK;
    } });
    const { file } = await util.readStream(1, p.thread);
    const fields = file.fields();
    assert.ok(fields instanceof DataView);
    assert.equal(fields.byteLength, 4 * 4096 + 13);
    assert.equal(fields.buffer, p.bytes.buffer);
    for (let i = 0; i < fields.byteLength; i++)
    {
        assert.equal(fields.getUint8(i), 1 + Math.floor(i / 4096));
    }
    file.dispose();
    assert.equal(p.heap.live.size, before);
});

test('OLE stream reads transfer their range or release it when a later Read fails', async()=>{
    const p = oleProcess();
    const before = p.heap.live.size;
    let destination = 0;
    let calls = 0;
    const util = createOleUtil({ ...p.env, callMethod: async(stream, slot, args)=>{
        if (stream === 2 && ++calls > 1)
        {
            throw new Error('interrupted');
        }
        destination = Number(args[0]);
        const count = stream === 2 ? Number(args[1]) : 3;
        p.env.guest.fill(Number(args[0]), 33, count);
        p.env.guest.set32(Number(args[2]), count);
        return S_OK;
    } });
    const read = await util.readStream(1, p.thread);
    assert.equal(read.file.start, destination);
    const fields = read.file.fields();
    assert.ok(fields instanceof DataView);
    assert.equal(fields.buffer, p.bytes.buffer);
    assert.equal(p.heap.live.size, before + 1);
    read.file.dispose();
    await assert.rejects(util.readStream(2, p.thread), /interrupted/);
    assert.equal(p.heap.live.size, before);
});

test('Save pins an adopted HGLOBAL through a reentrant Write and releases it on error', async()=>{
    const t = setup();
    const cache = t.cache(GUID_NULL);
    const format = t.formatEtc(CF_DIB, DVASPECT_CONTENT, TYMED_HGLOBAL);
    const connection = t.p.out();
    await t.m(cache, C.Cache, format, 0, connection);
    const source = t.hglobal(DIB);
    const at = t.p.u32(source + 4);
    assert.equal(await t.m(cache, C.SetData, format, source, 1), S_OK);
    const persist = await t.query(cache, IID_IPERSISTSTORAGE);
    const storage = t.p.docfile();
    const stream = 0x7ff00000;
    t.util.openStream = async()=>({ hr: S_OK, stream });
    const call = t.p.env.callMethod;
    let writes = 0;
    let header = 0;
    t.p.env.callMethod = async(object, slot, args, thread)=>{
        if (object !== stream)
        {
            return call(object, slot, args, thread);
        }
        if (slot === 2)
        {
            return 0;
        }
        assert.equal(slot, 4);
        if (++writes === 1)
        {
            header = Number(args[0]);
            assert.equal(args[1], 40);
            assert.equal(t.p.u32(header + 36), DIB.length);
            assert.equal(await t.m(cache, C.Uncache, t.p.u32(connection)), S_OK);
            return S_OK;
        }
        assert.equal(args[0], at);
        assert.equal(args[1], DIB.length);
        assert.ok(t.p.heap.live.has(at));
        throw new Error('write interrupted');
    };
    await assert.rejects(t.m(persist, P.Save, storage, 1), /write interrupted/);
    assert.equal(writes, 2);
    assert.equal(t.p.heap.live.has(at), false);
    assert.equal(t.p.heap.live.has(header), false);
});

test('only an unencumbered fixed HGLOBAL is adopted and returned through GlobalFree', async()=>{
    for (const mode of ['fixed', 'moveable', 'callback'])
    {
        const t = setup();
        const cache = t.cache(GUID_NULL);
        const format = t.formatEtc(CF_DIB, DVASPECT_CONTENT, TYMED_HGLOBAL);
        const connection = t.p.out();
        await t.m(cache, C.Cache, format, 0, connection);
        const source = t.hglobal(DIB);
        const at = t.p.u32(source + 4);
        const handle = mode === 'moveable' ? 0x7ffe0002 : at;
        t.p.put(source + 4, handle);
        t.p.put(source + 8, mode === 'callback' ? 0x7fff0000 : 0);
        /** @type {number[]} */
        const released = [];
        /** @type {number[]} */
        const freed = [];
        const globals = {
            isHandle: (/** @type {number} */ h)=>mode === 'moveable' && h === handle,
            pointer: ()=>at,
            global: { free: (/** @type {number} */ h)=>{
                freed.push(h);
                t.p.heap.free(h);
                return 0;
            } },
        };
        Object.assign(t.p.env, { globalMemory: ()=>globals });
        t.p.env.releaseMedium = async medium=>{
            released.push(medium);
            t.p.bytes.fill(0, at, at + DIB.length);
            return S_OK;
        };
        assert.equal(await t.m(cache, C.SetData, format, source, 1), S_OK);
        assert.deepEqual(released, mode === 'fixed' ? [] : [source]);
        assert.deepEqual(freed, []);
        const data = await t.query(cache, IID_IDATAOBJECT);
        const medium = t.p.out(0, 12);
        assert.equal(await t.m(data, D.GetData, format, medium), S_OK);
        const copy = t.p.u32(medium + 4);
        assert.deepEqual(t.p.bytes.subarray(copy, copy + DIB.length), DIB);
        assert.equal(await t.m(cache, C.Uncache, t.p.u32(connection)), S_OK);
        assert.deepEqual(freed, mode === 'fixed' ? [at] : []);
    }
});

test('Uncache from inside Read cannot resurrect a removed CONTENTS entry', async()=>{
    const t = setup();
    const cache = t.cache(CLSID_PICTURE_DIB);
    const persist = await t.query(cache, IID_IPERSISTSTORAGE);
    const storage = t.p.docfile();
    const stream = 0x7ff00000;
    t.util.storageClass = async()=>({ hr: S_OK, clsid: CLSID_PICTURE_DIB });
    t.util.openStream = async(_storage, name)=>name === 'CONTENTS'
        ? { hr: S_OK, stream } : { hr: 0x80030002 | 0, stream: 0 };
    const call = t.p.env.callMethod;
    let block = 0;
    t.p.env.callMethod = async(object, slot, args, thread)=>{
        if (object !== stream)
        {
            return call(object, slot, args, thread);
        }
        if (slot === 2)
        {
            return 0;
        }
        assert.equal(slot, 3);
        block = Number(args[2]);
        t.p.env.guest.setBytes(Number(args[0]), DIB);
        t.p.put(block, DIB.length);
        assert.equal(await t.m(cache, C.Uncache, 1), S_OK);
        return S_FALSE;
    };
    assert.equal(await t.m(persist, P.Load, storage), S_OK);
    assert.ok(block);
    assert.equal(t.p.heap.live.has(block), false);
    assert.deepEqual(await t.listed(cache), []);
});

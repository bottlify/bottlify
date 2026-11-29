/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMsdmoFunctions, listDmos } from './functions.js';
import { guestOver } from '../common/guest.fixture.js';
import { AM_MEDIA_TYPE } from '../common/media-type.js';

const DMO = '{77777777-0000-0000-0000-000000000000}';
const OTHER = '{88888888-0000-0000-0000-000000000000}';
const AUDIO_DECODER = '{57F2DB8B-E6BB-4513-9D43-DCD2A6593125}';
const VIDEO_DECODER = '{4A69B442-28BE-4991-969C-B500ADF5D8A8}';
const AUDIO = '{73647561-0000-0010-8000-00AA00389B71}';
const PCM = '{00000001-0000-0010-8000-00AA00389B71}';
const VIDEO = '{73646976-0000-0010-8000-00AA00389B71}';
const NULL = '{00000000-0000-0000-0000-000000000000}';

/**
 * A flat memory from `base`, a registry kept as paths, and objects called by
 * method name.
 *
 * @param {4 | 8} [pointerSize] @param {number} [base]
 */
function machine(pointerSize = 4, base = 0){
    const guest = guestOver(new Uint8Array(1 << 16), pointerSize, [], 0, base);
    let next = base + 0x1000;
    /** @type {Map<string, Map<string, Uint8Array>>} */
    const keys = new Map();
    /** @param {string} path */
    const fold = path=>path.toUpperCase();
    /** @type {any[]} */
    const objects = [];
    const host = {
        guest,
        allocate: (/** @type {number} */ bytes)=>{
            const at = next;
            next += bytes + 15 & ~15;
            return at;
        },
        free: ()=>{},
        publish: (/** @type {any} */ object)=>{
            objects.push(object);
            return objects.length;
        },
        registry: {
            exists: (/** @type {string} */ path)=>keys.has(fold(path)),
            subkeys: (/** @type {string} */ path)=>{
                const prefix = `${fold(path)}\\`;
                return [...new Set([...keys.keys()].filter(key=>key.startsWith(prefix))
                    .map(key=>key.slice(prefix.length).split('\\')[0]))];
            },
            get: (/** @type {string} */ path, /** @type {string} */ name)=>
                keys.get(fold(path))?.get(name) ?? null,
            set: (/** @type {string} */ path, /** @type {string} */ name, /** @type {Uint8Array} */ data)=>{
                keys.get(fold(path))?.set(name, data);
            },
            create: (/** @type {string} */ path)=>{
                const parts = path.split('\\');
                for (let i = 1; i <= parts.length; i++)
                {
                    const key = fold(parts.slice(0, i).join('\\'));
                    if (!keys.has(key))
                    {
                        keys.set(key, new Map());
                    }
                }
            },
            remove: (/** @type {string} */ path)=>{
                for (const key of [...keys.keys()])
                {
                    if (key === fold(path) || key.startsWith(`${fold(path)}\\`))
                    {
                        keys.delete(key);
                    }
                }
            },
        },
    };
    const functions = createMsdmoFunctions(host);
    /** @param {string} text */
    const guid = text=>{
        const at = host.allocate(16);
        guest.setGuid(at, text);
        return at;
    };
    /** @param {string} text */
    const wide = text=>{
        const at = host.allocate(text.length * 2 + 2);
        guest.writeWide(at, text);
        return at;
    };
    /** @param {[string, string][]} list */
    const pairs = list=>{
        const at = host.allocate(list.length * 32);
        list.forEach(([type, subtype], i)=>{
            guest.setGuid(at + i * 32, type);
            guest.setGuid(at + i * 32 + 16, subtype);
        });
        return at;
    };
    /** @param {number} pointer @param {string} method @param {number[]} args */
    const invoke = (pointer, method, args)=>objects[pointer - 1].interfaceFor(
        '{2C3CD98A-2BFA-4A53-9C27-5249BA64BA0F}').methods.find((/** @type {any} */ m)=>
        m.name === method).invoke(objects[pointer - 1], args);
    return { host, functions, guid, wide, pairs, invoke, guest };
}

test('a DMO registered is found by its category and types, named, and gone once unregistered', ()=>{
    const m = machine();
    const f = m.functions;
    const types = m.pairs([[AUDIO, PCM]]);
    assert.equal(f.DMORegister.handler([m.wide('dmo test'), m.guid(DMO), m.guid(AUDIO_DECODER),
        0, 1, types, 1, types]), 0);
    assert.equal(f.DMORegister.handler([m.wide('video'), m.guid(OTHER), m.guid(VIDEO_DECODER),
        0, 0, 0, 0, 0]), 0);
    assert.equal(f.DMORegister.handler([m.wide('nowhere'), m.guid(OTHER), m.guid(NULL),
        0, 0, 0, 0, 0]), 0x80070057 | 0, 'GUID_NULL names no category to be in');

    /** @param {string} category @param {[string, string][]} wanted */
    const enumerate = (category, wanted)=>{
        const out = m.host.allocate(8);
        assert.equal(f.DMOEnum.handler([m.guid(category), 0, wanted.length,
            wanted.length ? m.pairs(wanted) : 0, 0, 0, out]), 0);
        const clsids = m.host.allocate(16 * 4);
        const fetched = m.host.allocate(4);
        m.invoke(m.guest.ptr(out), 'Next', [4, clsids, 0, fetched]);
        return Array.from({ length: m.guest.u32(fetched) }, (_, i)=>m.guest.guid(clsids + i * 16));
    };
    assert.deepEqual(enumerate(AUDIO_DECODER, []), [DMO]);
    assert.deepEqual(enumerate(NULL, []).sort(), [DMO, OTHER].sort(),
        'GUID_NULL is every category');
    assert.deepEqual(enumerate(NULL, [[AUDIO, NULL]]), [DMO], 'a wildcard subtype matches');
    assert.deepEqual(enumerate(NULL, [[VIDEO, NULL]]), []);

    const name = m.host.allocate(160);
    assert.equal(f.DMOGetName.handler([m.guid(DMO), name]), 0);
    assert.equal(m.guest.wstr(name), 'dmo test');

    const inGiven = m.host.allocate(4);
    const outGiven = m.host.allocate(4);
    const inTypes = m.host.allocate(64);
    assert.equal(f.DMOGetTypes.handler([m.guid(DMO), 2, inGiven, inTypes, 0, outGiven, 0]), 0);
    assert.equal(m.guest.u32(inGiven), 1);
    assert.equal(m.guest.u32(outGiven), 0, 'none asked, none written');
    assert.equal(m.guest.guid(inTypes + 16), PCM);

    assert.equal(listDmos(m.host.registry).find(dmo=>dmo.clsid === DMO)?.category, AUDIO_DECODER);

    assert.equal(f.DMOUnregister.handler([m.guid(DMO), m.guid(AUDIO_DECODER)]), 0);
    assert.equal(f.DMOUnregister.handler([m.guid(DMO), m.guid(AUDIO_DECODER)]), 1,
        'S_FALSE: it was not there');
    assert.deepEqual(enumerate(NULL, []), [OTHER]);
    assert.equal(m.host.registry.exists(`DirectShow\\MediaObjects\\${DMO}`), false,
        'out of its last category, its own key goes');
});

for (const [pointerSize, base] of /** @type {[4 | 8, number][]} */ ([[4, 0], [8, 2 ** 32]]))
{
    const T = AM_MEDIA_TYPE.at(pointerSize);
    const width = `${pointerSize * 8}-bit`;
    test(`the media type helpers keep a format block beside the type (${width})`, ()=>{
        const m = machine(pointerSize, base);
        const f = m.functions;
        const { guest } = m;
        const out = m.host.allocate(8);
        assert.equal(f.MoCreateMediaType.handler([out, 20]), 0);
        const type = guest.ptr(out);
        assert.ok(type > base, 'the whole address is written out');
        assert.equal(guest.u32(type + T.cbFormat), 20);
        const format = guest.ptr(type + T.pbFormat);
        assert.ok(format > base);
        guest.set8(format, 0x5a);
        const copy = m.host.allocate(8);
        assert.equal(f.MoDuplicateMediaType.handler([copy, type]), 0);
        const duplicate = guest.ptr(copy);
        assert.notEqual(guest.ptr(duplicate + T.pbFormat), format,
            'the copy has a block of its own');
        assert.equal(guest.u8(guest.ptr(duplicate + T.pbFormat)), 0x5a);
        assert.equal(f.MoFreeMediaType.handler([duplicate]), 0);
        assert.equal(guest.ptr(duplicate + T.pbFormat), 0,
            'the format pointer is cleared with its block');
        assert.equal(f.MoInitMediaType.handler([0, 0]), 0x80004003 | 0);
    });

    test(`IEnumDMO::Next writes each name's pointer at the process's width (${width})`, ()=>{
        const m = machine(pointerSize, base);
        const f = m.functions;
        assert.equal(f.DMORegister.handler([m.wide('one'), m.guid(DMO), m.guid(AUDIO_DECODER),
            0, 0, 0, 0, 0]), 0);
        assert.equal(f.DMORegister.handler([m.wide('two'), m.guid(OTHER), m.guid(AUDIO_DECODER),
            0, 0, 0, 0, 0]), 0);
        const out = m.host.allocate(8);
        assert.equal(f.DMOEnum.handler([m.guid(AUDIO_DECODER), 0, 0, 0, 0, 0, out]), 0);
        const clsids = m.host.allocate(32);
        const names = m.host.allocate(16);
        const fetched = m.host.allocate(4);
        assert.equal(m.invoke(m.guest.ptr(out), 'Next', [2, clsids, names, fetched]), 0);
        assert.deepEqual([0, 1].map(i=>m.guest.wstr(m.guest.ptr(names + i * pointerSize))).sort(),
            ['one', 'two']);
    });
}

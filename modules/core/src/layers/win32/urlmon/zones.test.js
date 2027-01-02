/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createComObject } from '../ole32/objects.js';
import { guestOver } from '../common/guest.fixture.js';
import { createZoneManager } from './zones.js';

const E_INVALIDARG = 0x80070057 | 0;
const E_FAIL = 0x80004005 | 0;
const E_NOTIMPL = 0x80004001 | 0;
const IID_IINTERNETZONEMANAGER = '{79EAC9EF-BAF9-11CE-8C82-00AA004BA90B}';
const IID_IINTERNETZONEMANAGEREX2 = '{EDC17559-DD5D-4846-8EEF-8BECBA5A4ABF}';
const [OUT, COUNT, ATTRIBUTES] = [0x100, 0x104, 0x1000];
const OPEN_ACTIVEX = 0x1200;

function made(){
    const bytes = new Uint8Array(0x4000);
    const view = new DataView(bytes.buffer);
    /** @type {any} */
    let object = null;
    /** @type {string[]} */
    const said = [];
    const manager = createZoneManager({ guest: guestOver(bytes), makeObject: createComObject,
        vtables: { publish: (/** @type {any} */ one)=>{
            object = one;
            return 0x5000;
        } }, divergence: (/** @type {string} */ api)=>void said.push(api) });
    assert.equal(manager.CoInternetCreateZoneManager.handler([0, OUT, 0]), 0);
    assert.equal(view.getUint32(OUT, true), 0x5000);
    /** @param {string} name @param {number[]} args @param {string} [iid] */
    const call = (name, args, iid = IID_IINTERNETZONEMANAGER)=>object.interfaceFor(iid).methods
        .find((/** @type {any} */ method)=>method.name === name).invoke(null, args);
    return { manager, bytes, call, said, u32: (/** @type {number} */ at)=>view.getUint32(at, true),
        text: (/** @type {number} */ at)=>new TextDecoder('utf-16le')
            .decode(bytes.subarray(at, at + 400)).replace(/\0[^]*$/, '') };
}

test('the zones are numbered by an enumerator, which ends with its own call', ()=>{
    const { call, u32 } = made();
    assert.equal(call('CreateZoneEnumerator', [0, COUNT, 0]), E_INVALIDARG);
    assert.equal(call('CreateZoneEnumerator', [OUT, 0, 0]), E_INVALIDARG);
    assert.equal(call('CreateZoneEnumerator', [OUT, COUNT, 1]), E_INVALIDARG);
    assert.equal(call('CreateZoneEnumerator', [OUT, COUNT, 0]), 0);
    const [enumerator, count] = [u32(OUT), u32(COUNT)];
    assert.equal(count, 5);
    for (let index = 0; index < count; index++)
    {
        assert.equal(call('GetZoneAt', [enumerator, index, OUT]), 0);
        assert.equal(u32(OUT), index);
    }
    assert.equal(call('GetZoneAt', [enumerator, count, OUT]), E_INVALIDARG);
    assert.equal(call('GetZoneAt', [enumerator, 0, 0]), E_INVALIDARG);
    assert.equal(call('GetZoneAt', [enumerator + 1, 0, OUT]), E_INVALIDARG);
    assert.equal(call('DestroyZoneEnumerator', [enumerator]), 0);
    assert.equal(call('DestroyZoneEnumerator', [enumerator]), E_INVALIDARG);
    assert.equal(call('GetZoneAt', [enumerator, 0, OUT]), E_INVALIDARG);
});

test('a zone\'s attributes are its name, what it is for and its levels', ()=>{
    const { bytes, call, u32, text } = made();
    bytes.fill(0xff, ATTRIBUTES, ATTRIBUTES + 1464);
    assert.equal(call('GetZoneAttributes', [3, ATTRIBUTES]), 0);
    assert.equal(u32(ATTRIBUTES), 1460);
    assert.equal(text(ATTRIBUTES + 4), 'Internet');
    assert.notEqual(text(ATTRIBUTES + 4 + 520), '');
    assert.deepEqual([1444, 1448, 1452].map(at=>u32(ATTRIBUTES + at)), [0x11000, 0x11000, 0x11000],
        'URLTEMPLATE_MEDIUM');
    assert.equal(u32(ATTRIBUTES + 1460), 0xffffffff, 'nothing past the structure');
    assert.equal(call('GetZoneAttributes', [3, 0]), E_INVALIDARG);
    assert.equal(call('GetZoneAttributes', [99, ATTRIBUTES]), E_FAIL);
    assert.equal(call('GetZoneAttributesEx', [3, ATTRIBUTES, 0], IID_IINTERNETZONEMANAGEREX2), 0);
});

test('a policy is the security manager\'s for the same zone', ()=>{
    const { call, u32, said } = made();
    for (const [zone, policy] of [[0, 0], [3, 3], [4, 3]])
    {
        assert.equal(call('GetZoneActionPolicy', [zone, OPEN_ACTIVEX, OUT, 4, 0]), 0);
        assert.equal(u32(OUT), policy, `zone ${zone}`);
    }
    assert.equal(call('GetZoneActionPolicy', [3, OPEN_ACTIVEX, 0, 4, 0]), E_INVALIDARG);
    assert.equal(call('GetZoneActionPolicy', [3, OPEN_ACTIVEX, OUT, 2, 0]), E_INVALIDARG);
    assert.equal(call('GetZoneActionPolicy', [99, OPEN_ACTIVEX, OUT, 4, 0]), E_FAIL);
    assert.deepEqual(said, []);
    assert.equal(call('SetZoneActionPolicy', [3, OPEN_ACTIVEX, OUT, 4, 0]), E_NOTIMPL);
    assert.deepEqual(said, ['IInternetZoneManager::SetZoneActionPolicy'], 'not kept, and said');
});

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNvapiFunctions } from './functions.js';
import { videoCard } from '../devices.js';
import { guestOver } from '../common/guest.fixture.js';

/** @param {4 | 8} [pointerSize] */
function setup(pointerSize = 4){
    const bytes = new Uint8Array(0x1000).fill(0xcc);
    /** @type {string[]} */
    const reported = [];
    const functions = createNvapiFunctions({ guest: guestOver(bytes, pointerSize),
        card: videoCard({ profile: 'sm5' }), addressOf: name=>name.length,
        divergence: (api, detail)=>reported.push(`${api}: ${detail}`) });
    return { view: new DataView(bytes.buffer), reported,
        /** @param {string} name @param {number[]} args */
        call: (name, ...args)=>functions[name].handler(args) };
}

test('an interface it lacks is absent, and named once an id', ()=>{
    const { call, reported } = setup();
    assert.equal(call('nvapi_QueryInterface', 0x0150e828), 'NvAPI_Initialize'.length);
    for (const id of [0x12345678, 0x9abdd40d | 0, 0x12345678, 0x9abdd40d | 0])
    {
        assert.equal(call('nvapi_QueryInterface', id), 0);
    }
    assert.deepEqual(reported, ['nvapi_QueryInterface: no interface 0x12345678',
        'nvapi_QueryInterface: no interface 0x9abdd40d']);
});

test('the one GPU is a handle of the program\'s width', ()=>{
    for (const pointerSize of /** @type {const} */ ([4, 8]))
    {
        const { call, view } = setup(pointerSize);
        assert.equal(call('NvAPI_EnumPhysicalGPUs', 0x100, 0x80), 0);
        assert.equal(view.getUint32(0x80, true), 1);
        assert.notEqual(view.getUint32(0x100, true), 0);
        assert.equal(view.getUint32(0x104, true), pointerSize === 8 ? 0 : 0xcccccccc);
        assert.equal(call('NvAPI_EnumPhysicalGPUs', 0, 0x80), -5);
    }
});

test('a structure is filled to its version\'s size, and one of no version known is refused', ()=>{
    const { call, view } = setup();
    for (const [name, size, version] of /** @type {[string, number, number][]} */ ([
        ['NvAPI_GetDisplayDriverVersion', 140, 1], ['NvAPI_D3D_GetCurrentSLIState', 28, 1],
        ['NvAPI_D3D_GetCurrentSLIState', 32, 2]]))
    {
        view.setUint32(0x400, size | (version + 7) << 16, true);
        assert.equal(call(name, 0x10, 0x400), -9, name);
        assert.equal(view.getUint32(0x404, true), 0xcccccccc, 'nothing written');
        view.setUint32(0x400, size | version << 16, true);
        assert.equal(call(name, 0x10, 0x400), 0, name);
        assert.equal(view.getUint8(0x400 + size - 1), 0);
        assert.equal(view.getUint8(0x400 + size), 0xcc, `${name}: nothing past it`);
        new Uint8Array(view.buffer).fill(0xcc);
    }
});

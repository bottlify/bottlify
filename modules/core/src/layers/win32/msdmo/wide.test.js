/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * IEnumDMO with every address past 4 GiB: no method cuts one or takes it for null.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { processAt, wrongAddresses } from '../../graphics/seam/wide.fixture.js';
import { guestOf, methodsOf, oleEnv } from '../ole32/wide-ole.fixture.js';
import { createMsdmoFunctions } from './functions.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */
/** @typedef {(process: any, pointer: number, part: (word: number) => number) => unknown} Before */

const PAST_4_GIB = 2 ** 32 + 0x20000000;
const ABOVE_2_GIB = 0x90000000;

const dmos = async(/** @type {WideProcess} */ process)=>{
    const guest = guestOf(process);
    const { ole } = oleEnv(process);
    const [clsid, category, out] = [16, 16, 8].map(process.allocateFar);
    guest.setGuid(clsid, '{11111111-0000-0000-0000-000000000000}');
    guest.setGuid(category, '{22222222-0000-0000-0000-000000000000}');
    const keys = new Map();
    const registry = { exists: (/** @type {string} */ path)=>keys.has(path),
        subkeys: (/** @type {string} */ path)=>[...keys.keys()].filter(key=>
            key.startsWith(`${path}\\`)).map(key=>key.slice(path.length + 1).split('\\')[0])
            .filter((key, at, all)=>all.indexOf(key) === at),
        get: (/** @type {string} */ path, /** @type {string} */ name)=>
            keys.get(path)?.get(name) ?? null,
        set: (/** @type {string} */ path, /** @type {string} */ name,
            /** @type {Uint8Array} */ data)=>(keys.get(path)
            ?? keys.set(path, new Map()).get(path)).set(name, data),
        create: (/** @type {string} */ path)=>keys.has(path) || keys.set(path, new Map()),
        remove: (/** @type {string} */ path)=>keys.delete(path) };
    const fns = /** @type {any} */ (createMsdmoFunctions(/** @type {any} */ ({ guest,
        allocate: ole.heap.allocate, free: ole.heap.free, registry, publish: ole.publish })));
    const name = process.allocateFar(16);
    guest.writeWide(name, 'dmo');
    assert.equal(await fns.DMORegister.handler([name, clsid, category, 0, 0, 0, 0, 0]) | 0, 0);
    assert.equal(await fns.DMOEnum.handler([category, 0, 0, 0, 0, 0, out]) | 0, 0);
    return guest.ptr(out);
};

const interfaceOf = (/** @type {string} */ called, /** @type {(process: any) => any} */ make,
    /** @type {import('../ole32/wide-ole.fixture.js').Calls} */ more = {})=>
    methodsOf(processAt(8, PAST_4_GIB), called, make, more);
const INTERFACES = [
    interfaceOf('IEnumDMO', dmos, { given: { Next: [[1, null, null, null]] } }),
];
/** Arguments no method reads, and why. @type {Record<string, string>} */
const UNREAD = {};

test('no method of msdmo cuts an address past 4 GiB, or takes one for null', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 8,
        PAST_4_GIB)).wrong, []);
});

test('a 32-bit program\'s pointers above 2 GiB are its own', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 4,
        ABOVE_2_GIB)).wrong, []);
});

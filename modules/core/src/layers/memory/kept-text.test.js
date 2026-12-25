/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A program's strings as they are read: right whatever was read before, and one read again made
 * of nothing. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocationPerCall } from '../../../../../tools/fixtures/allocation.mjs';
import { decodeAnsiBytes, keptTextRoom, readGuestText } from '../../system/text.js';
import { createGuest } from '../win32/common/guest.js';
import { testLog } from '../log/testing.fixture.js';
import { cpuForMemory } from './cpu.fixture.js';
import { memoryModule } from './module.js';

/** The memory's own copy into a buffer. @param {Uint8Array} memory */
function copier(memory){
    /** @param {number} address @param {number} length @param {Uint8Array} into @param {number} [at] */
    return (address, length, into, at = 0)=>{
        for (let i = 0; i < length; i++)
        {
            into[at + i] = memory[address + i];
        }
        return length;
    };
}
const NO_FOLD = /** @type {any} */ (()=>assert.fail('a short string is read without a view'));

test('a string is what its bytes say, among many of the same place in the table', ()=>{
    const memory = new Uint8Array(0x1000);
    const readInto = copier(memory);
    let seed = 5;
    const random = (/** @type {number} */ below)=>{
        seed = Math.imul(seed, 1103515245) + 12345 >>> 0;
        return (seed >>> 8) % below;
    };
    for (let round = 0; round < 60000; round++)
    {
        const wide = random(2) === 1;
        const count = 1 + random(random(4) === 0 ? 128 : 3);
        const length = wide ? count * 2 : count;
        const at = random(64);
        // Few units, so that strings come again, and now and then any there is.
        for (let i = 0; i < length; i++)
        {
            memory[at + i] = random(8) === 0 ? random(256) : 0x41 + random(3);
        }
        const bytes = memory.subarray(at, at + length);
        const expected = wide ? Array.from({ length: count }, (_, i)=>
            String.fromCharCode(bytes[i * 2] | bytes[i * 2 + 1] << 8)).join('')
            : decodeAnsiBytes(bytes);
        assert.equal(readGuestText(NO_FOLD, at, length, wide, readInto), expected);
    }
    const { strings, bytes, most } = keptTextRoom();
    assert.ok(strings > 1000 && bytes > strings * 16 && bytes <= most, `${strings}, ${bytes}`);
    assert.equal(most, 800 * 1024, 'as the comment on the table says');
});

test('a string read again makes nothing, in either text, with its length looked for', async()=>{
    const ram = new Uint8Array(new SharedArrayBuffer(0x100000));
    const log = await testLog();
    const cpu = cpuForMemory({ ramView: ()=>ram, readInto: copier(ram),
        readPhysical: (/** @type {number} */ at, /** @type {number} */ length)=>
            ram.subarray(at, at + length),
        foldRuns: (/** @type {number} */ at, /** @type {number} */ length,
            /** @type {Function} */ take, /** @type {any} */ seed)=>take(seed, 0, ram, at, length) });
    const memory = await memoryModule.create({}, /** @type {any} */ ({
        requireApi: (/** @type {string} */ name)=>(name === 'log' ? log : cpu),
        provide: ()=>{},
    }));
    memory.register({ name: 'data', base: 0x10000, size: 0x1000, kind: 'image', access: 'rw' });
    const guest = createGuest(memory);
    for (const [i, unit] of [...'Software\\Vendor\\Program'].entries())
    {
        ram[0x10100 + i] = ram[0x10200 + i * 2] = unit.charCodeAt(0);
    }
    let read = 0;
    const { heap } = await allocationPerCall(()=>{
        read += guest.cstr(0x10100).length + guest.wstr(0x10200).length;
    });
    assert.equal(guest.wstr(0x10200), 'Software\\Vendor\\Program');
    assert.ok(read > 0);
    assert.ok(heap < 8, `${heap} bytes a pair`);
});

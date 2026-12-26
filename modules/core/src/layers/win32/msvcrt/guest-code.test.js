/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bufferPort } from '../../../system/port.js';
import { guestEntry, guestMemory } from './guest-code.js';
import { allocationPerCall } from '../../../../../../tools/fixtures/allocation.mjs';

test('fill over a host with no fillMemory writes the program\'s count a chunk at a time', ()=>{
    // memset handed a count of tens of megabytes: a buffer of that count made
    // on the host is the host's memory grown by it for one call.
    const size = 32 << 20;
    const bytes = new Uint8Array(size + 0x1000);
    let largest = 0;
    const guest = guestMemory({
        readMemory: (address, length)=>bytes.slice(address, address + length),
        writeMemory: (address, data)=>{
            largest = Math.max(largest, data.length);
            bytes.set(data, address);
        },
    });
    const before = process.memoryUsage().arrayBuffers;
    guest.fill(0x800, 0x1ab, size);
    const grown = process.memoryUsage().arrayBuffers - before;
    assert.equal(bytes[0x7ff], 0, 'nothing before it');
    assert.ok(bytes.subarray(0x800, 0x800 + size).every(byte=>byte === 0xab),
        'the low byte, all of it');
    assert.equal(bytes[0x800 + size], 0, 'nothing past it');
    assert.ok(largest <= 0x10000, `written ${largest} bytes at once`);
    assert.ok(grown < 4 << 20, `the host grew by ${grown} bytes`);
    assert.throws(()=>guestMemory({ readMemory: ()=>new Uint8Array(0),
        writeMemory: ()=>{
            throw new Error('Unmapped write');
        } }).fill(0x10, 0, size), /Unmapped write/, 'a destination not there faults');
});

test('a long copy moves a chunk at a time, overlapping either way as the byte loop does', ()=>{
    const length = 0x30000 + 17;
    for (const [from, to] of [[0x100, 0x100 + 1000], [0x100 + 1000, 0x100], [0x100, 0x80000]])
    {
        const bytes = new Uint8Array(0x100000);
        bytes.forEach((_, i)=>{
            bytes[i] = i * 7 & 0xff;
        });
        const expected = bytes.slice();
        expected.copyWithin(to, from, from + length);
        let largest = 0;
        const guest = guestMemory({
            readMemory: (address, size)=>bytes.slice(address, address + size),
            writeMemory: (address, data)=>{
                largest = Math.max(largest, data.length);
                bytes.set(data, address);
            },
        });
        (to > from ? guest.copyDown : guest.copyUp)(to, from, length);
        assert.deepEqual(bytes, expected, `${from} to ${to}`);
        assert.ok(largest <= 0x10000, `${from} to ${to}: written ${largest} bytes at once`);
    }
});

test('a guest move keeps bytes on the port and splits at either 32-bit wrap', ()=>{
    const bytes = new Uint8Array(0x40000);
    const port = bufferPort(bytes);
    const guest = guestMemory({ guest: { ...port,
        snapshot: ()=>assert.fail('staged a guest move'),
        copy: (to, from, length)=>{
            assert.ok(to + length <= 0x100000000);
            assert.ok(from + length <= 0x100000000);
            const index = (/** @type {number} */ at)=>(at + 0x10000) % bytes.length;
            port.copy(index(to), index(from), length);
        },
    } });
    for (const [from, to] of [[0xfffffff8, 0x1000], [0x1000, 0xfffffff8]])
    {
        for (const move of [guest.copyUp, guest.copyDown])
        {
            bytes.fill(0);
            const first = (from + 0x10000) % bytes.length;
            const target = (to + 0x10000) % bytes.length;
            for (let i = 0; i < 32; i++)
            {
                bytes[first + i] = i + 1;
            }
            move(to, from, 32);
            assert.deepEqual(bytes.subarray(target, target + 32),
                bytes.subarray(first, first + 32));
        }
    }
});

/** What `guestEntry` reads of a compiled function. @param {string[]} params @param {string[]} uses */
const compiled = (params, uses)=>/** @type {any} */ ({ name: 'made', params, returns: 'u32', uses,
    code: new Uint8Array(1), relocations: [] });

test('a call with no float among its arguments makes nothing, answered here or handed over',
    async()=>{
        const host = /** @type {any} */ ({ guest: bufferPort(new Uint8Array(64)) });
        const { handler } = guestEntry(
            (/** @type {any} */ guest, /** @type {number} */ a, /** @type {number} */ b)=>
                (a === 9 ? guest.host() : a + b),
            compiled(['i32', 'u32'], ['host', 'u32']), host, { handler: args=>args[1] * 2 });
        assert.equal(handler([-1, 5]), 4);
        assert.equal(handler([9, 5]), 10, 'handed over');
        assert.equal(handler([1, 5]), 6, 'and the next is not');
        const [here, over] = [[1, 5], [9, 5]];
        let sum = 0;
        const { heap } = await allocationPerCall(()=>{
            sum = sum + handler(here) + handler(over) & 0xffff;
        });
        assert.ok(sum > 0);
        assert.ok(heap < 40, `${heap} bytes a pair of calls`);
    });

test('a call made while one is handed over leaves the first its own arguments', ()=>{
    const host = /** @type {any} */ ({ guest: bufferPort(new Uint8Array(64)) });
    /** @type {{ handler: (args: number[]) => number }} */
    const entry = guestEntry(
        (/** @type {any} */ guest, /** @type {number} */ a)=>(a > 1 ? guest.host() : a),
        compiled(['u32'], ['host', 'u32']), host,
        { handler: ([a])=>a * 10 + entry.handler([a - 1]) });
    assert.equal(entry.handler([3]), 3 * 10 + 2 * 10 + 1);
});

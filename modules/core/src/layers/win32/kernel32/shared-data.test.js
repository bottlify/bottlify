/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { createSharedUserData, KUSER, SHARED_USER_DATA } from './shared-data.js';

test('clock words are pinned on a backed page and survive its protection change', ()=>{
    const words = new Int32Array(new SharedArrayBuffer(KUSER.SIZE));
    /** @type {string[]} */
    const steps = [];
    const memory = {
        Access: { READ_WRITE: 'rw', READ: 'r' },
        RegionKind: { THUNK_DATA: 'data' },
        /** @param {{ access: string }} region */
        register: region=>steps.push(region.access),
        /** @param {number} at @param {Uint8Array} page */
        writeBytes(at, page){
            assert.equal(at, SHARED_USER_DATA);
            new Uint8Array(words.buffer).set(page);
            steps.push('write');
        },
        wordsOver(){
            steps.push('pin');
            return words;
        },
        /** @param {string} name @param {string} access */
        protect: (name, access)=>steps.push(access),
        unregister: ()=>steps.push('unregister'),
    };
    const clock = createSharedUserData({ memory, version: { major: 6, minor: 1 } });
    assert.ok(clock);
    assert.deepEqual(steps, ['rw', 'write', 'pin', 'r']);
    clock.refresh([123, 456]);
    assert.equal(words[KUSER.TICK_COUNT_LOW / 4], 123);
    assert.equal(words[KUSER.NT_MAJOR_VERSION / 4], 6);
    // A thread told a later time moved the count on: a refresh behind it takes nothing back.
    const { tickWords } = clock;
    assert.deepEqual(tickWords?.at.map(at=>words[at]), [123, 123]);
    words[KUSER.TICK_COUNT_LOW / 4] = 130;
    clock.refresh([129, 456]);
    assert.equal(words[KUSER.TICK_COUNT_LOW / 4], 130);
    clock.refresh([131, 456]);
    assert.equal(words[KUSER.TICK_COUNT_LOW / 4], 131);
});

test('the page is written once a millisecond, however often it is brought up to date', ()=>{
    const words = new Int32Array(new SharedArrayBuffer(KUSER.SIZE));
    const memory = { Access: {}, RegionKind: {}, register(){}, writeBytes(){}, protect(){},
        wordsOver: ()=>words };
    const clock = createSharedUserData({ memory, version: { major: 6, minor: 1 } });
    assert.ok(clock);
    const low = KUSER.TICK_COUNT_LOW / 4;
    const system = KUSER.SYSTEM_TIME / 4;
    clock.refresh([123.2, 456.9]);
    words[low] = -1;
    words[system] = -1;
    clock.refresh([123.9, 456.1]);
    assert.deepEqual([words[low], words[system]], [-1, -1], 'nothing to say, nothing written');
    clock.refresh([123.95, 457]);
    assert.equal(words[low], 123, 'either clock moved: the page is written whole');
    assert.notEqual(words[system], -1);
});

test('the two shared times cross dword boundaries without boxing their millisecond counts',
    async()=>{
        const words = new Int32Array(new SharedArrayBuffer(KUSER.SIZE));
        const memory = { Access: {}, RegionKind: {}, register(){}, writeBytes(){}, protect(){},
            wordsOver: ()=>words };
        const clock = createSharedUserData({ memory, version: { major: 6, minor: 1 } });
        assert.ok(clock);
        const epoch = 1770000000000;
        const view = new DataView(words.buffer);
        for (const ticks of [160000, 214749, 429496, 429497, 2 ** 32 + 3])
        {
            clock.refresh([ticks + 0.75, epoch + ticks + 0.25]);
            for (const [at, ms] of [[KUSER.INTERRUPT_TIME, ticks],
                [KUSER.SYSTEM_TIME, 11644473600000 + epoch + ticks]])
            {
                assert.equal(view.getBigUint64(at, true), BigInt(ms) * 10000n);
                assert.equal(view.getUint32(at + 4, true), view.getUint32(at + 8, true));
            }
        }
        const times = Float64Array.of(160000, epoch + 160000);
        const made = await bytesPerCall(()=>{
            times[0]++;
            times[1]++;
            clock.refresh(times);
        });
        assert.equal(view.getBigUint64(KUSER.INTERRUPT_TIME, true), BigInt(times[0]) * 10000n);
        assert.ok(made < 8, `${made} bytes a publication`);
    });

test('a refused clock region never pins another owner’s words', ()=>{
    const memory = {
        Access: { READ_WRITE: 'rw' },
        RegionKind: { THUNK_DATA: 'data' },
        register(){ throw new Error('occupied'); },
        wordsOver: ()=>assert.fail('pin on rejected mapping'),
    };
    assert.equal(createSharedUserData({ memory, version: { major: 6, minor: 1 } }), null);
});

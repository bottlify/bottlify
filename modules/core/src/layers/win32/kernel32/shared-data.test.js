/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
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
    clock.refresh(123, 456);
    assert.equal(words[KUSER.TICK_COUNT_LOW / 4], 123);
    assert.equal(words[KUSER.NT_MAJOR_VERSION / 4], 6);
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

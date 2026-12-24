/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3D8_COMMANDS, commandWord, recordWords, wordBase } from './commands.js';

test('records at the end of a memory of 4 GiB are read as those of any other', ()=>{
    const { buffer } = new WebAssembly.Memory({ initial: 0x10000, maximum: 0x10000, shared: true });
    const records = new Uint8Array(buffer, 2 ** 32 - 16, 16);
    new Uint32Array(buffer, records.byteOffset, 4).set([1, 2, 3, 0xffffffff]);
    const words = recordWords(records);
    const base = wordBase(records);
    assert.deepEqual([0, 1, 2, 3].map(index=>commandWord(words, base + index)),
        [1, 2, 3, 0xffffffff]);

    // The batch reader gives the device the whole buffer and two byte bounds.
    new Uint32Array(buffer, records.byteOffset, 4).set([
        D3D8_COMMANDS.commandSlot('SetRenderState'), 16, 7, 1,
    ]);
    let seen = false;
    const device = {
        /** @param {number} state @param {number} value */
        SetRenderState(state, value){
            assert.equal(state, 7);
            assert.equal(value, 1);
            seen = true;
            return 0;
        },
    };
    assert.equal(D3D8_COMMANDS.runCommands(device, new Uint8Array(buffer), [], name=>
        assert.fail(name), records.byteOffset, buffer.byteLength), 1);
    assert.ok(seen);
});

test('records on no whole word of their buffer are refused, not read from the word below', ()=>{
    assert.throws(()=>D3D8_COMMANDS.runCommands({}, new Uint8Array(new ArrayBuffer(32), 6, 16), [],
        ()=>{}), /byte 6, on no whole word/);
});

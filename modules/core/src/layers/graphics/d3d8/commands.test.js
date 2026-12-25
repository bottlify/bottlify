/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3D8_COMMANDS, commandSet, commandWord, recordWords, wordBase } from './commands.js';
import { GuestSpan } from '../internal/guest-span.js';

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

test('a run leaves out what is known elsewhere, but where an argument has it made, and makes the'
    + ' last of those the next undoes before any call that is made', ()=>{
    /** @type {string[]} */
    let made = [];
    /** @param {string} name @param {object} [more] */
    const entry = (name, more)=>({ args: 1, ...more,
        make: (/** @type {any} */ d, /** @type {any} */ c)=>void made.push(name + c.arg(0)) });
    const names = ['Known', 'Kept', 'Undone', 'Made'];
    const set = commandSet(names.map(name=>[name, 1]), {
        Known: entry('k', { knownFrom: 'twin' }),
        Kept: entry('b', { knownFrom: 'block', playedWhen: { arg: 0, values: [7, 9] } }),
        Undone: entry('u', { knownFrom: 'next', binds: 'thing' }), Made: entry('m'),
    });
    /** @param {[number, number][]} calls @param {Uint8Array | null} passed */
    const played = (calls, passed)=>{
        made = [];
        const words = new Uint32Array(calls.flatMap(([which, arg])=>[3 + which, 12, arg]));
        assert.equal(set.runCommands({}, new Uint8Array(words.buffer), [], assert.fail, 0,
            words.byteLength, passed), calls.length, 'every call counted once');
        return made.join(' ');
    };
    const all = set.leftOut(['twin', 'block', 'next']);
    assert.deepEqual([...all].slice(3), [1, 3, 2, 0]);
    assert.deepEqual([...set.leftOut(['block'], ()=>true)].slice(3), [0, 3, 0, 0]);
    assert.deepEqual([...set.leftOut(['next'], kind=>kind === 'thing')].slice(3), [0, 0, 0, 0]);
    /** @type {[number, number][]} */
    const run = [[0, 1], [1, 7], [1, 8], [2, 1], [2, 2], [1, 9], [2, 3], [1, 6], [3, 4], [2, 5]];
    assert.equal(played(run, all), 'b7 u2 b9 u3 m4');
    assert.equal(played(run, null), 'k1 b7 b8 u1 u2 b9 u3 b6 m4 u5');
    assert.throws(()=>commandSet([['Known', 1]], { Known: { ...entry('k', { knownFrom: 'twin' }),
        objects: [0] } }), /names objects/);
});

// A run's memory may be 16 GiB: a word of it past 8 has a place no signed word holds.
for (const base of [64, 2 ** 31 - 8, 2 ** 31 + 64, 2 ** 32 - 64])
{
    test(`a run whose words lie from place ${base} of the memory is read there`, ()=>{
        const { commandSlot, runCommands } = D3D8_COMMANDS;
        const slot = commandSlot('SetRenderState');
        const records = [7, 9].flatMap(state=>[slot, 16, state, state * 3]);
        const words = /** @type {any} */ (new Proxy({}, {
            get: (_, place)=>records[Number(place) - base] }));
        const guest = /** @type {any} */ ({
            /** @param {number} _address @param {number} _count @param {any} into */
            placedWords(_address, _count, into){
                into.words = words;
                into.at = base;
                return true;
            },
        });
        /** @type {number[][]} */
        const set = [];
        const made = runCommands({ SetRenderState: (/** @type {number[]} */ ...given)=>{
            set.push(given);
            return 0;
        } }, new GuestSpan(guest, 0x1000, records.length * 4), [],
        name=>assert.fail(`${name} refused`));
        assert.deepEqual([made, set], [2, [[7, 21], [9, 27]]]);
    });
}

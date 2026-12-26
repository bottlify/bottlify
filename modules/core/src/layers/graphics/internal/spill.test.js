/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NoRoom, RoomRefused } from '@bottlify/cellar';
import { createSpill, plainIn } from './spill.js';

/** A store as `texel-store.js` answers, its bytes in a map. */
function storeOf(){
    /** @type {Map<string, Uint8Array>} */
    const kept = new Map();
    return { kept, store: /** @type {any} */ ({
        offer: (/** @type {string} */ key, /** @type {Uint8Array} */ bytes)=>{
            kept.set(key, bytes.slice());
            return true;
        },
        lengthOf: (/** @type {string} */ key)=>kept.get(key)?.length,
        with: (/** @type {string} */ key, /** @type {(bytes: any) => void} */ read)=>
            read(kept.get(key)),
        drop: (/** @type {string} */ key)=>kept.delete(key),
    }) };
}

/** A thing whose slot reads through what waits in it, as a level's and a buffer's do. */
class Thing
{
    constructor(){
        /** @type {any} */
        this.held = Uint8Array.of(1, 2, 3);
    }

    /** @returns {any} */
    get bytes(){
        const { held } = this;
        return held?.read ? held.read(this) : held;
    }
}
const KINDS = [{ slot: 'held', bytesOf: (/** @type {any} */ value)=>value,
    made: (/** @type {Uint8Array} */ bytes)=>bytes }];

for (const [refusal, name] of /** @type {const} */ ([
    [()=>new NoRoom('room', 3, 'nothing'), 'NoRoom'],
    [()=>new RoomRefused('no room', 'none'), 'RoomRefused']]))
{
    test(`bytes the run has no room to take back wait on, said lost, and are read later, ${name}`,
        ()=>{
            const { kept, store } = storeOf();
            let full = true;
            /** @type {string[]} */
            const lost = [];
            const holds = (/** @type {string} */ _, /** @type {number} */ length)=>{
                if (full)
                {
                    throw refusal();
                }
                return { bytes: new Uint8Array(length), release(){}, until(){} };
            };
            const spill = createSpill({ store, kinds: KINDS, room: 'room', what: 'a thing\'s bytes',
                holds: /** @type {any} */ (holds), lose: detail=>lost.push(detail) });
            const thing = new Thing();
            assert.equal(spill.spill(thing, thing), 3);
            assert.equal(plainIn(thing, 'held'), undefined);
            assert.equal(thing.bytes, null);
            assert.equal(lost.length, 1);
            assert.equal(kept.size, 1);
            full = false;
            assert.deepEqual(Array.from(thing.bytes ?? []), [1, 2, 3]);
            assert.equal(kept.size, 0);
            assert.equal(spill.waits(thing), false);
        });
}

test('a fault that is no refusal of room is thrown, not said as a loss', ()=>{
    const { store } = storeOf();
    const spill = createSpill({ store, kinds: KINDS, room: 'room', what: 'a thing\'s bytes',
        holds: ()=>{
            throw new TypeError('ours');
        }, lose: ()=>assert.fail('no loss') });
    const thing = new Thing();
    spill.spill(thing, thing);
    assert.throws(()=>thing.bytes, /ours/);
});

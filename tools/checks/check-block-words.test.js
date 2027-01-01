/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LAYOUTS, functionText, overlaps, ownedByDirect3D, placesOf }
    from './check-block-words.mjs';

test('each layout is whole, and a place moved over its neighbour is found in it', ()=>{
    for (const [api, places] of Object.entries(LAYOUTS))
    {
        const whole = places();
        assert.deepEqual(overlaps(whole), [], api);
        const sorted = [...whole].sort((a, b)=>a.at - b.at);
        for (const [k, place] of sorted.slice(1).entries())
        {
            const over = sorted[k];
            const moved = whole.map(one=>(one === place
                ? { ...one, at: over.at + over.bytes - 1 } : one));
            assert.ok(overlaps(moved).some(said=>said.includes(over.name)
                && said.includes(place.name)), `${api}: ${place.name} over ${over.name}`);
        }
    }
});

test('a place within one that is not its neighbour is found', ()=>{
    assert.deepEqual(overlaps([{ name: 'long', at: 0, bytes: 64 }, { name: 'a', at: 8, bytes: 4 },
        { name: 'b', at: 16, bytes: 4 }]), ['a at 8 is within long, 0 to 64',
        'b at 16 is within long, 0 to 64']);
});

test('a name the list does not have is refused', ()=>{
    assert.throws(()=>placesOf('SHADOW', { FLAGS: 0, LATEST: 4 }, { FLAGS: 4 }), /SHADOW.LATEST/);
});

test('a word of Direct3D\'s in code all APIs run is found, its comments aside', ()=>{
    const text = `
export function createCommandReader(deps){
    // SHADOW.HELD is said, not used.
    guest.set32(block + SHADOW.DRAWS_PENDING, 0);
    guest.set32(block + SHADOW.PLAYS, SHADOW.SIZE);
}
export function another(){ return SHADOW.MODE; }`;
    assert.deepEqual(ownedByDirect3D(functionText(text, 'createCommandReader')), ['PLAYS']);
    assert.throws(()=>functionText(text, 'pointThread'), /no function pointThread/);
});

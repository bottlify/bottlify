/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RING_TURNS, createRingLooks } from './ring-looks.js';

test('a program none of whose command rings is played has no turn ended the sooner; one whose is'
    + ' has a frame\'s turns of them after the last', ()=>{
    let played = 0;
    const looks = createRingLooks(()=>played);
    /** How many turns on end are to end sooner, up to `most`. @param {number} most */
    const soon = most=>{
        let turns = 0;
        while (turns < most && looks.soon())
        {
            turns++;
            looks.play();
        }
        return turns;
    };
    for (let turn = 0; turn < 1000; turn++)
    {
        assert.equal(looks.soon(), false);
        looks.play();
    }
    played = 1;
    looks.play();
    assert.equal(soon(1000), 1000, 'as long as it is played');
    played = 0;
    assert.equal(soon(1000), RING_TURNS);
    assert.equal(looks.soon(), false);
});

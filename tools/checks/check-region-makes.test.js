/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verdict } from './check-region-makes.mjs';

test('a function that makes more is named, and a gain not kept is told', ()=>{
    const by = { 'a.js one': 20, 'b.js two': 10 };
    /** @type {import('./check-region-makes.mjs').Makes} */
    const kept = { regions: 10, made: 30, by, room: 40, rooms: { 'a.js one': 40 } };
    /** @param {Partial<import('./check-region-makes.mjs').Makes>} found */
    const said = found=>verdict('32', { ...kept, ...found }, kept);
    assert.deepEqual(said({}), []);
    // One that grew is no less wrong for another that shrank by more.
    assert.deepEqual(said({ made: 16, by: { 'a.js one': 5, 'b.js two': 11 } }),
        ['32-bit: b.js two makes 11, kept 10']);
    assert.deepEqual(said({ made: 29, room: 57, rooms: { 'a.js one': 40, 'c.js new': 17 } }),
        ['32-bit: c.js new grows lists by 17, kept 0']);
    assert.match(said({ made: 20 })[0], /20 made and room for 40, kept 30 and 40: keep the gain/);
    assert.match(said({ room: 0, rooms: {} })[0], /room for 0, kept 30 and 40: keep the gain/);
    assert.match(said({ regions: 9 })[0], /over 9 regions, kept over 10/);
    assert.match(verdict('64', kept, undefined)[0], /kept over none/);
});

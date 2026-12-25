/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verdict } from './check-region-makes.mjs';

test('a function that makes more is named, and a gain not kept is told', ()=>{
    const kept = { regions: 10, made: 30, by: { 'a.js one': 20, 'b.js two': 10 } };
    /** @param {Record<string, number>} by @param {number} [regions] */
    const said = (by, regions = 10)=>verdict('32', { regions, by,
        made: Object.values(by).reduce((sum, count)=>sum + count, 0) }, kept);
    assert.deepEqual(said(kept.by), []);
    // One that grew is no less wrong for another that shrank by more.
    assert.deepEqual(said({ 'a.js one': 5, 'b.js two': 11 }),
        ['32-bit: b.js two makes 11, kept 10']);
    assert.deepEqual(said({ ...kept.by, 'c.js new': 1 }), ['32-bit: c.js new makes 1, kept 0']);
    assert.match(said({ 'a.js one': 20 })[0], /20 made, kept 30: keep the gain/);
    assert.match(said(kept.by, 9)[0], /over 9 regions, kept over 10/);
    assert.match(verdict('64', { ...kept }, undefined)[0], /kept over none/);
});

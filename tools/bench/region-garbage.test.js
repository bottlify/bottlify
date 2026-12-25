/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { report } from './region-garbage.mjs';

test('a site\'s garbage is what it made less what is alive, the most first', ()=>{
    const all = { name: 'made', total: 900, sites: [
        { site: 'keeps a.js:1', bytes: 500, via: ['Map'] }, { site: 'makes b.js:2', bytes: 300,
            via: [] }, { site: 'other c.js:3', bytes: 100, via: [] }] };
    const alive = { name: 'made', total: 480, sites: [
        { site: 'keeps a.js:1', bytes: 480, via: ['Map'] }] };
    assert.deepEqual(report(all, alive, { rows: 2 }), [
        'made: 900 bytes a region, 420 of them garbage', ' garbage     made  site  (made by)',
        '     300      300  makes b.js:2', '     100      100  other c.js:3']);
    assert.deepEqual(report(all, alive, { rows: 9, only: 'a.js' }).slice(2),
        ['      20      500  keeps a.js:1  (Map)']);
});

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { report, timeSites, times } from './region-garbage.mjs';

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

test('a load\'s time is by function, the waits and node\'s own left out', ()=>{
    const frame = (/** @type {string} */ functionName, url = '', lineNumber = 0)=>
        ({ functionName, url, lineNumber, scriptId: '0', columnNumber: 0 });
    const found = timeSites({ startTime: 0, endTime: 0, samples: [1, 2, 3, 2, 4],
        timeDeltas: [10, 20, 40, 5, 80], nodes: [{ id: 1, callFrame: frame('(idle)') },
            { id: 2, callFrame: frame('applyBuilt', 'file:///x/modules/cork/src/a.js', 6) },
            { id: 3, callFrame: frame('Instance') },
            { id: 4, callFrame: frame('post', 'node:inspector', 114) }] });
    assert.equal(found.total, 65);
    assert.deepEqual(times({ name: 'made', ...found }, { rows: 9 }), [
        'made: 65.0 us a region on the engine\'s thread', '    40.0  Instance',
        '    25.0  applyBuilt modules/cork/src/a.js:7']);
});

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOGETHER, faults } from './check-export-releases.mjs';

const lists = { old: ['Sleep'], undated: ['lstrlen'] };

test('every export is dated, old or undated, and in one of them alone', ()=>{
    const exported = new Set(['Sleep', 'lstrlen', 'GetTickCount64']);
    assert.deepEqual(faults('K', exported, lists, ['GetTickCount64']), []);
    assert.match(faults('K', new Set([...exported, 'NewThing']), lists, ['GetTickCount64'])
        .join(), /^K!NewThing: say which Windows brought it/);
    assert.match(faults('K', exported, lists, ['GetTickCount64', 'Sleep']).join(),
        /^K!Sleep: in old and exports-since\.js$/);
    assert.match(faults('K', new Set(['Sleep', 'GetTickCount64']), lists, ['GetTickCount64'])
        .join(), /^K!lstrlen: in undated, and not exported$/);
});

test('names that came together are there together or not at all', ()=>{
    const [group] = TOGETHER;
    const none = { old: [], undated: [] };
    assert.deepEqual(faults('K', new Set(group), none, group), []);
    assert.deepEqual(faults('K', new Set([group[0]]), none, [group[0]]),
        [`K: ${group.slice(1).join(', ')} came with ${group[0]} and is not there`]);
});

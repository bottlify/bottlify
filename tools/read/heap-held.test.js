/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { snapshotOf } from '../lib/heap-snapshot.fixture.mjs';
import { byKind, ownerTree, readSnapshot, topOwners } from './heap-held.mjs';

test('an object reached through two owners is retained by their common dominator', ()=>{
    const graph = readSnapshot(snapshotOf([
        ['synthetic', '', 0, [['shortcut', 'a', 1], ['shortcut', 'b', 2], ['weak', 'w', 5]]],
        ['object', 'Left', 10, [['property', 'shared', 3]]],
        ['object', 'Right', 20, [['property', 'shared', 3]]],
        ['object', 'Shared', 30, [['property', 'payload', 4]]],
        ['array', '', 1000, []],
        ['object', 'OnlyWeak', 7, []],
    ]));
    assert.deepEqual([...graph.dominator], [0, 0, 0, 0, 3, -1]);
    assert.equal(graph.retained[3], 1030);
    assert.equal(graph.retained[1], 10, 'Left alone frees only itself');
    assert.equal(graph.retained[0], 1060, 'a node held only weakly is in no owner');
    assert.equal(byKind(graph).get('object:Shared')?.bytes, 30);
    const tree = ownerTree(graph, 20);
    assert.match(tree[1], /shared: object:Shared/);
    assert.match(tree[2], /^ {4}0\.00 {6}payload: array/);
    assert.ok(!tree.some(line=>line.includes('Left')), 'under the threshold, left out');
    assert.deepEqual(topOwners(graph).get('object:Shared'), { bytes: 1030, count: 1 },
        'the roots hold Shared alone, with what it keeps');
});

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { byKind, ownerTree, readSnapshot, topOwners } from './heap-held.mjs';

/**
 * A snapshot in V8's layout: nodes as [type, name, id, self_size, edge_count],
 * edges as [type, name, to], `to` an index into the nodes' flat array.
 *
 * @param {[string, string, number, [string, string, number][]][]} list
 *     each node's type, name, size and its edges to nodes by position
 */
const snapshotOf = list=>{
    /** @type {string[]} */
    const strings = [];
    const string = (/** @type {string} */ text)=>{
        const at = strings.indexOf(text);
        return at >= 0 ? at : strings.push(text) - 1;
    };
    const nodeTypes = ['hidden', 'array', 'string', 'object', 'code', 'closure', 'synthetic'];
    const edgeTypes = ['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak'];
    /** @type {number[]} */
    const nodes = [];
    /** @type {number[]} */
    const edges = [];
    list.forEach(([type, name, size, out], id)=>{
        nodes.push(nodeTypes.indexOf(type), string(name), id, size, out.length);
        for (const [kind, label, to] of out)
        {
            edges.push(edgeTypes.indexOf(kind), string(label), to * 5);
        }
    });
    return {
        snapshot: { meta: {
            node_fields: ['type', 'name', 'id', 'self_size', 'edge_count'],
            node_types: [nodeTypes],
            edge_fields: ['type', 'name_or_index', 'to_node'],
            edge_types: [edgeTypes],
        } },
        nodes, edges, strings,
    };
};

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

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A snapshot in V8's layout: nodes as [type, name, id, self_size, edge_count],
 * edges as [type, name, to], `to` an index into the nodes' flat array.
 *
 * @param {[string, string, number, [string, string, number][]][]} list
 *     each node's type, name, size and its edges to nodes by position
 */
export const snapshotOf = list=>{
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

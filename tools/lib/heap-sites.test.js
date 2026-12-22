/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { heapSites, siteLines } from './heap-sites.mjs';

let ids = 0;
/**
 * A node of V8's sampling heap profile.
 * @param {string} functionName @param {string} url @param {number} line  from 1; 0 for a built-in
 * @param {number} selfSize @param {any[]} [children]
 */
const node = (functionName, url, line, selfSize, children = [])=>({ id: ++ids, selfSize, children,
    callFrame: { functionName, url, lineNumber: line - 1, columnNumber: 0 } });

/** The profile of `head`, a sample for each node that made anything. @param {any} head */
const profileOf = head=>{
    /** @type {any[]} */
    const samples = [];
    const walk = (/** @type {any} */ one)=>{
        if (one.selfSize > 0)
        {
            samples.push({ nodeId: one.id, size: one.selfSize, ordinal: samples.length });
        }
        one.children.forEach(walk);
    };
    walk(head);
    return { head, samples };
};

const FILE = 'http://127.0.0.1:8080/modules/core/src/a.js';

test('a built-in\'s bytes, and those a built-in it called made, are its JS caller\'s', ()=>{
    const { total, sites } = heapSites(profileOf(node('(root)', '', 0, 0, [
        node('ready', FILE, 10, 100, [
            node('filter', '', 0, 40, [node('slice', '', 0, 5)]),
            node('now', 'node:internal/perf/performance', 137, 16),
        ]),
    ])));
    assert.equal(total, 161);
    assert.equal(sites.length, 1);
    assert.equal(sites[0].site, 'ready modules/core/src/a.js:10');
    assert.equal(sites[0].bytes, 161);
    assert.equal(sites[0].samples, 4);
    assert.deepEqual(sites[0].via, [['filter', 40], ['now', 16], ['slice', 5]]);
});

test('one function reached from two callers is one site, its callers apart', ()=>{
    const { sites } = heapSites(profileOf(node('(root)', '', 0, 0, [
        node('one', FILE, 1, 0, [node('make', FILE, 20, 30)]),
        node('two', FILE, 5, 0, [node('forEach', '', 0, 0, [node('make', FILE, 20, 50)])]),
    ])));
    assert.deepEqual(sites.map(({ site, bytes })=>[site, bytes]),
        [['make modules/core/src/a.js:20', 80]]);
    assert.deepEqual(sites[0].callers,
        [['two modules/core/src/a.js:5', 50], ['one modules/core/src/a.js:1', 30]]);
});

test('what no JS function reached is said so, not given to one', ()=>{
    const { sites } = heapSites(profileOf(node('(root)', '', 0, 0, [
        node('(V8 API)', '', 0, 64)])));
    assert.equal(sites[0].site, '(no JS caller)');
    assert.deepEqual(sites[0].via, [['(V8 API)', 64]]);
});

test('a window is what the later profile holds past the earlier', ()=>{
    const head = node('(root)', '', 0, 0, [node('step', FILE, 7, 100), node('once', FILE, 9, 50)]);
    const later = structuredClone(head);
    later.children[0].selfSize = 260;
    const { total, sites } = heapSites(profileOf(later), profileOf(head));
    assert.equal(total, 160);
    assert.deepEqual(sites.map(({ site, bytes })=>[site, bytes]),
        [['step modules/core/src/a.js:7', 160]]);
});

test('bytes a second and a frame come from the window, and are not measured without one', ()=>{
    const found = heapSites(profileOf(node('(root)', '', 0, 0, [node('step', FILE, 7, 4096)])));
    const measured = siteLines(found, { seconds: 2, frames: 4 }).join('\n');
    assert.match(measured, /4096 bytes, 2048 a second, 1024 a frame/);
    assert.match(measured, /100\.0% +1024 +1 +step modules\/core\/src\/a\.js:7/);
    const unknown = siteLines(found, {}).join('\n');
    assert.match(unknown, /a second not measured.*a frame not measured/);
    // No frame was presented in the window: a division by it says nothing.
    assert.match(siteLines(found, { seconds: 2, frames: 0 }).join('\n'), /a frame not measured/);
});

test('a profile that is not one is an error, and one without a sample says so, not zero', ()=>{
    assert.throws(()=>heapSites({ nodes: [], samples: [] }), /not a sampling heap profile/);
    assert.deepEqual(siteLines(heapSites(profileOf(node('(root)', '', 0, 0))), { seconds: 1 }),
        ['not measured: no allocation was sampled']);
});

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * check-machine-buffer.mjs's reading of one file: which calls and constructors
 * are a site that makes memory, which are not; and how the counts are held to
 * the baseline and the allowed list. The sweep over core and cork is the check
 * itself (`npm run check:boundaries`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, sites } from './check-machine-buffer.mjs';

test('a shared buffer, a wasm memory and a maker of Cellar are sites', ()=>{
    const code = [
        "import { createRingMemory, createLinkMemory as link } from '@bottlify/cellar';",
        'const word = new Int32Array(new SharedArrayBuffer(4));',
        'const memory = new WebAssembly.Memory({ initial: 1, shared: true });',
        'const ring = createRingMemory(1 << 20);',
        'const made = link({ capacity: 64 });',
        "const owned = ownedBuffer({ layer: 'x', purpose: 'y' }, 8, { shared: true });",
        'const table = openTable(createTableMemory({ rows: 1 }));',
    ].join('\n');
    assert.deepEqual(sites(code), {
        'new SharedArrayBuffer': 1, 'new WebAssembly.Memory': 1, 'createRingMemory()': 1,
        'createLinkMemory()': 1, 'ownedBuffer()': 1, 'createTableMemory()': 1,
    });
});

test('a buffer made to grow is a site, whoever makes it', ()=>{
    assert.deepEqual(sites('new ArrayBuffer(16, { maxByteLength: 64 });'), { maxByteLength: 1 });
    assert.deepEqual(sites('// maxByteLength'), {});
});

test('an ArrayBuffer is a site unless it is a small constant or a DataView\'s body', ()=>{
    const code = [
        'const a = new ArrayBuffer(8);',
        'const b = new ArrayBuffer(1 << 16);',
        'const c = new ArrayBuffer(4 * 4 * 256);',
        'const d = new DataView(new ArrayBuffer(size));',
        'const e = new ArrayBuffer(length);',
        'const f = new ArrayBuffer(Math.max(256, count * 4));',
        'const g = new ArrayBuffer(4 << 20);',
        'const h = new ArrayBuffer(16, { maxByteLength: 1 << 30 });',
    ].join('\n');
    assert.deepEqual(sites(code), { 'new ArrayBuffer(n)': 3, maxByteLength: 1 });
});

test('a definition of the name, a comment, a string and an import are not a site', ()=>{
    const code = [
        "import { createRingMemory } from './ring.js';",
        "export { createJournalMemory } from '@bottlify/cellar';",
        'function openKeeper(given){ return given; }',
        'const kept = openKeeper(port);',
        '// new SharedArrayBuffer(4)',
        "const said = 'createLinkMemory(1)';",
        'const client = openKeeperClient(link);',
        'memory.sharedBuffer(1);',
    ].join('\n');
    assert.deepEqual(sites(code), {});
});

test('an arena is a site; a maker handed a memory places its words in it and is none', ()=>{
    const code = [
        'const memory = createArena({ most: 65536 });',
        'const a = createAccountMemory({ limit: 1, kinds: { x: 1 }, memory });',
        'const b = createAccountMemory({ memory: other, limit: 1, kinds: { y: 1 } });',
        'const c = createAccountMemory({ limit: 1, kinds: { z: 1 } });',
    ].join('\n');
    assert.deepEqual(sites(code), { 'createArena()': 1, 'createAccountMemory()': 1 });
});

test('a new site fails, a baselined one passes, a grown count fails, a smaller one is stale', ()=>{
    const baseline = { 'a.js': { 'new SharedArrayBuffer': { count: 2, reason: 'a signal' } } };
    assert.deepEqual(compare({ 'a.js': { 'new SharedArrayBuffer': 2 } }, baseline, {}),
        { added: [], stale: [] });
    assert.deepEqual(compare({ 'a.js': { 'new SharedArrayBuffer': 3 } }, baseline, {}),
        { added: ['a.js: new SharedArrayBuffer (3, the baseline 2)'], stale: [] });
    assert.deepEqual(compare({ 'a.js': { 'new SharedArrayBuffer': 2 },
        'b.js': { 'createRingMemory()': 1 } }, baseline, {}),
    { added: ['b.js: createRingMemory() (1, the baseline 0)'], stale: [] });
    assert.deepEqual(compare({ 'a.js': { 'new SharedArrayBuffer': 1 } }, baseline, {}),
        { added: [], stale: ['a.js: new SharedArrayBuffer (1, the baseline 2)'] });
});

test('what is allowed for good is a ceiling beside the baseline, not a count to shrink', ()=>{
    const allowed = { 'm.js': { 'new WebAssembly.Memory': 1 } };
    assert.deepEqual(compare({ 'm.js': { 'new WebAssembly.Memory': 1 } }, {}, allowed),
        { added: [], stale: [] });
    assert.deepEqual(compare({}, {}, allowed), { added: [], stale: [] });
    assert.deepEqual(compare({ 'm.js': { 'new WebAssembly.Memory': 2 } }, {}, allowed),
        { added: ['m.js: new WebAssembly.Memory (2, the baseline 0, allowed 1)'], stale: [] });
});

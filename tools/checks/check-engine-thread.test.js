/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, reached } from './check-engine-thread.mjs';

const GRAPH = /** @type {Record<string, string[]>} */ ({
    'host/engine.worker.js': ['app.js'], 'app.js': ['layers/log/module.js', 'process/host.js'],
    'process/host.js': ['layers/win32/module.js'],
    'layers/win32/module.js': ['layers/win32/user32.js', 'app.js'] });
const from = reached('host/engine.worker.js', path=>GRAPH[path] ?? []);

test('a layer that comes back is named by the imports that brought it', ()=>{
    const { added, gone } = compare(from, ['layers/log/module.js']);
    assert.deepEqual(added, [
        'host/engine.worker.js > app.js > process/host.js > layers/win32/module.js',
        'host/engine.worker.js > app.js > process/host.js > layers/win32/module.js'
            + ' > layers/win32/user32.js']);
    assert.deepEqual(gone, []);
});

test('one gone is asked off the list, and the same list says nothing', ()=>{
    const all = ['layers/log/module.js', 'layers/win32/module.js', 'layers/win32/user32.js'];
    assert.deepEqual(compare(from, [...all, 'layers/audio/module.js']).gone,
        ['layers/audio/module.js']);
    const { added, gone, now } = compare(from, all);
    assert.deepEqual([added, gone, now], [[], [], all]);
});

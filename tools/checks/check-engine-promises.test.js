/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { enginePromises } from './check-engine-promises.mjs';

test('a wasm module\'s promise is told by its line, and whether the loop is turned for it', ()=>{
    assert.deepEqual(enginePromises([
        'await WebAssembly.compile(bytes);',
        'await turning(WebAssembly.compile(bytes));',
        'await turning(',
        '    WebAssembly.compileStreaming(response));',
        'returning(WebAssembly.instantiate(module, imports));',
        'new WebAssembly.Module(bytes);',
    ].join('\n')), [
        { line: 1, turned: false },
        { line: 2, turned: true },
        { line: 4, turned: true },
        { line: 5, turned: false },
    ]);
});

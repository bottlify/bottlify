/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { compileHere } from './translator.worker.js';

test('a module the worker cannot compile is answered with the engine\'s reason', ()=>{
    const answer = compileHere(new Uint8Array([0, 0x61, 0x73, 0x6d, 9, 0, 0, 0]));
    assert.equal(answer.compiled, null);
    assert.match(String(answer.compileError), /CompileError/);
});

test('a module the worker compiles travels with no reason', ()=>{
    const answer = compileHere(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    assert.ok(answer.compiled instanceof WebAssembly.Module);
    assert.equal(answer.compileError, undefined);
});

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wasmCallers } from './check-wasm-callers.mjs';

test('a call of the wasm in a shared function is found, and in a run\'s own is not', ()=>{
    assert.deepEqual(wasmCallers(`
        export function play(wasm, at){ return wasm.play(at); }
        const draw = (run, at)=>run.exports.draw(at);
        class Device { issue(at){ return this.wasm.issue(at); } }
        export function createDevice(wasm){
            wasm.init();
            return { issue: at=>wasm.issue(at) };
        }
        function openRoot(wasm){ function flush(){ wasm.submit(); } return flush; }`),
    { calls: 6, shared: [{ name: 'play', line: 2 }, { name: 'draw', line: 3 },
        { name: 'issue', line: 4 }] });
});

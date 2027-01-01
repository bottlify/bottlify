/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * live-modules' readings agree with one another on a short run: a phase's reading before
 * the collection counts every module the one after it does (translation left pending once
 * published between them), and the peaks are at least every phase's end.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { runOnce } from './live-modules.mjs';

setFlagsFromString('--expose-gc');
globalThis.gc ??= runInNewContext('gc');

const { Module, compile } = WebAssembly;

for (const [bits, executors] of /** @type {const} */ ([[32, 1], [64, 2]]))
{
    test(`a phase's readings count the same modules and the peaks hold every phase's end,`
        + ` ${bits}-bit, ${executors} executor(s)`, async()=>{
        // Long enough for the load to come back to its functions: code hot in one slice alone is
        // not translated, and a load five times shorter is over in one or two.
        const { rows, peak, compiled } = await runOnce(bits, executors, { scale: 0.01 });
        assert.equal(WebAssembly.Module, Module);
        assert.equal(WebAssembly.compile, compile);
        assert.ok(compiled.functions > 0 && compiled.modules > 0);
        /** @param {any[]} per @param {string} key */
        const sum = (per, key)=>per.reduce((all, one)=>all + one[key], 0);
        for (const { phase, executors: per } of rows)
        {
            for (const one of per)
            {
                assert.ok(one.aliveBefore >= one.alive, `${phase}: ${one.aliveBefore} alive`
                    + ` before the collection, ${one.alive} after`);
                assert.ok(one.alive >= one.held, `${phase}: what is held is alive`);
            }
            assert.ok(peak.aliveBefore >= sum(per, 'aliveBefore'), `${phase}: the peak alive`);
            assert.ok(peak.published >= sum(per, 'published'), `${phase}: the peak published`);
            assert.ok(peak.held >= sum(per, 'held'), `${phase}: the peak held`);
        }
        assert.ok(rows[0].executors[0].published > 1000, 'the load phase is published');
    });
}

test('the published peak includes regions evicted before a phase ends', async()=>{
    const { rows, peak } = await runOnce(32, 2, { scale: 0.005 });
    const ends = rows.map(row=>row.executors[0].published + row.executors[1].published);
    assert.ok(peak.published > Math.max(...ends),
        `peak ${peak.published}, largest phase end ${Math.max(...ends)}`);
});

// Fail during setup, after the hooks are in place.
const settings = {
    get coldMs(){
        throw new Error('invalid settings');
    },
};

test('a failed measurement restores both WebAssembly APIs', async()=>{
    await assert.rejects(runOnce(32, 1, { settings }), /invalid settings/);
    assert.equal(WebAssembly.Module, Module);
    assert.equal(WebAssembly.compile, compile);
});

test('the compilation counter passes options through to the engine', async()=>{
    const empty = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    const options = {
        get builtins(){
            throw new Error('compile options reached the engine');
        },
    };
    await Promise.all([
        assert.rejects(runOnce(32, 1, { settings }), /invalid settings/),
        assert.rejects(/** @type {any} */ (WebAssembly).compile(empty, options), /compile options reached/),
    ]);
});

test('two measurements cannot count each other\'s compilations', async()=>{
    await Promise.all([
        assert.rejects(runOnce(32, 1, { settings }), /invalid settings/),
        assert.rejects(runOnce(32, 1, { settings }), /already running/),
    ]);
});

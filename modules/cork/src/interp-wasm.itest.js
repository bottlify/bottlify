/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The hardware corpus on the interpreter tier in wasm: each case runs on the
 * tier over cork's own layout, the JavaScript interpreter taking every
 * instruction the tier leaves, as the cork host runs them, the tier `precise`
 * as the corpus is judged (`testing/x86-corpus.js` says how).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wasmTier } from './testing/corpus-tiers.js';
import { judgeAll, loadX86Corpus } from './testing/x86-corpus.js';

const ONLY = new RegExp(process.env.CORPUS_ONLY ?? '', 'i');

for (const corpus of /** @type {const} */ (['x86-corpus', 'x86-floats']))
{
    test(`the wasm tier leaves what the processor left, on every case of ${corpus}`, ()=>{
        const cases = loadX86Corpus(corpus).filter(one=>ONLY.test(one.name));
        const { run, counts } = wasmTier();
        const started = Date.now();
        const result = judgeAll(cases, 'wasm', run, corpus === 'x86-corpus' ? undefined : []);
        const { byTier, byJs } = counts;
        console.log(`wasm tier: ${result.summary}; ${byTier} instructions on the tier, ${byJs} left`
        + ` to the JavaScript tier, ${((Date.now() - started) / 1000).toFixed(1)} s`);
        assert.deepEqual(result.stale, [], 'listed as known failures, and passing');
        assert.equal(result.failures.length, 0,
            `${result.failures.length} diverged:\n${result.failures.slice(0, 40).join('\n')}`);
        assert.ok(result.judged > 0);
        assert.ok(byTier > byJs, 'the tier ran most of the corpus');
    });
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interpreter in Rust (`emit-rust/run.rs`), the product's, beside the one in C
 * (`interp-wasm.c`) it took the place of: whole programs leave the same over both, in either
 * memory. What a form does is held to the JavaScript interpreters and to a processor's answers by
 * the suites of `interp-wasm*`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SOURCE_SHA256 as C } from './interp-wasm.bytes.js';
import { SOURCE_SHA256 as C_LONG } from './interp-wasm64.bytes.js';
import { SOURCE_SHA256 as C_SPACE } from './interp-wasm-space.bytes.js';
import { SOURCE_SHA256 as C_M64 } from './interp-wasm-m64.bytes.js';
import { SOURCE_SHA256 as C_SPACE_M64 } from './interp-wasm-space-m64.bytes.js';
import { SOURCE_SHA256 as RUST } from './interp-run.bytes.js';

const run = promisify(execFile);
// Line ends as the repository keeps them.
const SOURCE = readFileSync(new URL('./interp-wasm.c', import.meta.url), 'utf8')
    .replaceAll('\r\n', '\n');

test('the interpreter in C is built from the source beside it', ()=>{
    const digest = createHash('sha256').update(SOURCE).digest('hex');
    for (const built of [C, C_LONG, C_SPACE, C_M64, C_SPACE_M64])
    {
        assert.equal(digest, built, 'interp-wasm.c changed: run scripts/build-interp-wasm.mjs');
    }
});

for (const { bits, memory } of [{ bits: 32, memory: [] }, { bits: 64, memory: [] },
    { bits: 32, memory: ['--memory64'] }, { bits: 64, memory: ['--memory64'] }])
{
    test(`whole programs of ${bits} bits leave what they leave over the one in C`
        + (memory.length === 0 ? '' : ', in a memory64'), async t=>{
        const program = [fileURLToPath(new URL('../bench/interpreter/run.mjs', import.meta.url)),
            '--json', '--repeats', '0', '--bits', String(bits), ...memory];
        const preload = ['--import',
            new URL('./testing/c-builds.preload.js', import.meta.url).href];
        const [rust, c] = (await Promise.all([program, [...preload, ...program]]
            .map(args=>run(process.execPath, args, { maxBuffer: 1 << 26 }))))
            .map(({ stdout })=>/** @type {{ file: string, build: string, retired: number,
                left: number, state: string }[]} */ (JSON.parse(stdout)));
        const seen = (/** @type {typeof c} */ all)=>all.map(({ file, retired, state })=>
            `${file}: ${retired} instructions, ${state}`);
        assert.deepEqual([rust[0].build, c[0].build], [RUST, C], 'each ran what it was to');
        assert.deepEqual(seen(rust), seen(c));
        assert.deepEqual(rust.filter(({ left })=>left > 0), [], 'none of them left to JavaScript');
        assert.ok(c.length >= 18, `${c.length} programs`);
        t.diagnostic(`${c.length} programs`);
    });
}

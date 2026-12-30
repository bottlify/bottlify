/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the interpreter in Rust (`emit-rust/run.rs`), while the product runs the one in C:
 * the suites that hold the one in C to the JavaScript interpreters and to a processor's answers,
 * run over the one in Rust (`testing/rust-builds.preload.js`), and whole programs, over both.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { digestOf } from '../scripts/build-emit-rust.mjs';
import { SOURCE_SHA256 as OF_THE_C } from './interp-wasm.bytes.js';
import { SOURCE_SHA256 as NARROW } from './interp-run.bytes.js';
import { SOURCE_SHA256 as LONG } from './interp-run64.bytes.js';
import { SOURCE_SHA256 as NARROW_M64 } from './interp-run-m64.bytes.js';
import { SOURCE_SHA256 as LONG_M64 } from './interp-run64-m64.bytes.js';

const run = promisify(execFile);
/** @param {string} name */
const pathOf = name=>fileURLToPath(new URL(name, import.meta.url));
/** @param {string} name */
const loaded = name=>['--import', new URL(name, import.meta.url).href];
const PRELOADS = [...loaded('./testing/rust-builds.preload.js'),
    ...loaded('./testing/workspace.preload.js')];

/** The C's own. */
const OF_C = 'the module is built from the source beside it';
/** By suite, how many tests it has to pass at the least. */
const SUITES = /** @type {const} */ ([
    ['interp-wasm.test.js', 18], ['interp-wasm-float.test.js', 33],
    ['interp-wasm-forms.test.js', 4], ['interp-wasm-locked.test.js', 12],
    ['interp-wasm64.test.js', 13], ['interp-wasm-space.itest.js', 10],
    ['interp-wasm.itest.js', 2], ['interp-grown.test.js', 2], ['nan-bits.test.js', 6],
    ['emit/frames.itest.js', 80], ['emit/page-fault.test.js', 16],
]);

test('the interpreter is built from the sources beside it', ()=>{
    assert.deepEqual([NARROW, LONG, NARROW_M64, LONG_M64], Array(4).fill(digestOf()),
        'emit-rust/ changed: run build-emit-rust.mjs');
});

for (const [suite, least] of SUITES)
{
    test(`over the interpreter in Rust: ${suite}`, async t=>{
        const env = { ...process.env };
        // Else the runner in it answers to this one, in its own protocol.
        delete env.NODE_TEST_CONTEXT;
        const args = [...PRELOADS, '--test', '--test-reporter=tap',
            `--test-skip-pattern=${OF_C}`, pathOf(suite)];
        const { stdout } = await run(process.execPath, args,
            { env, maxBuffer: 1 << 26 }).catch(error=>{
            throw new Error(`${suite}:\n${error.stdout.slice(-6000)}`);
        });
        const passed = Number(/^# pass (\d+)$/m.exec(stdout)?.[1]);
        t.diagnostic(`${passed} passed`);
        assert.ok(passed >= least, `${passed} passed of the ${least} it has: ${stdout}`);
    });
}

for (const { bits, memory, rustBuild, cBuild } of [
    { bits: 32, memory: [], rustBuild: NARROW, cBuild: OF_THE_C },
    { bits: 64, memory: [], rustBuild: LONG, cBuild: OF_THE_C },
    { bits: 32, memory: ['--memory64'], rustBuild: NARROW_M64, cBuild: OF_THE_C },
    { bits: 64, memory: ['--memory64'], rustBuild: LONG_M64, cBuild: OF_THE_C },
])
{
    test(`whole programs of ${bits} bits leave what they leave over the one in C`
        + (memory.length === 0 ? '' : ', in a memory64'), async t=>{
        const program = [fileURLToPath(new URL('../bench/interpreter/run.mjs', import.meta.url)),
            '--json', '--repeats', '0', '--bits', String(bits), ...memory];
        const [rust, c] = (await Promise.all([[...PRELOADS, ...program], program]
            .map(args=>run(process.execPath, args, { maxBuffer: 1 << 26 }))))
            .map(({ stdout })=>/** @type {{ file: string, build: string, retired: number,
                left: number, state: string }[]} */ (JSON.parse(stdout)));
        const seen = (/** @type {typeof c} */ all)=>all.map(({ file, retired, state })=>
            `${file}: ${retired} instructions, ${state}`);
        // The suites above are loaded by the same preloads, so this says what they ran over too.
        assert.deepEqual([rust[0].build, c[0].build], [rustBuild, cBuild]);
        assert.deepEqual(seen(rust), seen(c));
        assert.ok(c.length >= 18, `${c.length} programs`);
        assert.deepEqual(rust.filter(({ left })=>left > 0), [], 'none of them left to JavaScript');
        t.diagnostic(`${c.length} programs`);
    });
}

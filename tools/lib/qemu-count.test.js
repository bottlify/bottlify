/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formRegion } from '../../modules/cork/src/region.js';
import { emitBatch } from '../../modules/cork/src/runtime/emit-built.js';
import { ownLayout } from '../../modules/cork/src/runtime/layout.js';
import { placeTestWorkspace } from '../../modules/cork/src/testing/workspace.fixture.js';
import { guestCode, kindOfName, linesOf, namedCounts, namedMisses, work } from './qemu-count.mjs';

test('what V8 lists of a region, of a wasm function beside it, of our JavaScript and of its own'
    + ' builtins is each told as its kind', async()=>{
    await placeTestWorkspace();
    const dir = mkdtempSync(join(tmpdir(), 'qemu-count-test-'));
    try
    {
        // A region in a batch as a run emits it, compiled by both of V8's compilers, and a
        // function of ours. L: add eax, ebx; dec ebx; jnz L; ret
        const code = [0x01, 0xd8, 0x4b, 0x75, 0xfb, 0xc3];
        const region = formRegion(at=>code[at - 0x401e80] ?? 0xf4, 0x401e80);
        const batch = emitBatch([{ region, entryTop: 0 }], ownLayout({ ramSize: 16 << 20 }),
            { simd: true, tailCalls: true }, { hash: true });
        writeFileSync(join(dir, 'region.wasm'), batch.module);
        writeFileSync(join(dir, 'ours.mjs'), 'import { readFileSync } from \'node:fs\';\n'
            + 'export function ofOurs(n){ let sum = 0; for (let i = 0; i < n; i++)'
            + ' { sum = sum * 31 + i | 0; } return sum; }\n'
            + 'new WebAssembly.Module(readFileSync(process.argv[2]));\n'
            + 'console.log(ofOurs(1e6));\n');
        /** @type {Set<string>} */
        const told = new Set();
        for (const tier of ['--liftoff-only', '--no-liftoff'])
        {
            execFileSync(process.execPath, ['--perf-basic-prof', `--perf-basic-prof-path=${dir}`,
                '--no-wasm-lazy-compilation', tier, join(dir, 'ours.mjs'),
                join(dir, 'region.wasm')]);
        }
        for (const list of readdirSync(dir).filter(name=>name.endsWith('.map')))
        {
            for (const line of readFileSync(join(dir, list), 'latin1').split('\n'))
            {
                const name = line.split(' ').slice(2).join(' ');
                const of = /r00401e80/.test(name) ? 'region' : /ofOurs/.test(name) ? 'ours'
                    : /^Builtin:LoadIC$/.test(name) ? 'LoadIC' : null;
                if (of !== null)
                {
                    told.add(`${of} ${kindOfName(name)}`);
                }
            }
        }
        assert.deepEqual([...told].sort(), ['LoadIC builtins', 'ours js', 'region baseline',
            'region optimised']);
        assert.equal(kindOfName('JS:runInteger-20-turbofan'), 'helpers');
        assert.equal(kindOfName('JS:wasm-function[7]-7-liftoff'), 'helpers');
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

/** @param {string[]} lines */
const file = (...lines)=>lines;
const LISTED = file('1000 100 JS:r00401e80-22-liftoff', '1100 80 JS:r00401e80-22-turbofan',
    '1200 80 JS:r00401e80-copies-23-turbofan', '2000 40 JS:*emit file:///cork/src/emit/region.js:1:1',
    '3000 10 Builtin:LoadIC');

test('counts by address land in the kind listed there, mark by mark, and what is listed nowhere'
    + ' is the rest', ()=>{
    const [first, last] = namedCounts(file('0 1000 5 5', '0 2010 7 7', 'end 0', '1 1000 45 5',
        '1 10ff 3 3', '1 1100 60 4', '1 1210 40 4', '1 2010 63 7', '1 2040 2 2', '1 2050 9 1',
        '1 3000 11 11', '1 9000 12 3', 'end 1'), LISTED, 2);
    assert.deepEqual(first, { optimised: 0, baseline: 5, helpers: 0, js: 7, builtins: 0,
        compile: 0, gc: 0, other: 0, unlisted: 0 });
    assert.deepEqual(last, { optimised: 100, baseline: 53, helpers: 9, js: 70, builtins: 11,
        compile: 0, gc: 0, other: 14, unlisted: 14 });
    assert.throws(()=>guestCode(last), /not measured: 14 instructions/);
    assert.equal(guestCode({ ...last, unlisted: 0 }), 153);
    assert.throws(()=>guestCode(first.baseline ? { ...first, baseline: 0 } : first),
        /not measured: no translated code/);
    assert.equal(work({ ...last, compile: 1000 }), 257);
});

test('the helpers are told by name up to each mark, a jump V8 lists nowhere as one', ()=>{
    /** @type {Map<string, number[]>} */
    const helpers = new Map();
    const listed = file('1000 100 JS:r00401e80-22-liftoff',
        '2000 40 JS:wasm-function[7]-7-turbofan', '3000 40 JS:wasm-function[7]-7-liftoff',
        '4000 40 JS:runInteger-20-turbofan');
    const [, last] = namedCounts(file('0 2010 6 3', '0 4000 8 8', 'end 0', '1 3000 4 4',
        '1 1200 2 1', '1 1000 9 9', 'end 1'), listed, 2, helpers);
    assert.deepEqual([...helpers], [['wasm-function[7]', [6, 10]], ['runInteger', [8, 8]],
        ['jump table', [0, 2]]]);
    assert.equal(last.helpers, 20, 'all of them together');
});

test('code is found under what was listed inside it and let go', ()=>{
    // Six pieces listed once within a function that lies there now, and end before the block.
    const [only] = namedCounts(file('0 1090 6 6', 'end 0'), file('1000 100 JS:r00401e80-22-liftoff',
        ...Array.from({ length: 6 }, (_, k)=>`10${k + 1}0 8 JS:~old${k} file:///a.js:1:1`)), 1);
    assert.equal(only.baseline, 6);
});

test('a file of the plugin\'s that is cut short or of another version is no count', ()=>{
    for (const [counted, marks] of /** @type {[string[], number][]} */ ([
        [file('0 1000 5', 'end 0'), 1], [file('0 1000 5 5'), 1],
        [file('0 1000 5 5', 'end 0', '1 1000 5 5'), 2], [[], 1], [[''], 1]]))
    {
        assert.throws(()=>namedCounts(counted, LISTED, marks), /not measured/);
    }
});

test('a file is read by its lines whole, wherever its pieces are cut', ()=>{
    const dir = mkdtempSync(join(tmpdir(), 'qemu-count-test-'));
    try
    {
        const path = join(dir, 'lines');
        // Over two pieces of a megabyte, no line's length dividing one.
        const lines = Array.from({ length: 300_000 }, (_, k)=>`${k} ${'x'.repeat(k % 7)}`);
        for (const end of ['\n', ''])
        {
            writeFileSync(path, lines.join('\n') + end);
            assert.deepEqual([...linesOf(path)], lines);
        }
        writeFileSync(path, '');
        assert.deepEqual([...linesOf(path)], []);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('code V8\'s second compiler made in place is listed once the modules are made again', ()=>{
    const dir = mkdtempSync(join(tmpdir(), 'qemu-count-test-'));
    try
    {
        writeFileSync(join(dir, 'loop.mjs'), `import { keepModules } from ${
            JSON.stringify(new URL('./qemu-count.mjs', import.meta.url).href)};
            const list = keepModules();
            // f(n): a loop of n turns, adding them up
            const bytes = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 6, 1, 0x60, 1,
                0x7f, 1, 0x7f, 3, 2, 1, 0, 7, 5, 1, 1, 0x66, 0, 0, 0x0a, 0x1b, 1, 0x19, 1, 1,
                0x7f, 3, 0x40,
                0x20, 1, 0x20, 0, 0x6a, 0x21, 1, 0x20, 0, 0x41, 1, 0x6b, 0x22, 0, 0x0d, 0, 0x0b,
                0x20, 1, 0x0b]);
            const { f } = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
            for (let k = 0; k < 200; k++)
            {
                f(1e6);
            }
            if (process.argv[2] === 'list')
            {
                list();
            }`);
        const optimised = (/** @type {string[]} */ args)=>{
            const maps = mkdtempSync(join(dir, 'maps-'));
            execFileSync(process.execPath, ['--single-threaded', '--predictable',
                '--wasm-sync-tier-up', '--perf-basic-prof', `--perf-basic-prof-path=${maps}`,
                join(dir, 'loop.mjs'), ...args]);
            return /wasm-function\[0\]-0-turbofan/.test(readFileSync(join(maps,
                /** @type {string} */ (readdirSync(maps)[0])), 'latin1'));
        };
        assert.equal(optimised([]), false, 'V8 lists it by itself now: keepModules can go');
        assert.equal(optimised(['list']), true);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('misses the plugin models are told by kind and mark, with the lines the code lies in', ()=>{
    // Two regions' blocks, the second over the end of a line, and a compiler's by its symbol.
    const list = ['1000 80 r:r00401e80-0-turbofan', '2000 40 LazyCompile:*ours'];
    const model = ['0 1000 40 9 - 1 1 0 2 5 3 1', '0 1050 20 1 - 1 0 0 0 0 0 0',
        '0 9000 10 4 compile 7 0 0 0 0 0 0', 'end 0', '1 2000 8 1 - 0 0 0 0 0 0 1', 'end 1'];
    const kinds = new Map(list.map(line=>[line, kindOfName(line.split(' ')[2])]));
    assert.deepEqual([...kinds.values()], ['optimised', 'js']);
    const [first, second] = namedMisses(model, list, 2);
    assert.deepEqual(first.optimised, { whole: 128, touched: 128, hot: 64, code1: 2, code2: 1,
        codePage: 0, target: 2, data1: 5, data2: 3, dataPage: 1 });
    assert.equal(first.compile.code1, 7);
    assert.deepEqual([second.optimised.touched, second.js.touched, second.js.dataPage], [0, 64, 1]);
    assert.throws(()=>namedMisses(model.slice(0, 4), list, 2), /not measured: the model wrote 1/);
    assert.throws(()=>namedMisses(['0 1000 40 9 - 1 1'], list, 1), /not measured: the plugin/);
});

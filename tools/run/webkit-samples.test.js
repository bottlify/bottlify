/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSampler, counted, firstRun, readSamples, whatOf } from './webkit-samples.mjs';

const REGION = 'js> WasmOMG: .wasm-function[r03ee1000]';

test('a sample is told by the nearest code of ours, with what the engine did under it', ()=>{
    assert.deepEqual(whatOf(['findImpl (PropertyTable.h:1)', 'js> InlineCache: get_by_id_slow',
        'js> DFG: runSlice#AUOlqD', 'js> Baseline: run#AxwkqL']),
    { kind: 'our JavaScript', ours: 'runSlice#AUOlqD',
        below: ['InlineCache: get_by_id_slow', 'findImpl (PropertyTable.h:1)'] });
    assert.equal(whatOf([REGION, 'js> FTL: run#CA6L20']).kind, 'translated code, OMG');
    assert.equal(whatOf(['js> WasmBBQ: interp-wasm.wasm.wasm-function[runInteger]']).kind,
        'the interpreter');
    assert.equal(whatOf(['js> WasmBBQ: .wasm-function[r00453c34-copies]']).kind,
        'other wasm: .wasm-function[r*-copies]');
    assert.equal(whatOf(['futex_wait']).kind, 'the engine alone');
    assert.equal(whatOf(['js> FTL: #DF1Vtz']).ours, '(no name)#DF1Vtz');
});

test('entering wasm is its own stub, not the wasm and not a lookup', ()=>{
    assert.deepEqual(whatOf(['js> WasmThunk: JSToWasm', 'js> FTL: run#CA6L20']),
        { kind: 'our JavaScript', ours: 'run#CA6L20', below: ['WasmThunk: JSToWasm'] });
});

test('a library\'s start is the first run of its translated code', ()=>{
    const samples = [['js> FTL: r03ee1000#AAAAAA'], ['js> WasmBBQ: .wasm-function[r00401000]'],
        [REGION], [REGION]].map((names, ns)=>({ ns, thread: 1, names }));
    assert.equal(firstRun(samples, 0x3ee0000, 0x4300000), 2);
    assert.equal(firstRun(samples, 0x5000000, 0x6000000), undefined);
    assert.deepEqual(counted(samples, one=>String(one.names.length)), [['1', 4]]);
});

test('the layer keeps the stack of a thread that runs, and none of one that waits',
    { skip: process.platform !== 'linux' || process.arch !== 'x64' }, ()=>{
        const directory = mkdtempSync(join(tmpdir(), 'samples-'));
        try
        {
            const layer = buildSampler(directory);
            const samplesOf = (/** @type {string} */ body)=>{
                execFileSync(process.execPath, ['-e', body], { env: { ...process.env,
                    LD_PRELOAD: layer, STACK_SAMPLES: directory, STACK_SAMPLES_A_SECOND: '100' } });
                const [file] = readdirSync(directory).filter(name=>name.startsWith('samples-'));
                const read = readSamples(readFileSync(join(directory, file)));
                rmSync(join(directory, file));
                return { every: read.every, main: counted(read.samples, one=>String(one.thread)),
                    deep: read.samples.some(({ at })=>at.length > 3) };
            };
            const busy = samplesOf('const end = Date.now() + 1000; while (Date.now() < end);');
            assert.equal(busy.every, 10);
            assert.ok(busy.main[0][1] > 40, `${busy.main[0][1]} of some 100`);
            assert.ok(busy.deep, 'callers are kept too');
            const asleep = samplesOf(
                'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);');
            assert.ok((asleep.main[0]?.[1] ?? 0) < 25, `${asleep.main[0]?.[1]} while it waited`);
        }
        finally
        {
            rmSync(directory, { recursive: true, force: true });
        }
    });

test('a file that is not the layer\'s is refused, not read as nothing', ()=>{
    assert.throws(()=>readSamples(Buffer.alloc(0)), /no samples/);
});

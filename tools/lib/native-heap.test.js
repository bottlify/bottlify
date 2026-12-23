/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fetchNativeHeap, nameNativeHeap, nativeHeapLines } from './native-heap.mjs';

const MB = 1 << 20;

test('frames are named from a breakpad .sym and charged past the allocator', async()=>{
    const dir = mkdtempSync(join(tmpdir(), 'native-heap-'));
    try
    {
        mkdirSync(join(dir, 'Lib', 'UUID1'), { recursive: true });
        writeFileSync(join(dir, 'Lib', 'UUID1', 'Lib.sym'), [
            'MODULE mac arm64 UUID1 Lib',
            'FUNC 100 20 0 malloc',
            'FUNC m 200 40 0 blink::ArrayBufferAllocator::Allocate(unsigned long)',
            'FUNC 300 10 0 dawn::wire::client::Buffer::Create()',
            'PUBLIC 400 0 v8::Something',
        ].join('\n'));
        const raw = { profile: {
            modules: [{ name: 'Lib', uuid: 'UUID1', baseAddress: '0x10000', size: 0x1000 }],
            samples: [
                // The leaf is the allocator's own address; each caller is a return address,
                // looked up one byte back: 0x10240, the byte past Allocate, was called from it.
                { size: 64, total: 3 * MB, stack: ['0x10110', '0x10240', '0x50000000'] },
                { size: 64, total: 1 * MB, stack: ['0x10110', '0x10301'] },
                { size: 64, total: 1 * MB, stack: ['0x10410', '0x10301'] },
            ],
        } };
        const named = await nameNativeHeap(raw, dir);
        assert.equal(named.totalBytes, 5 * MB);
        assert.deepEqual(named.samples[0].stack, ['malloc (Lib)',
            'blink::ArrayBufferAllocator::Allocate(unsigned long) (Lib)',
            '0x50000000 [jit or unmapped]']);
        assert.equal(named.samples[2].stack[0], 'v8::Something [public] (Lib)');
        const lines = nativeHeapLines(named, { frames: 10, stacks: 1 });
        assert.equal(lines[0], '5.0 MB live (sampled estimate) in 3 samples');
        // Charged to the first frame below malloc, largest first.
        assert.match(lines[2], /^\s+3\.0 MB\s+1 {2}blink::ArrayBufferAllocator::Allocate/);
        assert.match(lines[3], /^\s+1\.0 MB\s+1 {2}dawn::wire::client::Buffer::Create/);
        assert.ok(lines.some(l=>/^\s+5\.0 MB\s+3 {2}Lib$/.test(l)), lines.join('\n'));
        assert.ok(lines.includes('stack #1: 3.0 MB in 1 samples'));
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('a Linux module, named by its command line and numbered by its build, is found by CODE_ID',
    async()=>{
        const dir = mkdtempSync(join(tmpdir(), 'native-heap-'));
        try
        {
            mkdirSync(join(dir, 'shell', 'SYMBOLS0'), { recursive: true });
            writeFileSync(join(dir, 'shell', 'SYMBOLS0', 'shell.sym'), [
                'MODULE Linux x86_64 SYMBOLS0 shell', 'INFO CODE_ID ABCDEF12',
                'FUNC 200 40 0 v8::Something(int)'].join('\n'));
            // Files beside the libraries' folders and beside a library's numbers are passed over.
            writeFileSync(join(dir, '.DS_Store'), '');
            writeFileSync(join(dir, 'shell', 'archive.zip'), '');
            const named = await nameNativeHeap({ profile: {
                modules: [{ name: 'app --type=renderer (x)', uuid: 'ABCDEF120',
                    baseAddress: '0x10000', size: 0x1000 }],
                samples: [{ size: 64, total: MB, stack: ['0x10210 <unknown>'] }],
            } }, dir);
            assert.deepEqual(named.samples[0].stack, ['v8::Something(int) (shell)']);
        }
        finally
        {
            rmSync(dir, { recursive: true, force: true });
        }
    });

test('a profile with no live samples says it measured nothing', async()=>{
    const named = await nameNativeHeap({ profile: { modules: [], samples: [] } }, null);
    assert.match(nativeHeapLines(named)[0], /^not measured/);
});

test('every isolate is collected before the profile is taken, the workers\' too', async()=>{
    const dir = mkdtempSync(join(tmpdir(), 'native-heap-'));
    /** @type {string[]} */
    const asked = [];
    /** @param {string} method @param {unknown} _ @param {string} session */
    const send = async(method, _, session)=>{
        asked.push(`${method.split('.')[1]} ${session}`);
        return { profile: { modules: [], samples: [] } };
    };
    const cdp = /** @type {any} */ ({ send });
    try
    {
        await fetchNativeHeap(cdp, 'page', join(dir, 'raw.json'), ['engine', 'translator']);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
    const taken = asked.indexOf('getSamplingProfile page');
    for (const isolate of ['page', 'engine', 'translator'])
    {
        const collected = asked.lastIndexOf(`collectGarbage ${isolate}`);
        assert.ok(collected >= 0 && collected < taken, `${isolate}: ${asked.join(', ')}`);
    }
});

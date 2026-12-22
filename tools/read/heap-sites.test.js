/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TOOL = fileURLToPath(new URL('./heap-sites.mjs', import.meta.url));

/** @param {(run: (files: Record<string, any>, ...args: string[]) => any) => void} body */
const inFolder = body=>{
    const folder = mkdtempSync(join(tmpdir(), 'heap-sites-'));
    try
    {
        body((files, ...args)=>{
            const paths = Object.entries(files).map(([name, profile])=>{
                writeFileSync(join(folder, name), JSON.stringify(profile));
                return join(folder, name);
            });
            return spawnSync(process.execPath, [TOOL, ...paths, ...args], { encoding: 'utf8' });
        });
    }
    finally
    {
        rmSync(folder, { recursive: true });
    }
};

/** @param {number} bytes @param {any} [bottlify] */
const profile = (bytes, bottlify)=>({ head: { id: 1, selfSize: 0,
    callFrame: { functionName: '(root)', url: '', lineNumber: -1, columnNumber: -1 },
    children: bytes === 0 ? [] : [{ id: 2, selfSize: bytes, children: [], callFrame: {
        functionName: 'step', url: 'http://h/a.js', lineNumber: 4, columnNumber: 0 } }] },
samples: bytes === 0 ? [] : [{ nodeId: 2, size: bytes, ordinal: 1 }],
...(bottlify ? { bottlify } : {}) });

test('each worker is read by its name, over the window the run wrote beside it', ()=>{
    inFolder(run=>{
        const { stdout, status } = run({
            'a.heapprofile': profile(4000, { name: 'engine', seconds: 2, frames: 10 }),
            'b.heapprofile': profile(800, { name: 'executor e1', seconds: 2, frames: 10 }),
        });
        assert.equal(status, 0);
        assert.match(stdout, /^engine: 4000 bytes, 2000 a second, 400 a frame/m);
        assert.match(stdout, /^executor e1: 800 bytes, 400 a second, 80 a frame/m);
        assert.match(stdout, /400 +\? +1 +step a\.js:5/);
    });
});

test('a profile without a window or without a sample says what it cannot answer', ()=>{
    inFolder(run=>{
        assert.match(run({ 'a.heapprofile': profile(4000) }).stdout,
            /a second not measured, a frame not measured/);
        assert.match(run({ 'a.heapprofile': profile(4000) }, '--seconds', '4').stdout,
            /1000 a second, a frame not measured/);
        const empty = run({ 'a.heapprofile': profile(0, { name: 'engine', seconds: 2 }) });
        assert.match(empty.stdout, /^engine: not measured: no allocation was sampled/m);
        assert.equal(empty.status, 1);
    });
});

test('a window that kept only what lived is not taken for the whole', ()=>{
    inFolder(run=>{
        assert.match(run({ 'a.heapprofile': profile(4000, { name: 'engine', seconds: 2,
            garbage: 'old' }) }).stdout, /what died young left out/);
    });
});

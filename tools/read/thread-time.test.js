/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('a saved profile is read as a line, by its name', t=>{
    const folder = mkdtempSync(join(tmpdir(), 'thread-time-'));
    t.after(()=>rmSync(folder, { recursive: true }));
    const frame = (/** @type {string} */ functionName)=>({ functionName, url: '', lineNumber: -1 });
    writeFileSync(join(folder, 'a.cpuprofile'), JSON.stringify({ nodes: [
        { id: 1, callFrame: frame('(root)'), children: [2, 3] },
        { id: 2, callFrame: frame('(idle)') }, { id: 3, callFrame: frame('work') }],
    samples: [2, 3], timeDeltas: [3000, 1000] }));
    const said = execFileSync(process.execPath, [fileURLToPath(new URL('./thread-time.mjs',
        import.meta.url)), join(folder, 'a.cpuprofile')], { encoding: 'utf8' });
    assert.match(said, /^a\.cpuprofile: WORK 25\.0 %, .* idle 75\.0 %/);
});

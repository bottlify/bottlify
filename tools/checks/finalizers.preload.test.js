/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const PRELOAD = new URL('./finalizers.preload.mjs', import.meta.url).href;
/** A registry whose target died, kept or itself collected before its clean-up turn. */
const registry = (/** @type {boolean} */ dropped)=>`
    import v8 from 'node:v8';
    import vm from 'node:vm';
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc');
    let one = new FinalizationRegistry(()=>{});
    (()=>one.register({}, 0))();
    await new Promise(resolve=>setImmediate(resolve));
    gc();
    ${dropped ? 'one = null; await null; gc(); gc();' : 'globalThis.kept = one;'}`;

test('each file is said to end with finalizers running or none, and one that exits by itself'
    + ' is left unanswered', t=>{
    const root = mkdtempSync(join(tmpdir(), 'finalizers-'));
    t.after(()=>rmSync(root, { recursive: true, force: true }));
    const said = join(root, 'said.txt');
    const files = { 'kept.test.mjs': registry(false), 'dropped.test.mjs': registry(true),
        'exits.test.mjs': 'process.exit(0);' };
    for (const [name, text] of Object.entries(files))
    {
        writeFileSync(join(root, name), text);
        execFileSync(process.execPath, ['--import', PRELOAD, join(root, name)],
            { env: { ...process.env, FINALIZERS_SAID: said } });
    }
    const lines = readFileSync(said, 'utf8').trim().split('\n').map(line=>{
        const [what, file] = line.split(' ');
        return `${what} ${basename(file)}`;
    });
    assert.deepEqual(lines, ['starts kept.test.mjs', 'runs kept.test.mjs',
        'starts dropped.test.mjs', 'none dropped.test.mjs', 'starts exits.test.mjs']);
});

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('each view over shared memory is counted once by who made it, and none over plain', ()=>{
    const script = `
        const views = await import(${JSON.stringify(
        new URL('./count-views.mjs', import.meta.url).href)});
        views.beginViews();
        views.makeKnownViews(10);
        new Uint8Array(new ArrayBuffer(4)).subarray(1);
        const made = views.endViews();
        void new Uint8Array(new SharedArrayBuffer(4));
        console.log(JSON.stringify([[...made.values()].reduce((a, b)=>a + b, 0),
            [...made.keys()].every(site=>site.startsWith('makeKnownViews'))]));`;
    const said = execFileSync(process.execPath, ['--input-type=module', '-e', script],
        { encoding: 'utf8', cwd: fileURLToPath(new URL('.', import.meta.url)) });
    // Five of each kind, and the one they are cut from.
    assert.deepEqual(JSON.parse(said), [11, true]);
});

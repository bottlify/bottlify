/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

/** Three asked here, two of them of a word that had moved; one in a worker opened by a name. */
const PROGRAM = `
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { sleepsNow } from ${JSON.stringify(new URL('./count-sleeps.mjs', import.meta.url).href)};
const word = new Int32Array(new SharedArrayBuffer(4));
Atomics.waitAsync(word, 0, 1);
Atomics.waitAsync(word, 0, 2);
Atomics.waitAsync(word, 0, 0, 1);
await once(new Worker(\`Atomics.waitAsync(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);\`,
    { eval: true, name: 'executor 1' }), 'exit');
console.log(JSON.stringify(sleepsNow()));`;

test('a thread\'s sleeps are counted under what it does, one that had no need apart', ()=>{
    const said = execFileSync(process.execPath, ['--import',
        new URL('./count-sleeps.mjs', import.meta.url).href, '--input-type=module', '-e', PROGRAM],
    { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(said), { engine: { asked: 3, slept: 1, rings: 0 },
        executor: { asked: 1, slept: 1, rings: 0 } });
});

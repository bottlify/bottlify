/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { describeThreads, watchStands } from './threads-stand.mjs';

const word = { at: 0x1c, seen: 4, now: 4, left: null };
const wait = { frames: ['turn turn.js:9'], word, asleep: true };

test('a thread is told by what it does: asleep on a word, looking, running, in its loop', ()=>{
    /** @param {(import('./threads-stand.mjs').Look | null)[]} looks */
    const said = (...looks)=>describeThreads([{ name: 't', looks }])[0];
    assert.equal(said(wait, wait), 't: ASLEEP for more than 1.2 s on the word at 0x1c, waiting'
        + ' while it holds 4, with no deadline; in turn turn.js:9');
    assert.match(said(wait, { ...wait, word: { ...word, seen: 5, now: 5 } }), /ASLEEP just now/);
    assert.match(said(wait, { ...wait, word: { ...word, now: 7 } }),
        /IT HOLDS 7: MOVED, AND THE THREAD NOT WOKEN/);
    assert.match(said(wait, { ...wait, asleep: false, word: { ...word, left: 30 } }),
        /LOOKS IN A LOOP .* 30 ms to its deadline/);
    const run = { frames: ['$r00401000 wasm', 'run runtime.js:2'], word: null, asleep: false };
    assert.equal(said(run, run), 't: runs, in $r00401000 wasm < run runtime.js:2');
    assert.match(said({ ...run, frames: [] }, { ...run, frames: [] }), /in its event loop, woken/);
    assert.match(said(null, null), /runs nothing, in its event loop/);
});

test('a run with no frame for long is looked at once a stand, and three times at most', async()=>{
    let count = 0;
    let looks = 0;
    const watch = watchStands({ presents: async()=>count, forMs: 60, everyMs: 5,
        look: async()=>{
            looks++;
            return [{ name: 't', looks: [null, null] }];
        }, ask: async()=>(looks === 1 ? ['main: event "#4"'] : null) });
    for (let n = 0; n < 40; n++)
    {
        count++;
        await sleep(5);
    }
    assert.equal(looks, 0, 'frames came');
    for (let n = 1; n <= 5; n++)
    {
        await sleep(200);
        assert.equal(looks, Math.min(n, 3));
        count++;
    }
    const told = watch.end();
    assert.match(told[0], /^NO FRAME FOR 0 S, at \d+ s of the run, 40 shown before:$/);
    assert.equal(told[2], '  the program\'s threads wait for: main: event "#4"');
    assert.match(told[5], /the engine's thread did not answer in 2 s$/);
});

test('where nobody counts frames nothing is told, and a look that failed is', async()=>{
    const look = ()=>Promise.reject(new Error('gone'));
    const none = watchStands({ presents: async()=>null, forMs: 1, everyMs: 2, look });
    const gone = watchStands({ presents: async()=>0, forMs: 1, everyMs: 2, look });
    await sleep(80);
    assert.deepEqual(none.end(), []);
    assert.deepEqual(gone.end(), ['where the run stood was not looked at: gone']);
});

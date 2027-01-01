/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An executor of `page-races.itest.js`: a loop over the page the process holds, puts out and
 * brings back meanwhile, until told to stop, a fault or a halt.
 */

import assert from 'node:assert/strict';
import { parentPort } from 'node:worker_threads';
import { joined } from '@bottlify/cellar';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost, loadHostEngine } from './cork-host.js';
import { keptIn } from './kept-frame.fixture.js';

const port = /** @type {import('node:worker_threads').MessagePort} */ (parentPort);
const run = await joined();
const { engineUrl, config, code, stop, kept, tier, looks, words, slice = 2000 } = run.extra;
const engine = await import(engineUrl);
await loadHostEngine({ ...config, engine, run });
const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run,
    pageFile: keptIn(kept) });
if (tier === 'translated')
{
    host.cork().noteHot(code, 0);
    while (await host.cork().translatePending() > 0)
    {
        // Every start the first region leaves for.
    }
    assert.ok(host.cork().entryOf(code, 0) >= 0, 'the loop is translated');
}
else
{
    // The translator is busy: the loop stays interpreted.
    host.cork().translatePending = ()=>new Promise(()=>{});
}
// The hold ends by itself, so an access there is one to make again.
let held = 0;
host.onHeldPage(()=>{
    held++;
    return true;
});
const word = new Int32Array(stop);
port.postMessage('ready');
let slices = 0;
// As a runtime made late looks over every frame, at the one that changes (`stop`'s second
// word): nothing but looks.
const goesOn = ()=>looks === true && Atomics.load(word, 0) === 0;
while (goesOn())
{
    const frame = Atomics.load(word, 1);
    host.cork().framesWritten(frame, frame + 1);
    slices++;
}
// The host's own dwords (`word-stores.js`), each four read back before the next.
let lost = false;
const storing = ()=>tier === 'the host' && !lost && Atomics.load(word, 0) === 0;
for (let turn = 1; storing(); turn++)
{
    if (!host.storeWords(words, 4, turn, turn, turn, turn))
    {
        host.writeData(words, new Uint8Array(new Int32Array(4).fill(turn).buffer));
    }
    lost = [0, 4, 8, 12].some(at=>host.readU32(words + at) !== turn);
    slices++;
}
host.writeReg32('eip', code);
while (Atomics.load(word, 0) === 0 && host.fault() === null && host.readReg32('esi') !== 1)
{
    host.runSlice(slice);
    slices++;
    // Told where the process waits for it to run (`stop`'s second word).
    word.length > 1 && Atomics.add(word, 1, 1);
    if (tier === 'translated')
    {
        // A region that went, as the way it reads memory changed, is made again.
        host.cork().noteHot(code, 0);
        await host.cork().translatePending();
    }
}
// Ended, by itself or as told: whoever waits for its slices goes on.
word.length > 1 && Atomics.add(word, 1, 1 << 20);
const { framesMapped, readSwitches } = host.corkDiagnostics();
port.postMessage({ slices, held, fault: host.fault(), differs: lost || host.readReg32('esi') === 1,
    looked: host.wordStores(),
    framesMapped, readSwitches });

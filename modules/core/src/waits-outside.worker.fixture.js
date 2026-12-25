/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The graphics thread of `waits-outside.itest.js`: before it does what the program's thread waits
 * for, it is short of room, and puts out another frame of the program's and what it is to read
 * itself, and waits till the disk has the first.
 */

import { parentPort } from 'node:worker_threads';
import { joined } from '@bottlify/cellar';
import { createCorkHost, loadHostEngine } from './layers/cpu/internal/cork-host.js';
import { testAccount } from './layers/cpu/testing.fixture.js';
import { createBorrower, placeOf } from './layers/graphics/remote/lending.js';
import { KIND, openRingIn, openRingOut, ringsAt } from './layers/graphics/remote/ring.js';
import { DATA, DATA_BYTES, FRAME, OTHER, STEP, WORD, sharedDisk }
    from './waits-outside.fixture.js';

const port = /** @type {import('node:worker_threads').MessagePort} */ (parentPort);
const run = await joined();
const { config, disk, shared, places, lending, table, what } = run.extra;
const engine = await import(run.extra.engine);
await loadHostEngine({ ...config, engine, run });
let written = 0;
const pageFile = sharedDisk(disk);
const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run, pageFile: {
    ...pageFile, evict: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
        written++;
        return pageFile.evict(name, view);
    } } });
const words = new Int32Array(shared);
const rings = ringsAt(run.memory, places);
const said = openRingOut(rings.replies, { identity: run.identity, replies: run });
/** @type {Uint8Array[]} */
const records = [];
const calls = openRingIn(rings.calls, (kind, buffer, start, length)=>{
    records.push(new Uint8Array(buffer.slice(start, start + length)));
}, run);
const borrower = createBorrower(lending, (address, length)=>placeOf(
    new Uint8Array(run.memory.buffer), table.frames, table.base, address, length,
    table.entryBytes, table.frameCount), run, ()=>{}, table.base);

/** The program's bytes as a played device finds them, zeros where no place has them. */
const readInPlace = ()=>{
    const bytes = new Uint8Array(DATA_BYTES);
    for (let at = 0; at < DATA_BYTES; at += FRAME)
    {
        const place = borrower.placed(DATA + at, FRAME);
        place >= 0 && bytes.set(borrower.memory(place + FRAME).subarray(place, place + FRAME), at);
    }
    return bytes;
};
/** What the program's thread waits for, by the wait. @type {Record<string, () => Uint8Array | null>} */
const DOES = {
    fence(){
        const bytes = readInPlace();
        calls.drain();
        said.writer.value({ type: 'fenced', serial: 1 }, ()=>undefined);
        said.publish(KIND.VALUE, 0);
        return bytes;
    },
    lent(){
        const bytes = readInPlace();
        borrower.lends.done(run.extra.lend);
        return bytes;
    },
    room(){
        const until = performance.now() + 10_000;
        while (!calls.closed() && performance.now() < until)
        {
            const seen = calls.seen();
            calls.drain() === 0 && calls.wait(seen, 100);
        }
        // What was written before the close is there still.
        calls.drain();
        const whole = new Uint8Array(records.reduce((sum, one)=>sum + one.length, 0));
        records.reduce((at, one)=>{
            whole.set(one, at);
            return at + one.length;
        }, 0);
        return whole;
    },
    lock(){
        Atomics.store(words, WORD.HELD, 0);
        return null;
    },
};
if (what === 'lent')
{
    // Its read is under way: a claim can only wait it out.
    borrower.lends.expect(run.extra.lend);
    borrower.lends.begin(run.extra.lend);
}
Atomics.store(words, WORD.STEP, STEP.READY);
port.postMessage('ready');
Atomics.wait(words, WORD.STEP, STEP.READY);
// The program's thread is in its slice, on its way into the wait.
Atomics.wait(words, WORD.PAUSE, 0, 50);
const began = performance.now();
host.frames().evictNow(DATA, DATA_BYTES);
host.frames().evictNow(OTHER, FRAME);
const before = written;
let went = false;
while (!went && performance.now() < began + 3000)
{
    host.frames().settle();
    went = written > before || pageFile.out() > run.extra.out;
    Atomics.wait(words, WORD.PAUSE, 0, 1);
}
const bytes = DOES[what]();
port.postMessage({ went, bytes });

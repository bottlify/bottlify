/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { createLinkMemory, openLink } from '@bottlify/cellar';
import { unbrokenTable, UNBROKEN_WORDS } from '../../modules/core/src/layers/cpu/internal/unbroken.js';
import { ringPacing } from '../../modules/core/src/host/ring-pacing.js';
import * as page from '../../modules/core/src/host/page-link.js';

/** @param {string} name @param {number} calls @param {() => number} run */
function measure(name, calls, run){
    const expected = run();
    const start = performance.now();
    const answer = run();
    const ns = (performance.now() - start) * 1e6 / calls;
    assert.equal(answer, expected);
    assert.ok(ns > 0 && answer > 0);
    console.log(`${name}  ${calls} calls  ${ns.toFixed(2)} ns/call`);
}

for (const count of [8, 128, 4096])
{
    const memory = new SharedArrayBuffer(65536);
    const table = unbrokenTable({ memory, at: 0, count: UNBROKEN_WORDS });
    const reader = unbrokenTable(table.placed);
    const base = 0x80000000;
    for (let i = 0; i < count; i++)
    {
        assert.ok(table.add(base + i * 64, 32));
    }
    // A run-on step tests a routine's interior, then the return to its caller.
    const calls = count === 4096 ? 65536 : 1048576;
    measure(`inside(${count})`, calls, ()=>{
        let hits = 0;
        for (let i = 0; i < calls / 2; i++)
        {
            hits += Number(reader.inside(base + ((i * 73) % count) * 64 + 12));
            hits += Number(reader.inside(0x401000));
        }
        assert.equal(hits, calls / 2);
        return hits;
    });
}

const ends = createLinkMemory({ capacity: 4096 });
const inbound = openLink(ends.a, {});
let clock = 0;
const pacing = ringPacing({ inbound, macrotask: async()=>assert.fail(), intervalMs: 4,
    now: ()=>clock++, sleep: ()=>{
        clock += 16;
        return 'timed-out';
    } });
const wait = { sleep: true, timer: true, deadlineMs: 2, wakes: [] };
pacing.wait(wait);
// Keep the learned grain above the deadline. Count only polls before expiry.
wait.deadlineMs = 12;
const waits = 100000;
measure('quiet spin', waits * 11, ()=>{
    const start = clock;
    for (let i = 0; i < waits; i++)
    {
        pacing.wait(wait);
    }
    assert.equal(pacing.counts().woken, 0);
    assert.equal(clock - start, waits * 14);
    return clock - start;
});
inbound.close();

const link = createLinkMemory({ capacity: 65536 });
const engine = page.openEngineEnd(link.a, {}, message=>assert.fail(message));
let heard = 0;
const receiver = openLink(link.b, { page: { event: ()=>{ heard++; } } });
// Older senders checked shared handles in the caller, before event().
const shared = Reflect.get(page, 'holdsShared');
const events = 30000;
for (const [name, payload] of Object.entries({
    frame: { width: 640, height: 480, presented: 2 },
    report: { rows: Array.from({ length: 8 }, (_, id)=>({ id, bytes: 4096, active: true })) },
    converted: { nested: [{ counts: [1, 2, 3n] }], samples: Float32Array.of(0.5) },
}))
{
    measure(name, events, ()=>{
        const start = heard;
        for (let i = 0; i < events; i++)
        {
            if (!shared?.(payload))
            {
                engine.event(name, payload);
            }
            receiver.pump();
        }
        assert.equal(heard - start, events);
        assert.equal(engine.figures().eventsLost, 0);
        return heard - start;
    });
}
engine.close();
receiver.close();

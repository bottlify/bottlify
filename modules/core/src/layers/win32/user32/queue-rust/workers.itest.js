/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { OUT, setup } from './queue.fixture.js';

/** @typedef {import('./queue.fixture.js').Fixture} Fixture */
/** @typedef {{ id: number, claimed: number, conflicts: number }} Report */

/** @param {Fixture} h */
async function compete(h){
    const { entry, base, run, bytes, frame, k, call, layouts } = h;
    const count = k.POST_LIMIT / 2;
    const gate = base + 0x32000;
    const barrier = new Int32Array(bytes.buffer, gate, 1);
    /** @type {Worker[]} */
    const workers = [];
    Atomics.store(barrier, 0, 0);
    try
    {
        for (const lane of [0, 1])
        {
            h.clock.tid = lane + 1;
            h.prepare();
            const token = frame[k.TOKEN];
            const at = gate + 4096 * (lane + 1);
            const worker = new Worker(new URL('./worker.fixture.js', import.meta.url), {
                workerData: {
                    memory: run.memory, place: entry.place, at, gate, lane, count, token,
                },
            });
            workers.push(worker);
            assert.deepEqual(await once(worker, 'message'), ['ready']);
        }
        const reports = Promise.all(workers.map(worker=>once(worker, 'message')));
        const exits = Promise.all(workers.map(worker=>once(worker, 'exit')));
        Atomics.store(barrier, 0, 1);
        Atomics.notify(barrier, 0);
        const [results, ended] = await Promise.all([reports, exits]);
        assert.deepEqual(ended, [[0], [0]]);
        const rows = /** @type {Report[]} */ (results.map(([value])=>value));
        assert.deepEqual(rows.map(row=>row.id).sort(), [0x1000, 0x1001]);
        assert.equal(rows[0].claimed + rows[1].claimed, 1);
        h.clock.tid = 1;
        assert.equal(call(k.STATS), k.POST_LIMIT);
        assert.equal(frame[k.INFO], 2);
        assert.equal(frame[k.INFO + 1], 1);
        h.prepare({ KIND: 0x490 });
        h.unchanged(()=>h.issue(k.POST), k.NO_ROOM);
        const seen = [0, 0];
        const msg = new DataView(bytes.buffer, base + OUT, layouts.MSG.SIZE);
        for (let i = 0; i < k.POST_LIMIT; i++)
        {
            assert.equal(call(k.GET, {}, layouts.MSG.SIZE), 1);
            assert.equal(msg.getUint32(layouts.MSG.message, true), 0x480);
            const lane = msg.getUint32(layouts.MSG.wParam, true);
            assert.ok(lane < 2);
            assert.equal(msg.getUint32(layouts.MSG.lParam, true), seen[lane]++);
            if (i === 0)
            {
                assert.equal(call(k.POST, { KIND: 0x490 }), 1);
            }
        }
        assert.deepEqual(seen, [count, count]);
        assert.equal(call(k.GET, {}, layouts.MSG.SIZE), 1);
        assert.equal(msg.getUint32(layouts.MSG.message, true), 0x490);
        h.clock.now = 10;
        for (const lane of [0, 1])
        {
            h.clock.tid = lane + 1;
            assert.equal(call(k.GET, {}, layouts.MSG.SIZE), 1);
            assert.equal(msg.getUint32(layouts.MSG.wParam, true), rows[lane].id);
        }
        return rows;
    }
    finally
    {
        for (const worker of workers)
        {
            if (worker.threadId !== -1)
            {
                await worker.terminate();
            }
        }
    }
}

for (const backing of /** @type {const} */ ([4, 8]))
{
    test(`two producers and a full queue on memory${backing * 8}`, { timeout: 60000 }, async t=>{
        const h = await setup(4, backing);
        try
        {
            t.diagnostic(JSON.stringify(await compete(h)));
        }
        finally
        {
            h.close();
        }
    });
}

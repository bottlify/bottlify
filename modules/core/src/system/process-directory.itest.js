/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */


/**
 * The gate of the run's list of processes: the run's thread lists, ends and takes off processes,
 * seeded, while another thread reads the list. What it reads is each process whole or not at all -
 * the id with its own path, thread and parent, an exit code only of an ended one - and, with the
 * writer at rest, exactly a plain list's.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import { ListedProcesses, ProcessDirectory } from './process-directory.js';

/** What process `id` is listed with: all of it told from the id. @param {number} id */
const listing = id=>({ id, threadId: id + 1, parentId: id * 3,
    imagePath: `C:\\${id}\\`.repeat(1 + id % 40), commandLine: '', suspended: false,
    started: true, completed: false, exitCode: 259, exited: null });

const READER = `
const { parentPort, workerData } = require('node:worker_threads');
import(workerData.url).then(({ ListedProcesses })=>{
    const { place, run, stop } = workerData;
    const listed = new ListedProcesses(place, run);
    const path = id=>('C:\\\\' + id + '\\\\').repeat(1 + id % 40);
    let looks = 0, seen = 0, ended = 0, wrong = null;
    parentPort.postMessage('reading');
    while (!Atomics.load(stop, 0) && !wrong) {
        looks++;
        for (const one of listed.walk()) {
            seen++;
            ended += one.completed;
            if (one.threadId !== one.id + 1 || one.parentId !== one.id * 3
                || one.imagePath !== path(one.id)
                || one.completed && one.exitCode !== one.id * 7) { wrong = one; break; }
        }
    }
    parentPort.postMessage({ looks, seen, ended, wrong });
});`;

for (const seed of [1, 2, 3])
{
    test(`a process is read whole from the run's list while the run changes it, seed ${seed}`,
        { timeout: 60_000 }, async t=>{
            const run = await createMemory({ memory: { hot: 64 << 20 } });
            const directory = new ProcessDirectory(run);
            const stop = new Int32Array(new SharedArrayBuffer(4));
            const reader = new Worker(READER, { eval: true, workerData: { stop,
                url: new URL('./process-directory.js', import.meta.url).href,
                place: directory.join(), run: { memory: run.memory } } });
            t.after(()=>reader.terminate());
            const said = ()=>new Promise((resolve, reject)=>{
                reader.once('message', resolve);
                reader.once('error', reject);
            });
            assert.equal(await said(), 'reading');
            const answer = said();
            let state = seed;
            const next = (/** @type {number} */ most)=>{
                state = Math.imul(state, 1664525) + 1013904223 >>> 0;
                return (state >>> 8) % most;
            };
            /** @type {Map<number, { completed: boolean, exitCode: number }>} */
            const plain = new Map();
            let id = 8;
            const until = performance.now() + 1500;
            for (let step = 0; step < 4000 || performance.now() < until; step++)
            {
                const ids = [...plain.keys()];
                const one = ids[next(Math.max(1, ids.length))];
                const what = next(3);
                if (plain.size < 60 && (what === 0 || plain.size === 0))
                {
                    id += 8;
                    directory.set(id, listing(id));
                    plain.set(id, { completed: false, exitCode: 259 });
                }
                else if (what === 1 && !plain.get(one)?.completed)
                {
                    const record = directory.get(one);
                    record.exitCode = one * 7;
                    record.completed = true;
                    plain.set(one, { completed: true, exitCode: one * 7 });
                }
                else if (what === 2)
                {
                    directory.delete(one);
                    plain.delete(one);
                }
            }
            Atomics.store(stop, 0, 1);
            const { looks, seen, ended, wrong } = /** @type {any} */ (await answer);
            assert.equal(wrong, null);
            assert.ok(looks > 100 && seen > 1000 && ended > 100, `${looks}, ${seen}, ${ended}`);
            const listed = new ListedProcesses(directory.join(), run);
            const byId = (/** @type {{ id: number }} */ a, /** @type {{ id: number }} */ b)=>
                a.id - b.id;
            assert.deepEqual([...listed.walk()].sort(byId),
                [...plain].map(([key, how])=>({ id: key, threadId: key + 1, parentId: key * 3,
                    imagePath: listing(key).imagePath, ...how })).sort(byId));
            assert.equal(listed.process(id + 8), null, 'one never listed');
            directory.clear();
            assert.deepEqual([...listed.walk()].length, 0);
        });
}

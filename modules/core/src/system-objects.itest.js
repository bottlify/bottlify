/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import { objectHandlers } from './system-objects.js';
import { createSyncObjects } from './layers/kernel/internal/sync.js';
import { RunNames } from './system/object-names.js';
import { tellOpen } from './system/link-tell.js';

const FIXTURE = new URL('./system-objects.worker.fixture.js', import.meta.url);
const ABANDONED = 0x80;

/** A run, its named objects, and processes in workers of their own over them. */
class Run {
    /** @param {import('@bottlify/cellar').MemoryHandle} run */
    constructor(run){
        this.run = run;
        this.table = new RunNames(run);
        /** The words the fixture's processes count in. */
        this.at = run.place(12);
        /** @type {(() => Promise<void>)[]} */
        this.ends = [];
    }

    /** @param {{ id: number, rounds: number, hold?: boolean }} options */
    async start(options){
        const { run, table, at } = this;
        /** @type {import('@bottlify/cellar').Link} */
        let link;
        const { objects, join, dispose } = objectHandlers({ table, run,
            wake: (threadId, token)=>void tellOpen(link, 'kernel', 'wake', [threadId, token]) });
        const worker = new Worker(FIXTURE);
        /** @type {(value?: any) => void} */
        let holding = ()=>{};
        /** @type {(value?: any) => void} */
        let opening = ()=>{};
        /** @type {(value: any) => void} */
        let finished = ()=>{};
        const held = new Promise(resolve=>{ holding = resolve; });
        const opened = new Promise(resolve=>{ opening = resolve; });
        const done = new Promise((resolve, reject)=>{
            finished = resolve;
            worker.once('error', reject);
        });
        const names = join();
        ({ link } = await run.attach(worker, { extra: { ...options, names, at },
            handlers: { objects, test: { holding, opened: opening,
                done: (/** @type {number} */ _id, /** @type {any} */ counts)=>
                    finished(counts) } } }));
        const serving = link.serve().catch(()=>{});
        let ended = false;
        const end = async()=>{
            // One gone by itself is said gone as its thread exits.
            if (!ended)
            {
                ended = true;
                await run.end(worker);
            }
            await serving;
        };
        worker.once('exit', ()=>{ ended = true; });
        const process = { held, opened, done, end, dispose };
        this.ends.push(async()=>{
            await end();
            dispose();
        });
        return process;
    }

    async close(){
        for (const end of this.ends)
        {
            await end();
        }
        await this.run.close();
    }
}

/** @param {import('node:test').TestContext} t */
const newRun = async t=>{
    const made = new Run(await createMemory({ memory: { hot: 32 << 20 } }));
    t.after(()=>made.close());
    return made;
};

test('two processes pass a mutex and two events by turns, no signal lost to a wait given up',
    { timeout: 60000 }, async t=>{
        const run = await newRun(t);
        const rounds = 1500;
        const both = await Promise.all([1, 2].map(id=>run.start({ id, rounds })));
        const counts = /** @type {any[]} */ (await Promise.all(both.map(one=>one.done)));
        const [one, two, turns] = new Int32Array(
            /** @type {any} */ (run.run.memory.buffer), run.at, 3);
        assert.deepEqual([one, two, turns], [2 * rounds, 2 * rounds, 2 * rounds]);
        assert.ok(counts.every(({ timeouts })=>timeouts > 0), 'waits were given up as they ran');
        assert.equal(run.table.size, 0, 'every name went with its last process');
    });

test('a process ended with a mutex held and a wait queued: the other is told, and what is'
    + ' signalled since is written to nobody\'s memory', { timeout: 60000 }, async t=>{
    const run = await newRun(t);
    const gone = await run.start({ id: 1, rounds: 0, hold: true });
    await gone.held;
    const other = await run.start({ id: 2, rounds: 0 });
    // Before that the mutex goes with its last holder, and the other's is a new one.
    await other.opened;
    await gone.end();
    // Its ranges are the run's again, and its objects are still its own here.
    const taken = Array.from({ length: 64 }, ()=>run.run.place(256));
    const memory = new Uint8Array(/** @type {any} */ (run.run.memory.buffer));
    taken.forEach(at=>memory.fill(0xa5, at, at + 256));
    const here = createSyncObjects({ scheduler: { block(){}, wake(){}, onTimeout(){} } });
    here.setEvent(run.table.get('Turn 1')?.object);
    assert.ok(taken.every(at=>memory.subarray(at, at + 256).every(byte=>byte === 0xa5)));
    gone.dispose();
    assert.equal(/** @type {any} */ (await other.done).last, ABANDONED);
});

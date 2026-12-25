/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a turn of the scheduler costs, in microseconds of this machine, by how many threads the
 * program has made: two of them ready, a third blocked, the rest ended, over a processor that
 * runs nothing, so all of it is the scheduler's own. The best of seven rounds each.
 *
 *     node tools/bench/turn-bench.mjs [--root DIR]
 */

import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { UPTIME_MS } from '../../modules/core/src/system/guest-time.js';
import { REPO_ROOT } from '../lib/common.mjs';

const given = process.argv.indexOf('--root');
const root = given < 0 ? REPO_ROOT : resolve(process.argv[given + 1]);
/** A module of that checkout's scheduler. @param {string} name */
const from = name=>import(pathToFileURL(
    join(root, 'modules/core/src/layers/kernel/internal', name)).href);
const { oneExecutorCpu, schedulerTables } = await from('cpu.fixture.js');
const { createScheduler } = await from('threads.js');
const { createSwitcher } = await from('switch.js');

/** @param {number} count @param {number} executors */
function turnOf(count, executors){
    // The other executors keep what they run: this one's turn is measured.
    const remotes = Array.from({ length: executors - 1 }, (_, at)=>({ index: at + 1,
        busy: ()=>true, ending: ()=>false, step: ()=>null }));
    const bell = { rung: ()=>1, goOn(){}, hold(){}, wait(){} };
    const cpu = { ...oneExecutorCpu, processors: ()=>executors, executors: ()=>remotes,
        executorBell: ()=>bell, captureContext: ()=>null, restoreContext(){},
        newContext: ()=>null, runSlice: (/** @type {number} */ asked)=>asked };
    // The clocks as a run hands them, two arrays, and as functions for a checkout before those:
    // a test's stand-in, a getter called at every look, cost more than what was measured.
    const guest = new Float64Array(3).fill(1000);
    const host = { at: new Float64Array([performance.now()]), machine: true, look(){
        host.at[0] = performance.now();
    } };
    const sched = createScheduler({ ...schedulerTables(), host, guest, cpu,
        switcher: createSwitcher({ cpu }), turnMs: 0.3, quantumMs: 3, leadMs: 5, boostMs: 62.5,
        now: ()=>guest[UPTIME_MS], wall: ()=>performance.now(), readyChanged(){} });
    const threads = Array.from({ length: count }, ()=>sched.create(
        { entry: 1, stackTop: 2, tebAddress: 0xa000 }));
    for (let at = 2; at < count; at++)
    {
        if (at % 3 === 0)
        {
            sched.block(threads[at], 'a wait');
        }
        else
        {
            sched.terminate(threads[at], 0);
        }
    }
    const round = (/** @type {number} */ turns)=>{
        const began = performance.now();
        for (let turn = 0; turn < turns; turn++)
        {
            guest[UPTIME_MS] += 0.01;
            sched.runOnce();
        }
        return (performance.now() - began) * 1000 / turns;
    };
    round(20_000);
    return Math.min(...Array.from({ length: 7 }, ()=>round(5000)));
}

for (const executors of [1, 2])
{
    const said = [10, 100, 1000].map(count=>
        `${count} threads ${turnOf(count, executors).toFixed(2)} us`);
    console.log(`a turn, executors ${executors}: ${said.join(', ')}`);
}

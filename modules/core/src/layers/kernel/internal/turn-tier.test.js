/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a turn makes in V8's middle compiler, where the scheduler's larger functions stay for
 * the first minutes of a run: there `Math.max` and `Math.min` of fractions make numbers on the
 * heap, which the last compiler does not. A file of its own, as the flag is the process's.
 */

import { setFlagsFromString } from 'node:v8';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settledBytes } from '../../graphics/opengl/allocation.fixture.js';
import { oneExecutorCpu, scheduled } from './cpu.fixture.js';
import { createSwitcher } from './switch.js';

setFlagsFromString('--no-turbofan');

/** What a sleep and its wake make in this compiler: 173 bytes, and 213 with the times of the
 * others handed from call to call. */
const SLEEP_BYTES = 190;

test('a turn makes no numbers of its times before the last compiler has it', async()=>{
    const TURNS = 5000;
    const ticks = new Float64Array([1000.25]);
    const saved = { saved: true };
    const cpu = { ...oneExecutorCpu, captureContext: ()=>saved, restoreContext(){},
        newContext: (/** @type {any} */ { entry, stackTop })=>({ eip: entry, esp: stackTop }),
        runSlice: (/** @type {number} */ asked)=>asked };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        now: ()=>ticks[0], wall: ()=>(ticks[0] += 0.0625) });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
    const made = await settledBytes(()=>{
        for (let turn = 0; turn < TURNS; turn++)
        {
            sched.runOnce();
        }
    }, 0) / TURNS;
    assert.ok(made < 110, `${made} bytes a turn`);
});

test('the one thread of a program sleeps and wakes with nothing made for its place among them',
    async()=>{
        const ticks = new Float64Array([1000.25]);
        const saved = { saved: true };
        const cpu = { ...oneExecutorCpu, captureContext: ()=>saved, restoreContext(){},
            newContext: (/** @type {any} */ { entry, stackTop })=>({ eip: entry, esp: stackTop }),
            runSlice: (/** @type {number} */ asked)=>asked };
        const guestTimes = new Float64Array(3);
        const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
            quantumMs: 3, leadMs: 5, guestTimes, now: ()=>guestTimes[0],
            wall: ()=>(ticks[0] += 0.0625),
            skipTo: (/** @type {number} */ deadline)=>{
                guestTimes[0] = deadline;
                return true;
            } });
        const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
        const TURNS = 5000;
        const slept = { deadline: 0.5, result: 0 };
        const made = await settledBytes(()=>{
            for (let turn = 0; turn < TURNS; turn++)
            {
                sched.runOnce();
                slept.deadline = guestTimes[0] + 1.5;
                sched.block(main, 'Sleep', slept);
            }
        }, 0) / TURNS;
        assert.ok(made < SLEEP_BYTES, `${made} bytes a sleep`);
    });

test('a turn reads the machine\'s clock as its slice begins and as it ends, and no more', t=>{
    // Each read is an object where V8 has not the caller in its last compiler, and in a game it
    // was one there too: a turn asked nine times.
    const saved = { saved: true };
    const cpu = { ...oneExecutorCpu, captureContext: ()=>saved, restoreContext(){},
        newContext: (/** @type {any} */ { entry, stackTop })=>({ eip: entry, esp: stackTop }),
        runSlice: (/** @type {number} */ asked)=>asked };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000 });
    const main = sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    // One that waits in short periods has its gaps noted too.
    main.shortWait = true;
    sched.runOnce();
    const { now } = performance;
    let reads = 0;
    performance.now = ()=>{
        reads++;
        return now.call(performance);
    };
    t.after(()=>{
        performance.now = now;
    });
    const TURNS = 100;
    for (let turn = 0; turn < TURNS; turn++)
    {
        sched.runOnce();
    }
    assert.ok(reads > 0 && reads <= TURNS * 2.1, `${reads / TURNS} reads a turn`);
});

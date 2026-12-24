/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a turn makes in V8's middle compiler, where the scheduler's larger functions stay for
 * the first minutes of a run: there `Math.max` and `Math.min` of fractions make numbers on the
 * heap, which the last compiler does not; and nothing inlined, as a fraction a function hands
 * back is a number made, and the engine's turn is past what V8 inlines where a test's is not.
 * A file of its own, as the flags are the process's.
 */

import { setFlagsFromString } from 'node:v8';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settledBytes } from '../../graphics/opengl/allocation.fixture.js';
import { oneExecutorCpu, scheduled } from './cpu.fixture.js';
import { createSwitcher } from './switch.js';

setFlagsFromString('--no-turbofan');
setFlagsFromString('--no-maglev-inlining');

test('a turn makes no numbers of its times before the last compiler has it', async()=>{
    const TURNS = 5000;
    const ticks = new Float64Array([1000.25]);
    const saved = { saved: true };
    const cpu = { ...oneExecutorCpu, captureContext: ()=>saved, restoreContext(){},
        newContext: (/** @type {any} */ { entry, stackTop })=>({ eip: entry, esp: stackTop }),
        runSlice: (/** @type {number} */ asked)=>asked };
    const sched = scheduled({ cpu, switcher: createSwitcher({ cpu }), quantum: 5000,
        guest: ticks, host: { at: ticks, machine: false, look(){
            ticks[0] += 0.0625;
        } } });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xa000, name: 'main' });
    sched.create({ entry: 1, stackTop: 2, tebAddress: 0xb000, name: 'worker' });
    const made = await settledBytes(()=>{
        for (let turn = 0; turn < TURNS; turn++)
        {
            sched.runOnce();
        }
    }, 0) / TURNS;
    assert.ok(made < 20, `${made} bytes a turn`);
});

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The guest's clock, its credit and the time-stamp counter of a process on two
 * executors, over a host's clock the test moves: what a program that times its frames
 * by QueryPerformanceCounter, made of that counter, is told.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../cork/src/index.js';
import { clockCredit } from './app.js';
import { createCorkHost } from './layers/cpu/internal/cork-host.js';
import { CORK_TSC_MHZ } from './layers/cpu/machine.js';
import { placeTsc } from './layers/cpu/internal/tsc.js';
import { testAccount } from './layers/cpu/testing.fixture.js';
import { createClock } from './layers/kernel/internal/time.js';
import { CLOCK_CREDIT_CAP_MS } from './system/guest-time.js';

/** What a read may differ from the time told: the counts reads in a row are apart. */
const NEAR_MS = 0.01;

/** @param {import('node:test').TestContext} t */
async function machine(t){
    let hostMs = 1000;
    t.mock.method(performance, 'now', ()=>hostMs);
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    t.after(()=>run.close());
    const tsc = placeTsc(run);
    const [first, second] = [0, 1].map(()=>{
        const h = createCorkHost({ memoryBudget: testAccount(), run, tsc, engine,
            memorySize: 8 << 20, trapPort: 0x1234, entryVector: 0x7000,
            initialStack: 0x300000, cork: { sliceMs: Infinity } });
        h.writePhysical(0x11000, Uint8Array.of(0x0f, 0x31, 0xf4)); // rdtsc; hlt
        return h;
    });
    const clock = createClock({ now: ()=>hostMs });
    first.useGuestClock(()=>clock.virtualTime());
    clock.whenMoved(()=>first.publishGuestClock());
    const credit = clockCredit(()=>hostMs, clock, CLOCK_CREDIT_CAP_MS);
    let last = 0;
    /** A slice on an executor that reads the counter: guest ms. @param {any} h */
    const read = h=>{
        h.writeReg32('eip', 0x11000);
        h.wake?.();
        h.runSlice(10);
        const ms = ((h.readReg32('edx') >>> 0) * 2 ** 32 + (h.readReg32('eax') >>> 0))
            / (CORK_TSC_MHZ * 1000);
        assert.ok(ms > last, `${ms} after ${last}: never back, whichever executor reads`);
        last = ms;
        return ms;
    };
    return { first, second, credit, read,
        /** @param {number} ms */
        pass: ms=>{
            hostMs += ms;
        } };
}

/** @param {number} told @param {number} is @param {string} what */
const near = (told, is, what)=>assert.ok(Math.abs(told - is) < NEAR_MS,
    `${what}: ${told}, not ${is}`);

test('a frame computed before the counter is read is as long as it was, on either executor',
    async t=>{
        const { first, second, credit, read, pass } = await machine(t);
        for (const on of [first, second])
        {
            credit();
            const from = read(on);
            // A turn ends and the next computes most of the frame before it asks.
            pass(2);
            credit();
            pass(12);
            near(read(on) - from, 14, 'the frame');
            pass(2.7);
            near(read(on) - from, 16.7, 'and what followed it');
        }
    });

test('a turn longer than a credit may be stops at it, and the credit takes nothing back', async t=>{
    const { first, second, credit, read, pass } = await machine(t);
    credit();
    const from = read(first);
    pass(200);
    near(read(second) - from, 200, 'inside it');
    pass(200);
    near(read(first) - from, CLOCK_CREDIT_CAP_MS, 'at the ceiling');
    read(second);
    credit();
    near(read(second) - from, CLOCK_CREDIT_CAP_MS, 'the credit is no step');
    pass(5);
    near(read(first) - from, CLOCK_CREDIT_CAP_MS + 5, 'and it goes on from there');
});

test('a page paused for a minute is a quarter of a second to its program', async t=>{
    const { first, second, credit, read, pass } = await machine(t);
    credit();
    const from = read(first);
    pass(60_000);
    near(read(second) - from, CLOCK_CREDIT_CAP_MS, 'before the credit');
    credit();
    near(read(first) - from, CLOCK_CREDIT_CAP_MS, 'and after it');
    pass(16);
    credit();
    near(read(second) - from, CLOCK_CREDIT_CAP_MS + 16, 'its next frame is a frame');
});

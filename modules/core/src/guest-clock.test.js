/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The guest's clock, its credit and the time-stamp counter of a process on two
 * executors, over a host's clock the test moves: what a program that times its frames
 * by QueryPerformanceCounter, made of that counter, is told; and the counter read twice
 * inside one slice, over the machine's own clock.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../cork/src/index.js';
import { clockCredit } from './app.js';
import { CORK_TSC_MHZ, createCorkHost } from './layers/cpu/internal/cork-host.js';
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

test('two reads inside one turn are as far apart as the work between them took', async t=>{
    // A game reads the counter twice a frame, and a turn may hold both: only reads with
    // next to nothing between them may go by one look at the host's clock.
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    t.after(()=>run.close());
    const h = createCorkHost({ memoryBudget: testAccount(), run, engine, memorySize: 8 << 20,
        trapPort: 0x1234, entryVector: 0x7000, initialStack: 0x300000,
        cork: { sliceMs: Infinity } });
    h.useGuestClock(()=>5000);
    const READS = 8;
    const OUT = 0x20000;
    const turns = [0x80, 0x84, 0x1e, 0x00]; // 2 000 000, all of them well inside a credit's cap
    const code = [0xbe, 0, 0, 2, 0]; //                             mov esi, OUT
    for (let at = 0; at < READS; at++)
    {
        code.push(0xb9, ...turns, 0x83, 0xe9, 0x01, 0x75, 0xfb, // mov ecx, turns; sub ecx, 1; jnz
            0x0f, 0x31, 0x89, 0x06, 0x89, 0x56, 0x04, //           rdtsc; mov [esi], edx:eax
            0x83, 0xc6, 0x08); //                                  add esi, 8
    }
    h.writePhysical(0x11000, Uint8Array.from([...code, 0xf4]));
    h.writeReg32('eip', 0x11000);
    h.wake?.();
    const from = performance.now();
    h.runSlice(2 ** 31 - 1);
    const tookMs = performance.now() - from;
    assert.ok(h.halted(), 'one slice');
    const view = new DataView(h.readPhysical(OUT, READS * 8).slice().buffer);
    const told = Array.from({ length: READS }, (_, at)=>
        (view.getUint32(at * 8, true) + view.getUint32(at * 8 + 4, true) * 2 ** 32)
            / (CORK_TSC_MHZ * 1000) - 5000);
    const steps = told.map((ms, at)=>ms - (told[at - 1] ?? 0));
    // On a machine that took longer than a credit may be, it stops there.
    assert.ok(steps.every((ms, at)=>ms > 0.1 || told[at] > CLOCK_CREDIT_CAP_MS - 1),
        `${steps} of ${tookMs} ms`);
});

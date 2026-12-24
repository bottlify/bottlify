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
import { createCorkHost } from './layers/cpu/internal/cork-host.js';
import { CORK_TSC_MHZ } from './layers/cpu/machine.js';
import { placeTsc } from './layers/cpu/internal/tsc.js';
import { testAccount } from './layers/cpu/testing.fixture.js';
import { hostInstant } from './system/host-instant.js';
import { createClock, createHostClock } from './layers/kernel/internal/time.js';
import { tickCountCode, tickCountCode64 } from './layers/win32/kernel32/process.js';
import { CLOCK_CREDIT_CAP_MS, countForward } from './system/guest-time.js';
import { placeWords, wordsAt } from './system/placed-words.js';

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
    clock.whenMoved(times=>first.publishGuestClock(times));
    const credit = clock.creditFrom(hostInstant(()=>hostMs), CLOCK_CREDIT_CAP_MS);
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
    return { first, second, credit, read, run,
        /** @param {number} ms */
        pass: ms=>{
            hostMs += ms;
        } };
}

/** @param {number} told @param {number} is @param {string} what */
const near = (told, is, what)=>assert.ok(Math.abs(told - is) < NEAR_MS,
    `${what}: ${told}, not ${is}`);

test('the counter runs from the moment of the credit even if a mirror takes time', async t=>{
    const { first, second, pass, read } = await machine(t);
    const clock = createClock();
    const credit = clock.creditFrom(createHostClock(()=>null).instant, CLOCK_CREDIT_CAP_MS);
    first.useGuestClock(clock.virtualTime);
    clock.whenMoved(()=>pass(2));
    clock.whenMoved(times=>first.publishGuestClock(times));
    pass(4);
    credit();
    near(read(second), 6, 'the other executor counts the two ms since the credit');
    pass(10);
    clock.advance(5);
    near(read(second), 9, 'an explicit move carries no machine reading from the last credit');
});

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

test('the page that counts milliseconds is never behind what a thread was told, on either executor',
    async t=>{
        const { first, second, credit, read, pass, run } = await machine(t);
        const words = wordsAt(placeWords(run, 8));
        const page = { words, at: [2, 5] };
        first.mirrorTicks(page);
        credit();
        for (const on of [second, first, second])
        {
            // No credit between: the process is inside a long turn.
            pass(7.3);
            const told = Math.floor(read(on));
            assert.deepEqual([words[2], words[5]], [told, told]);
        }
        const told = words[2];
        countForward(words, 2, told - 1);
        assert.equal(words[2], told, 'the process, a millisecond behind, takes nothing back');
        words[2] = -2;
        countForward(words, 2, 1);
        assert.equal(words[2], 1, 'on over the dword\'s wrap');
        countForward(words, 2, -2);
        assert.equal(words[2], 1);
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

for (const long of [false, true])
{
    test('GetTickCount goes on inside a turn, never ahead of the counter, never back, at most a '
        + `millisecond behind: ${long ? 64 : 32} bits`, async t=>{
        const run = await createMemory({ memory: { hot: 4 << 20 } });
        t.after(()=>run.close());
        const h = createCorkHost({ memoryBudget: testAccount(), run, engine,
            memorySize: 8 << 20, trapPort: 0x1234, entryVector: 0x7000,
            initialStack: 0x300000, bits: long ? 64 : 32, cork: { sliceMs: Infinity } });
        // Past the 49.7 days the count wraps at.
        h.useGuestClock(()=>2 ** 32 + 5000.5);
        const [TICKS, OUT, LOOKS, PER_MS] = [0x12000, 0x20000, 40, CORK_TSC_MHZ * 1000];
        h.writePhysical(TICKS, (long ? tickCountCode64 : tickCountCode)(0, PER_MS));
        /** @type {number[]} */
        const code = [0xbe, 0, 0, 2, 0]; //                               mov esi, OUT
        /** rdtsc; mov [esi+to], it @param {number} to */
        const stamp = to=>[0x0f, 0x31, 0x89, 0x46, to, 0x89, 0x56, to + 4];
        for (let at = 0; at < LOOKS; at++)
        {
            code.push(0xb9, 0x40, 0x42, 0x0f, 0, 0x83, 0xe9, 0x01, 0x75, 0xfb, // 1 000 000 turns
                ...stamp(0));
            const by = TICKS - (0x11000 + code.length + 5);
            code.push(0xe8, by & 0xff, by >> 8 & 0xff, by >> 16 & 0xff, by >> 24 & 0xff,
                0x89, 0x46, 0x10, ...stamp(8), 0x83, 0xc6, 0x14); // call; mov [esi+16], eax
        }
        h.writePhysical(0x11000, Uint8Array.from([...code, 0xf4]));
        h.writeReg32('eip', 0x11000);
        h.wake?.();
        h.runSlice(2 ** 31 - 1);
        assert.ok(h.halted(), 'one slice');
        const view = new DataView(h.readPhysical(OUT, LOOKS * 20).slice().buffer);
        /** The counter's milliseconds past the wrap. @param {number} from */
        const msAt = from=>(view.getUint32(from, true)
            + view.getUint32(from + 4, true) * 2 ** 32) / PER_MS - 2 ** 32;
        let last = 0;
        for (let at = 0; at < LOOKS; at++)
        {
            const told = view.getUint32(at * 20 + 16, true);
            const [before, after] = [msAt(at * 20), msAt(at * 20 + 8)];
            assert.ok(told <= after && told > before - 1, `${told} between ${before} and ${after}`);
            assert.ok(told >= last, `back from ${last} to ${told}`);
            last = told;
        }
        assert.ok(last > view.getUint32(16, true), 'the turn was long enough to tell');
    });
}

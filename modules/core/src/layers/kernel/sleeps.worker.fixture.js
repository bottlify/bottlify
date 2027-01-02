/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An executor of `sleeps.itest.js`: it waits for objects one after another, by the word where it
 * is the guest's and asleep by itself where it is not there to take, and tells what it was given.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { Word } from '../cpu/internal/executor-channel.js';
import { schedKernelOf } from './internal/sched-kernel.js';
import { EVENT_WORD, SEMAPHORE_WORD } from './internal/sync-words.js';

const { memory, ring, record, sleeper, bell, objects, seed, waits, last } = workerData;
const kernel = schedKernelOf(memory);
const words = new Int32Array(memory.buffer);
const ASLEEP = 2;
words[record + Word.TRAP] = 1;
words[record + Word.ARGUMENTS + 2] = 1;
words[record + Word.SLEEPER] = sleeper;
/** @param {number} handle */
const falls = handle=>{
    words[record + Word.ARGUMENTS] = handle;
    return kernel.answers(ring, record + Word.THREAD) === ASLEEP;
};
let drawn = seed * 7919;
/** From 0 to 1, by the seed. */
const next = ()=>{
    drawn = Math.imul(drawn, 1664525) + 1013904223 | 0;
    return (drawn >>> 8) / 2 ** 24;
};
const told = { given: objects.map(()=>0), slept: 0, handed: 0, timedOut: 0, refused: 0 };

/** As the guest's own code takes it. @param {any} object */
const takes = ({ at, event })=>{
    const was = Atomics.load(words, at);
    const [host, can, left] = event
        ? [EVENT_WORD.HOST, was & EVENT_WORD.SIGNALLED,
            (was & EVENT_WORD.MANUAL) !== 0 ? was : was & ~EVENT_WORD.SIGNALLED]
        : [SEMAPHORE_WORD.HOST, was >>> SEMAPHORE_WORD.COUNT_SHIFT,
            was - (1 << SEMAPHORE_WORD.COUNT_SHIFT)];
    return (was & host) === 0 && can !== 0 && Atomics.compareExchange(words, at, was, left) === was;
};
/** One wait: whether it was given it in `ms`. @param {number} which @param {number} ms */
const wait = (which, ms)=>{
    const until = performance.now() + ms;
    for (;;)
    {
        if (takes(objects[which]))
        {
            told.given[which]++;
            return true;
        }
        const seen = Atomics.load(words, bell);
        if (falls(objects[which].handle))
        {
            told.slept++;
            const left = until - performance.now();
            left > 0 && Atomics.wait(words, bell, seen, left);
            if (kernel.sleep_ends(ring, sleeper) === 1)
            {
                told.handed++;
                told.given[which]++;
                return true;
            }
            told.timedOut++;
        }
        else
        {
            told.refused++;
        }
        if (performance.now() >= until)
        {
            return false;
        }
    }
};
for (let turn = 0; turn < waits; turn++)
{
    wait(Math.floor(next() * (objects.length - 1)), next());
}
parentPort?.postMessage('last');
const woke = wait(last, 20_000);
parentPort?.postMessage({ ...told, woke });

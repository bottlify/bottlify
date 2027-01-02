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
const [ONE, SET] = [1, 2];
const argument = (/** @type {number} */ at)=>record + Word.ARGUMENTS + at * 2;
words[record + Word.SLEEPER] = sleeper;
/** Into the queues of those `of` names, for one of them or for all.
 * @param {number[]} of @param {boolean} all */
const falls = (of, all)=>{
    const set = of.length > 1;
    words[record + Word.TRAP] = set ? SET : ONE;
    words[argument(0)] = set ? of.length : objects[of[0]].handle;
    words[argument(1)] = 1;
    words[argument(2)] = Number(all);
    words[argument(3)] = 1;
    of.forEach((which, at)=>{
        words[record + Word.SET + at] = objects[which].handle;
    });
    return kernel.answers(ring, record + Word.THREAD) === ASLEEP;
};
let drawn = seed * 7919;
/** From 0 to 1, by the seed. */
const next = ()=>{
    drawn = Math.imul(drawn, 1664525) + 1013904223 | 0;
    return (drawn >>> 8) / 2 ** 24;
};
const told = { given: objects.map(()=>0), slept: 0, handed: 0, timedOut: 0, refused: 0, sets: 0,
    wholes: 0 };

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
/** One wait: whether it was given one of them, or all, in `ms`.
 * @param {number[]} of @param {boolean} all @param {number} ms */
const wait = (of, all, ms)=>{
    const until = performance.now() + ms;
    for (;;)
    {
        const there = all ? undefined : of.find(which=>takes(objects[which]));
        if (there !== undefined)
        {
            told.given[there]++;
            return true;
        }
        const seen = Atomics.load(words, bell);
        if (falls(of, all))
        {
            told.slept++;
            const left = until - performance.now();
            left > 0 && Atomics.wait(words, bell, seen, left);
            const handed = kernel.sleep_ends(ring, sleeper);
            if (handed > 0)
            {
                told.handed++;
                told.sets += of.length > 1 && !all ? 1 : 0;
                told.wholes += all ? 1 : 0;
                (all ? of : [of[handed - 1]]).forEach(which=>{
                    told.given[which]++;
                });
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
/** One of them, or a few in any order and none twice. */
const some = ()=>{
    const all = objects.map((/** @type {any} */ _, /** @type {number} */ which)=>which)
        .slice(0, last);
    const many = next() < 0.5 ? 1 : 2 + Math.floor(next() * (last - 1));
    return Array.from({ length: many }, ()=>all.splice(Math.floor(next() * all.length), 1)[0]);
};
for (let turn = 0; turn < waits; turn++)
{
    const of = some();
    wait(of, of.length > 1 && next() < 0.5, next());
}
parentPort?.postMessage('last');
const woke = wait([last], false, 20_000);
parentPort?.postMessage({ ...told, woke });

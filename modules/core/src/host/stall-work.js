/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The line that ends a stop of a program's frames (`stall-watch.js`): who slept through it, and
 * where nobody did, what the program did meanwhile.
 *
 * cold: once a stop.
 */

import { msBetween } from '../system/sleeps.js';

/** A sleep through half of the shortest stop told of is one through it. */
const SLEPT_MS = 150;

/**
 * A stop told of: when its line was written, the places as they were then, and what the program
 * did till then, null where nobody is asked.
 *
 * @typedef {{ stamp: number, places: { word: (place: number) => string },
 *     did: Promise<any> | null }} Stop
 */

/** `work` asked, what it fails with an answer too. @param {() => Promise<any>} work */
export const askedOf = work=>()=>work().catch(e=>({ why: String(e?.message ?? e) }));

/** The most threads and host calls a line names. */
const [THREADS_TOLD, CALLS_TOLD] = [3, 3];

/** @param {import('../layers/cpu/engine.js').PaceOver} pace */
const spentBy = pace=>pace.translatedMs + pace.interpretedMs + pace.hostMs;

/**
 * What the time of the busiest executor went to, and the region it was in most with the pace of its
 * code beside that of the rest: several times slower is code the engine has not compiled.
 * @param {import('../layers/cpu/engine.js').PaceOver[]} paces
 */
function describePace(paces){
    const [most] = [...paces].sort((a, b)=>spentBy(b) - spentBy(a));
    if (most === undefined)
    {
        return '; where its time went is not measured: no slice of it was timed';
    }
    const { translatedMs, interpretedMs, hostMs, instructions, ms, entry, own, ownMs } = most;
    const parts = `; of its busiest executor ${Math.round(translatedMs)} ms in translated code, ${
        Math.round(interpretedMs)} in slices interpreted for a tenth or more, ${
        Math.round(hostMs)} in host calls, the rest between slices`;
    if (!(own > 0))
    {
        return parts;
    }
    const each = (/** @type {number} */ time, /** @type {number} */ count)=>(count > 0
        ? `${(time * 1e6 / count).toFixed(2)} ns` : 'none');
    return `${parts}; ${Math.round(100 * ownMs / ms)} % of ${Math.round(ms)} ms of slices with no`
        + ` call in the region at 0x${entry.toString(16).padStart(8, '0')}, ${each(ownMs, own)} an`
        + ` instruction, the rest ${each(ms - ownMs, instructions - own)}`;
}

/**
 * What a program did between two answers of `app.debug.work()`.
 *
 * @param {any} before @param {any} after
 */
function describeWork(before, after){
    const count = (/** @type {number} */ value)=>(value >= 1e5 ? `${(value / 1e6).toFixed(1)} M`
        : `${Math.round(value)}`);
    /** The most of what grew, by name. @param {[string, number][]} rows @param {number} most */
    const top = (rows, most)=>rows.filter(([, grew])=>grew > 0).sort((a, b)=>b[1] - a[1])
        .slice(0, most).map(([name, grew])=>`${name} ${count(grew)}`).join(', ');
    const had = new Map(before.threads.map((/** @type {any[]} */ [id, , retired])=>[id, retired]));
    const threads = after.threads.map((/** @type {any[]} */ [id, name, retired])=>
        [name, retired - (had.get(id) ?? 0)]);
    const called = new Map(before.calls);
    const calls = after.calls.map((/** @type {[string, number]} */ [name, times])=>
        [name, times - Number(called.get(name) ?? 0)]);
    let all = 0;
    for (const [, times] of calls)
    {
        all += times;
    }
    return `In ${Math.round(after.at - before.at)} ms of it: ${
        count(after.instructions - before.instructions)} instructions, ${
        count(after.interpreted - before.interpreted)} interpreted; ${
        top(threads, THREADS_TOLD) || 'no thread ran'}; ${after.waiting} addresses wait for a`
        + ` translation, ${before.waiting} at its start; ${count(all)} host calls${
            all > 0 ? `: ${top(calls, CALLS_TOLD)}` : ''}; ${
            Math.round(after.roomMs - before.roomMs)} ms waited for pages${
            describePace(after.paces ?? [])}`;
}

/**
 * Says how a stop of `ms` ended: who slept through it, in the order they woke, and what the program
 * did in it.
 *
 * @param {Stop} stop @param {import('../system/sleeps.js').Sleeper[]} sleepers @param {number} ms
 * @param {(() => Promise<any>) | null} did @param {(line: string) => void} say
 */
export function sayOver({ stamp, places, did: before }, sleepers, ms, did, say){
    const slept = sleepers.filter(one=>one.longMs >= SLEPT_MS)
        .sort((a, b)=>msBetween(stamp, a.longWoke) - msBetween(stamp, b.longWoke));
    const line = `frames go on after ${ms.toFixed(0)} ms: ${slept.length === 0
        ? 'no thread had slept through it' : slept.map(one=>`${one.thread} woke ${
            msBetween(stamp, one.longWoke).toFixed(1)} ms after the line above, ${
            one.longMs.toFixed(0)} ms asleep on ${places.word(one.longBy)} (${
            one.longHow})`).join('; then ')}`;
    if (before === null || did === null)
    {
        say(line);
        return;
    }
    void Promise.all([before, did()]).then(([one, two])=>say(`${line}. ${one.why ?? two.why
        ? `What it did is not measured: ${one.why ?? two.why}` : describeWork(one, two)}`));
}

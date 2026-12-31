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
 * Asks what the run's processes did till now (`app.debug.work`), waiting `limit` ms at most for
 * one that answers across a link.
 *
 * @typedef {(limit?: number) => Promise<any>} AskWork
 */

/**
 * A stop told of: when its line was written, the places as they were then, and what the program
 * did till then, null where nobody is asked.
 *
 * @typedef {{ stamp: number, places: { word: (place: number) => string },
 *     did: Promise<any> | null }} Stop
 */

/** `work` asked, what it fails with an answer too. @param {AskWork} work @returns {AskWork} */
export const askedOf = work=>limit=>work(limit).catch(e=>({ why: String(e?.message ?? e) }));

/** The most threads and host calls a line names. */
const [THREADS_TOLD, CALLS_TOLD] = [3, 3];
/** How long a process across a link is waited for once the stop is over. */
const ANSWER_MS = 3000;

const count = (/** @type {number} */ value)=>(value >= 1e5 ? `${(value / 1e6).toFixed(1)} M`
    : `${Math.round(value)}`);

/** @param {import('../layers/cpu/engine.js').PaceOver} pace */
const spentBy = pace=>pace.translatedMs + pace.interpretedMs + pace.hostMs;

/**
 * What the time of the busiest executor went to, and the region it was in most with the pace of its
 * code beside that of the rest: several times slower is code the engine has not compiled.
 * @param {import('../layers/cpu/engine.js').PaceOver[] | null} paces  null: not told in time
 */
function describePace(paces){
    if (paces === null)
    {
        return '; where its time went is not measured: its executors did not answer in time';
    }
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
 * What a process did between two of its answers, and how much that is in instructions, or null
 * where nothing counted grew.
 *
 * @param {any} before @param {any} after
 */
function describeProcess(before, after){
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
    const ran = after.instructions - before.instructions;
    if (ran === 0 && all === 0 && after.roomMs === before.roomMs)
    {
        return null;
    }
    return { ran, text: `${count(ran)} instructions, ${
        count(after.interpreted - before.interpreted)} interpreted; ${
        top(threads, THREADS_TOLD) || 'no thread ran'}; ${after.waiting} addresses wait for a`
        + ` translation, ${before.waiting} at its start; ${count(all)} host calls${
            all > 0 ? `: ${top(calls, CALLS_TOLD)}` : ''}; ${
            Math.round(after.roomMs - before.roomMs)} ms waited for pages${
            describePace(after.paces)}` };
}

/**
 * What the run's processes did between two answers of `app.debug.work()`, each for itself, the
 * one that ran most first. Where nothing at all grew that is no measure of a program that did
 * nothing: it is said what was asked, and what each had counted till then.
 *
 * @param {any} before @param {any} after
 */
function describeWork(before, after){
    const had = new Map(before.processes.map((/** @type {any} */ one)=>[one.id, one]));
    let longest = 0;
    let grew = false;
    const told = after.processes.map((/** @type {any} */ one)=>{
        const name = `${one.image.split(/[\\/]/).pop()} (${one.id})`;
        const then = had.get(one.id);
        const why = one.why ?? then?.why ?? (then ? null : 'it began after the stop did');
        if (why)
        {
            const line = `${name} not measured, ${why}`;
            return { ran: -2, line, still: line };
        }
        const ms = Math.round(one.at - then.at);
        longest = Math.max(longest, ms);
        const did = describeProcess(then, one);
        grew ||= did !== null;
        return { ran: did?.ran ?? -1,
            line: `${name} in ${ms} ms of it: ${did?.text ?? 'nothing counted grew'}`,
            still: `${name} has ${one.threads.length} threads and ${
                count(one.instructions)} instructions so far` };
    }).sort((/** @type {any} */ a, /** @type {any} */ b)=>b.ran - a.ran);
    return grew ? told.map((/** @type {any} */ one)=>one.line).join('. ')
        : `What it did is not measured: nothing counted grew in ${longest} ms: ${
            told.map((/** @type {any} */ one)=>one.still).join('; ') || 'no process stands'}`;
}

/**
 * Says how a stop of `ms` ended: who slept through it, in the order they woke, and what the program
 * did in it.
 *
 * @param {Stop} stop @param {import('../system/sleeps.js').Sleeper[]} sleepers @param {number} ms
 * @param {AskWork | null} did @param {(line: string) => void} say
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
    const last = did(ANSWER_MS);
    // One not told yet when the later is has nothing to be held against.
    const first = Promise.race([before,
        last.then(()=>({ why: 'the answer of its start came no sooner than that of its end' }))]);
    void Promise.all([first, last]).then(([one, two])=>say(`${line}. ${one.why ?? two.why
        ? `What it did is not measured: ${one.why ?? two.why}` : describeWork(one, two)}`));
}

#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What V8 compiled at a wasm function's first call, on the thread that called it: the time by
 * thread, the largest functions, and the stretches where many or large ones came together, from
 * the browser's own trace; with the run's report, which of the scheduler's long slices they were.
 *
 *   node tools/read/first-calls.mjs <trace.json> [<report base>] [--window 300] [--top 5]
 *
 * The trace is Chromium's, asked for as `game.mjs --chrome-flag FLAG` once for each of
 * `--trace-startup=v8.wasm,disabled-by-default-v8.wasm.detailed`, `--trace-startup-format=json`,
 * `--trace-startup-record-mode=record-as-much-as-possible`, `--trace-startup-file=FILE` and
 * `--trace-startup-duration=SECONDS`: written once the seconds are over, so the run is longer.
 * The report base is `tools/run/reports/game-<stamp>` of a run with
 * `--journal kernel.slice=debug`.
 */

import { readFileSync } from 'node:fs';
import { isMain, option } from '../lib/common.mjs';
import { slicesOf } from './long-frames.mjs';

/**
 * @typedef {{ at: number, ms: number, cpu: number, index: number, bytes: number }} FirstCall
 *     A function compiled as it was first called: when, on the trace's clock, how long, the
 *     processor time of it, its index in its module and its body's bytes.
 * @typedef {{ from: number, to: number, ms: number, calls: FirstCall[] }} Stretch
 */

/**
 * The first calls of a trace by thread, each thread's in order.
 * @param {any[]} events @returns {Map<string, FirstCall[]>}
 */
export function firstCallsOf(events){
    /** @type {Map<string, FirstCall[]>} */
    const threads = new Map();
    const ofThread = (/** @type {any} */ event)=>`${event.pid}:${event.tid}`;
    const complete = events.filter(event=>event.ph === 'X');
    for (const event of complete.filter(one=>one.name === 'wasm.CompileLazy'))
    {
        const calls = threads.get(ofThread(event)) ?? [];
        threads.set(ofThread(event), calls);
        calls.push({ at: event.ts / 1000, ms: event.dur / 1000, cpu: (event.tdur ?? 0) / 1000,
            index: event.args?.func_index ?? -1, bytes: 0 });
    }
    for (const calls of threads.values())
    {
        calls.sort((one, two)=>one.at - two.at);
    }
    // The body's size is told by the compile inside the call.
    for (const event of complete.filter(one=>one.name === 'wasm.CompileBaseline'))
    {
        const calls = threads.get(ofThread(event)) ?? [];
        const at = event.ts / 1000;
        let low = 0;
        let high = calls.length;
        while (low < high)
        {
            const middle = (low + high) >> 1;
            if (calls[middle].at <= at)
            {
                low = middle + 1;
            }
            else
            {
                high = middle;
            }
        }
        const call = calls[low - 1];
        if (call !== undefined && at < call.at + call.ms)
        {
            call.bytes = event.args?.bodySize ?? 0;
        }
    }
    return threads;
}

/** The ms of `calls`, in order, inside `from` to `to`.
 * @param {FirstCall[]} calls @param {number} from @param {number} to */
export const msWithin = (calls, from, to)=>calls.reduce((sum, { at, ms })=>
    sum + Math.max(0, Math.min(to, at + ms) - Math.max(from, at)), 0);

/**
 * The `top` stretches of `span` ms that held the most of a thread's first calls, none over another.
 * @param {FirstCall[]} calls @param {number} span @param {number} top @returns {Stretch[]}
 */
export function densest(calls, span, top){
    const stretches = calls.map(({ at })=>{
        const inside = calls.filter(one=>one.at + one.ms > at && one.at < at + span);
        return { from: at, to: at + span, ms: msWithin(inside, at, at + span), calls: inside };
    }).sort((one, two)=>two.ms - one.ms);
    /** @type {Stretch[]} */
    const chosen = [];
    for (const one of stretches)
    {
        if (chosen.length < top
            && chosen.every(other=>one.to <= other.from || one.from >= other.to))
        {
            chosen.push(one);
        }
    }
    return chosen;
}

/** Slices this long and longer say where the two clocks meet. */
const FIT_MS = 60;

/**
 * The journal's clock on the trace's, which nothing in either tells: the offset under which the
 * long slices hold the most of a thread's first calls, and the thread.
 *
 * @param {Map<string, FirstCall[]>} threads
 * @param {{ startedAt: number, ms: number }[]} slices
 * @returns {{ thread: string, offset: number, held: number, of: number } | null}
 *     `held` ms of first calls in the long slices' `of` ms; null without a long slice.
 */
export function fitted(threads, slices){
    const long = slices.filter(({ ms })=>ms >= FIT_MS);
    const of = long.reduce((sum, { ms })=>sum + ms, 0);
    /** @type {{ thread: string, offset: number, held: number, of: number } | null} */
    let best = null;
    for (const [thread, calls] of threads)
    {
        const large = [...calls].sort((one, two)=>two.ms - one.ms).slice(0, 60);
        for (const call of large)
        {
            for (const slice of long)
            {
                // The call ends with the slice, or begins with it.
                for (const offset of [call.at - slice.startedAt,
                    call.at + call.ms - slice.startedAt - slice.ms])
                {
                    const held = long.reduce((sum, { startedAt, ms })=>
                        sum + msWithin(large, startedAt + offset, startedAt + offset + ms), 0);
                    if (held > (best?.held ?? 0))
                    {
                        best = { thread, offset, held, of };
                    }
                }
            }
        }
    }
    return best && { ...best, held: long.reduce((sum, { startedAt, ms })=>sum + msWithin(
        threads.get(/** @type {any} */ (best).thread) ?? [], startedAt + /** @type {any} */ (best)
            .offset, startedAt + /** @type {any} */ (best).offset + ms), 0) };
}

/** Whole from ten up, a decimal under it: many small functions are not many of nothing.
 * @param {number} value */
export const short = value=>value.toFixed(value < 9.95 ? 1 : 0);

/** @param {FirstCall[]} calls */
const largest = calls=>[...calls].sort((one, two)=>two.ms - one.ms).slice(0, 5).map(one=>
    `#${one.index} ${short(one.bytes / 1024)} KB ${short(one.ms)} ms (cpu ${
        short(one.cpu)})`).join(', ');

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const [file, report] = argv.filter((arg, at)=>!arg.startsWith('--')
        && !(argv[at - 1] ?? '').startsWith('--'));
    const read = JSON.parse(readFileSync(file, 'utf8'));
    const threads = firstCallsOf(Array.isArray(read) ? read : read.traceEvents);
    if (threads.size === 0)
    {
        throw new Error(`${file}: no function compiled at its first call, or not traced: the`
            + ' categories v8.wasm and disabled-by-default-v8.wasm.detailed tell of them');
    }
    const span = Number(option(argv, '--window') ?? 300);
    const top = Number(option(argv, '--top') ?? 5);
    const began = Math.min(...[...threads.values()].map(calls=>calls[0].at));
    for (const [thread, calls] of threads)
    {
        console.log(`thread ${thread}: ${calls.length} first calls, ${
            msWithin(calls, -Infinity, Infinity).toFixed(0)} ms; the longest ${largest(calls)}`);
        for (const one of densest(calls, span, top))
        {
            console.log(`  ${((one.from - began) / 1000).toFixed(2).padStart(8)} s: ${
                short(one.ms)} of ${span} ms in ${one.calls.length}: ${largest(one.calls)}`);
        }
    }
    if (report !== undefined)
    {
        const slices = slicesOf(readFileSync(`${report}-journal.txt`, 'utf8'));
        const fit = fitted(threads, slices);
        if (fit === null)
        {
            console.log(`slices: none of ${FIT_MS} ms, nothing to lay the trace beside`);
        }
        else
        {
            console.log(`slices of ${FIT_MS} ms and more: ${fit.held.toFixed(0)} of their ${
                fit.of.toFixed(0)} ms in first calls of thread ${fit.thread}, the clocks laid`
                + ' where that is most');
            const calls = threads.get(fit.thread) ?? [];
            for (const { startedAt, ms, thread, instructions } of slices
                .filter(one=>one.ms >= FIT_MS).sort((one, two)=>two.ms - one.ms).slice(0, 4 * top))
            {
                const from = startedAt + fit.offset;
                const inside = calls.filter(one=>one.at + one.ms > from && one.at < from + ms);
                const named = inside.length > 0 ? `: ${largest(inside)}` : '';
                console.log(`  ${(startedAt / 1000).toFixed(2).padStart(8)} s ${thread} ${
                    ms.toFixed(0)} ms, ${instructions} instructions: ${
                    msWithin(calls, from, from + ms).toFixed(0)} ms in ${
                    inside.length} first calls${named}`);
            }
        }
    }
}

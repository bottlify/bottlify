/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether the timers of an engine's threads come: a thread that never goes back to its event loop
 * runs none, nor its messages, nor the collector's own work there. A script put before a worker's
 * (`tickScript`) says it is alive ten times a second over a channel of its own; who listens
 * (`listenToTicks`) counts what came and the longest silence.
 */

/** Between two ticks, ms. */
export const TICK_MS = 100;
const CHANNEL = 'bottlify-ticks';

/** Of a thread named so. @param {string} name */
export const tickScript = name=>`{ const told = new BroadcastChannel('${CHANNEL}');
setInterval(()=>told.postMessage('${name}'), ${TICK_MS}); }\n`;

/**
 * @typedef {{ ticks: number, longestMs: number, silentMs: number }} Ticks  what came, the longest
 *     time between two, the one going on among them, and how long that one is
 */

/**
 * Ticks counted by thread, from the first of each.
 * @returns {{ came: (name: string, now: number) => void,
 *     read: (now: number) => Record<string, Ticks> }}
 */
export function countTicks(){
    /** @type {Map<string, { ticks: number, longest: number, last: number }>} */
    const by = new Map();
    return {
        came(name, now){
            const one = by.get(name) ?? { ticks: 0, longest: 0, last: now };
            by.set(name, one);
            one.ticks++;
            one.longest = Math.max(one.longest, now - one.last);
            one.last = now;
        },
        read: now=>Object.fromEntries([...by].map(([name, { ticks, longest, last }])=>[name, {
            ticks, longestMs: Math.round(Math.max(longest, now - last)),
            silentMs: Math.round(now - last) }])),
    };
}

/** A page's, listening. */
export function listenToTicks(){
    const count = countTicks();
    new BroadcastChannel(CHANNEL).onmessage = ({ data })=>count.came(data, performance.now());
    return { read: ()=>count.read(performance.now()) };
}

/**
 * What a timer of a thread's own says of its others, by the times it came at.
 * @param {number[]} came  ms @param {number} every  what it was set to
 */
export function describeTimer(came, every){
    if (came.length < 2)
    {
        return `timers of the engine's thread: not measured, ${came.length} came of one set to ${
            every / 1000} s`;
    }
    const gaps = came.slice(1).map((at, n)=>at - came[n]);
    const longest = Math.max(...gaps);
    const due = Math.round((came[came.length - 1] - came[0]) / every);
    return `timers of the engine's thread: ${gaps.length} came of ${due} due, silent for ${
        (longest / 1000).toFixed(1)} s at the longest, from ${
        (came[gaps.indexOf(longest)] / 1000).toFixed(0)} s on`;
}

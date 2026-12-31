/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where the engine's thread spends the play of the Direct3D 8 and 9 command rings, while asked
 * for (`ringPlay`, a debugging switch on a running program): what asked for each play and what
 * it took, and of a run its objects found, its calls made and the rest, which is the recording
 * of it for the graphics worker. Off, it costs a look at `on`. One for the thread, whatever
 * devices there are, so that its parts are of the same runs.
 *
 * cold: works only while the switch is on, for a report.
 */

import { countCalls } from '../d3d8/commands.js';

/** One run in this many has its calls timed: a clock read a call weighs as much as some. */
const TIMED_RUN = 16;

/**
 * @typedef {{ plays: number, calls: number, ms: number }} Asked  plays of a ring, their calls
 * @typedef {{ calls: number, timed: number, timedMs: number }} Kind  calls of one name, and of
 *     them those timed and for how long
 */

export class RingTally {
    on = false;
    since = 0;
    runs = 0;
    objectsMs = 0;
    callsMs = 0;
    wholeMs = 0;
    /** @type {Record<string, Asked>} */
    asked = {};
    /** How often each came for the ring, with something in it or not. @type {Record<string, number>} */
    crossings = {};
    /** Draws by which of their buffers the program may write. @type {Record<string, number>} */
    draws = {};
    /** Of them those from buffers neither locked nor written where read since the last draw.
     * @type {Record<string, number>} */
    unfed = {};
    /** @type {Record<string, Kind>} */
    kinds = {};
    /** When what is being told of began: a run's part, its calls, the last call timed. */
    whole = 0;
    part = 0;
    clock = 0;
    /** Runs open, one within another: the inner one is in the outer one's time. */
    depth = 0;

    /** Buffers under a lock that may write since the last draw from them. @type {WeakSet<object>} */
    #locked = new WeakSet();

    /** @param {() => number} [now] */
    constructor(now = ()=>performance.now()){
        this.now = now;
    }

    /** @param {object} buffer */
    locked(buffer){
        this.#locked.add(buffer);
    }

    /** Whether one was, forgotten by the asking: a draw reads it. @param {any} buffer */
    wasLocked(buffer){
        return !!buffer && this.#locked.delete(buffer);
    }

    clear(){
        this.since = this.now();
        this.runs = this.objectsMs = this.callsMs = this.wholeMs = this.depth = 0;
        this.asked = {};
        this.crossings = {};
        this.draws = {};
        this.unfed = {};
        this.kinds = {};
        countCalls(null);
    }

    /**
     * The engine reached by what may ask for the ring: a call of the program's no routine in the
     * guest answers, by its name, most of all.
     * @param {string} why
     */
    crossed(why){
        this.crossings[why] = (this.crossings[why] ?? 0) + 1;
    }

    /**
     * A draw recorded, its buffers the program may be writing named.
     *
     * @param {string} written @param {boolean} fed  one of them was locked since the last draw
     *     from it, or what it reads of them written
     */
    drew(written, fed){
        this.draws[written] = (this.draws[written] ?? 0) + 1;
        this.unfed[written] = (this.unfed[written] ?? 0) + (fed ? 0 : 1);
    }

    /**
     * A ring played by `play`, whose calls `taken` counts.
     * @param {string} why @param {() => void} play @param {() => number} taken
     */
    played(why, play, taken){
        const began = this.now();
        const before = taken();
        play();
        const calls = taken() - before;
        const asked = this.asked[why] ??= { plays: 0, calls: 0, ms: 0 };
        asked.plays++;
        asked.calls += calls;
        asked.ms += this.now() - began;
    }

    // A run told part by part, so that nothing is made for it while the tally is off.

    /** A run begins: its objects are looked for. */
    finding(){
        if (this.on && this.depth++ === 0)
        {
            this.whole = this.now();
        }
    }

    /** They are found, and its device given it. */
    making(){
        if (this.on && this.depth === 1)
        {
            const now = this.now();
            this.objectsMs += now - this.whole;
            this.whole = now;
            countCalls(this);
        }
    }

    /** The device is done with it: its calls made, and recorded where it records. */
    handed(){
        if (this.on && --this.depth === 0)
        {
            countCalls(null);
            this.runs++;
            this.wholeMs += this.now() - this.whole;
        }
    }

    /** The run's calls begin (`runCommands`). */
    begin(){
        this.part = this.clock = this.now();
    }

    /** One of them made. @param {string} name */
    made(name){
        const kind = this.kinds[name] ??= { calls: 0, timed: 0, timedMs: 0 };
        kind.calls++;
        if (this.runs % TIMED_RUN === 0)
        {
            const now = this.now();
            kind.timed++;
            kind.timedMs += now - this.clock;
            this.clock = now;
        }
    }

    /** All of them made. */
    end(){
        this.callsMs += this.now() - this.part;
    }

    /** What it came to since it was turned on, to be read before the next run. */
    figures(){
        return { ms: this.now() - this.since, runs: this.runs, objectsMs: this.objectsMs,
            playMs: this.callsMs, recordMs: this.wholeMs - this.callsMs,
            asked: this.asked, crossings: this.crossings, draws: this.draws,
            unfed: this.unfed, kinds: this.kinds };
    }
}

/** This thread's. */
export const ringTally = new RingTally();

/**
 * Turns the tally on, from nothing, or off, or leaves it; answers what it came to until then
 * as a report's lines, or none while it was off.
 *
 * @param {boolean} [on] @param {RingTally} [tally]
 * @returns {string[]}
 */
export function ringPlay(on, tally = ringTally){
    const lines = tally.on ? ringLines(tally.figures()) : [];
    if (on !== undefined)
    {
        tally.on = on;
        tally.clear();
    }
    return lines;
}

/**
 * The figures as lines: per second, and each kind's time from the runs timed.
 * @param {ReturnType<RingTally['figures']>} figures
 */
export function ringLines(figures){
    const { ms, runs, objectsMs, playMs, recordMs, asked, crossings, draws, unfed, kinds }
        = figures;
    if (runs === 0)
    {
        return [`command ring: not measured (no run in ${(ms / 1000).toFixed(1)} s)`];
    }
    const perSecond = (/** @type {number} */ total)=>(total * 1000 / ms).toFixed(1);
    const lines = [`command ring over ${(ms / 1000).toFixed(1)} s, a second: ${perSecond(runs)}`
        + ` runs, objects found ${perSecond(objectsMs)} ms, calls made ${perSecond(playMs)} ms,`
        + ` recorded for the worker ${perSecond(recordMs)} ms`];
    for (const [why, one] of Object.entries(asked).sort((a, b)=>b[1].ms - a[1].ms))
    {
        lines.push(`  played for ${why}: ${perSecond(one.plays)} plays, ${perSecond(one.calls)}`
            + ` calls, ${perSecond(one.ms)} ms`);
    }
    const came = Object.entries(crossings).sort((a, b)=>b[1] - a[1]);
    lines.push(`  came to the engine, a second: ${came.map(([why, count])=>
        `${why} ${perSecond(count)}`).join(', ')}`);
    const drawn = Object.values(draws).reduce((sum, count)=>sum + count, 0);
    lines.push(drawn === 0 ? '  draws from buffers: none' : `  draws from buffers, a second: ${
        perSecond(drawn)}, by which the program may be writing: ${Object.entries(draws)
        .sort((a, b)=>b[1] - a[1]).map(([written, count])=>
            `${written} ${(100 * count / drawn).toFixed(1)} %`).join(', ')}`);
    drawn > 0 && lines.push('  of all of them, from none locked or written since the last draw: '
        + Object.entries(unfed).sort((a, b)=>b[1] - a[1]).map(([written, count])=>
            `${written} ${(100 * count / drawn).toFixed(1)} %`).join(', '));
    // The timed runs' share, laid over all of the kind's calls.
    const costs = Object.entries(kinds).map(([name, kind])=>({ name, ...kind,
        us: kind.timed > 0 ? kind.timedMs * 1000 / kind.timed : null }));
    for (const kind of costs.sort((a, b)=>(b.us ?? 0) * b.calls - (a.us ?? 0) * a.calls))
    {
        lines.push(`  ${kind.name}: ${perSecond(kind.calls)} calls, ${kind.us === null
            ? 'time not measured' : `${kind.us.toFixed(2)} us each (${kind.timed} timed),`
                + ` ${perSecond(kind.us * kind.calls / 1000)} ms`}`);
    }
    return lines;
}

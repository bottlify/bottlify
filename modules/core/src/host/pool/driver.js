/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The pool's driver: from what each process's translation workers did in the
 * last window, which of them a worker joins and which one leaves. A pure
 * function of its state and the sample, so the same decisions are taken in the
 * engine and in a test that replays a recorded load through it.
 *
 * With n processes running: each has its first worker, which the driver never
 * lets go (the pool takes it back from a process that rests). More join a
 * process one at a time when the median load of the workers already working for
 * it -- the share of the window each was busy -- comes to `joinAt`: the median
 * says the work is spread over them and each is near full, so one more takes a
 * share; two at 90 % and 10 % have a median of 50 %, the work does not split,
 * and a third would sit as idle as the second. At most `perProcess` work for
 * one process (the host's concurrency), and at most the run's `capacity` in the
 * pool. A joined worker leaves at once when the process's workers were all idle
 * for a window -- it stopped translating to wait -- and otherwise after
 * `leaveAfterMs` of its median below `leaveBelow`: joining quick, leaving slow,
 * so the pool does not swing.
 *
 * Busy workers are not yet workers that help: on a machine with no core to
 * spare -- four cores, a game loading, the engine's thread, its translator and
 * the browser's own threads taking all of them -- one more worker takes a core
 * from the others, and every region costs more (roadmap/ negative-results.md,
 * 2026-10-07). So each join is a trial: the regions the process's workers emit
 * a second over the `trialWindows` after it are weighed against the rate before
 * it, and unless they rose by `yieldShare` of what one more worker would add at
 * best, the worker leaves and the process keeps that many as its ceiling for
 * the run.
 */

/**
 * @typedef {Object} DriverSettings
 * @property {number} perProcess  workers at most for one process (`hardwareConcurrency`)
 * @property {number} [capacity]  workers at most for the run; perProcess × the processes
 *     sampled when not given
 * @property {number} [joinAt]    the median share at which one more joins
 * @property {number} [leaveBelow]  the median share under which one leaves, in time
 * @property {number} [leaveAfterMs]  how long the median stays under it first
 * @property {number} [idleBelow]  a share this low counts as idle (a process that waits)
 * @property {number} [trialWindows]  windows with work a join is weighed over
 * @property {number} [trialLimit]  windows a join waits for that many; past them it leaves, no
 *     ceiling kept: the work does not last long enough to need it
 * @property {number} [restMs]  after such a join, how long no other is tried
 * @property {number} [yieldShare]  of the gain one more worker brings at best, the share a
 *     join must bring to stay
 */

/**
 * @typedef {Object} ProcessSample  One process, over the last window.
 * @property {number} id
 * @property {number[]} shares  each of its workers' busy share of the window, its first first
 * @property {number} [rate]  regions its workers emitted a second over the window
 */

/**
 * @typedef {{ kind: 'join', process: number } | { kind: 'leave', process: number }} Decision
 *     leave: the process's least busy joined worker (never its first)
 */

/**
 * What the driver keeps of one process.
 *
 * @typedef {Object} Driven
 * @property {number} lowSince  when its median went under `leaveBelow`, while it stays there;
 *     NaN where it is not under
 * @property {number[]} rates  its rates over the last windows, `rateAt` the oldest once full
 * @property {number} rateAt
 * @property {{ workers: number, before: number, rates: number[], windows: number } | null} trial
 *     a join being weighed: how many worked before it, at what rate, the rates of the windows
 *     with work since, and every window since
 * @property {number} ceiling  the workers a trial found it gains nothing past
 * @property {number} restUntil  no join is tried before then
 * @property {number} seen  the look it was sampled at last (`DriverState.look`)
 */

/** @typedef {{ driven: Map<number, Driven>, look: number }} DriverState */

/** @returns {DriverState} */
export function createDriverState(){
    return { driven: new Map(), look: 0 };
}

/** Its median is not low, or is counted from anew. @param {DriverState} state @param {number} id */
export function forgetLow(state, id){
    const driven = state.driven.get(id);
    if (driven)
    {
        driven.lowSince = NaN;
    }
}

/** @param {readonly number[]} values */
const meanOf = values=>{
    let sum = 0;
    for (let i = 0; i < values.length; i++)
    {
        sum += values[i];
    }
    return sum / values.length;
};

/** The values `median` puts in order, kept: it is asked at every window of a run. @type {number[]} */
const ordered = [];

/** @param {readonly number[]} values */
export function median(values){
    const count = values.length;
    if (count === 0)
    {
        return 0;
    }
    for (let i = 0; i < count; i++)
    {
        const value = values[i];
        let at = i;
        for (; at > 0 && ordered[at - 1] > value; at--)
        {
            ordered[at] = ordered[at - 1];
        }
        ordered[at] = value;
    }
    const middle = count >> 1;
    return count % 2 === 1 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
}

/** Those of a window with nothing to change, as nearly all are. @type {readonly Decision[]} */
const NOTHING = Object.freeze([]);

/**
 * The decisions for one window. A process gains or loses one worker at most
 * per window; the pool's ceiling is the run's `capacity`, or `perProcess` × the
 * processes sampled where none is given.
 *
 * It runs twice a second for as long as a program does, so a window that changes nothing
 * makes nothing.
 *
 * @param {DriverState} state
 * @param {readonly ProcessSample[]} processes
 * @param {number} now  the window's end, in milliseconds
 * @param {DriverSettings} settings
 * @returns {readonly Decision[]}
 */
export function decide(state, processes, now, settings){
    const joinAt = settings.joinAt ?? 0.8;
    const leaveBelow = settings.leaveBelow ?? 0.4;
    const leaveAfterMs = settings.leaveAfterMs ?? 3000;
    const idleBelow = settings.idleBelow ?? 0.02;
    const trialWindows = settings.trialWindows ?? 4;
    const trialLimit = settings.trialLimit ?? 8;
    const restMs = settings.restMs ?? 10000;
    const yieldShare = settings.yieldShare ?? 0.5;
    const perProcess = Math.max(1, settings.perProcess);
    const ceiling = settings.capacity ?? perProcess * processes.length;
    const look = ++state.look;
    let working = 0;
    for (let i = 0; i < processes.length; i++)
    {
        working += processes[i].shares.length;
        const driven = state.driven.get(processes[i].id);
        if (driven)
        {
            driven.seen = look;
        }
        else
        {
            state.driven.set(processes[i].id, { lowSince: NaN, rates: [], rateAt: 0, trial: null,
                ceiling: Infinity, restUntil: 0, seen: look });
        }
    }
    if (state.driven.size > processes.length)
    {
        forgetUnseen(state);
    }
    /** @type {Decision[] | null} */
    let decisions = null;
    for (let i = 0; i < processes.length; i++)
    {
        const { id, shares, rate = 0 } = processes[i];
        const driven = /** @type {Driven} */ (state.driven.get(id));
        const middle = median(shares);
        const joined = shares.length - 1;
        // The rate before a join is the mean of the last windows': regions
        // are counted as each batch ends, and one window is lumpy.
        const { rates, trial } = driven;
        const before = rates.length === 0 ? rate : meanOf(rates);
        rates[driven.rateAt] = rate;
        driven.rateAt = (driven.rateAt + 1) % trialWindows;
        if (trial !== null)
        {
            trial.windows++;
        }
        if (trial !== null && trial.windows > trialLimit && trial.rates.length < trialWindows)
        {
            // Too few windows with work to weigh it: the work does not last
            // long enough to need it, which says nothing of a ceiling.
            driven.trial = null;
            driven.restUntil = now + restMs;
            (decisions ??= []).push({ kind: 'leave', process: id });
            working--;
            continue;
        }
        // A trial is weighed only over windows the work lasts: workers that
        // ran out of it say nothing of what one more is worth. Meanwhile it
        // goes by the rules below, and no other joins.
        if (trial !== null && middle >= joinAt)
        {
            trial.rates.push(rate);
            if (trial.rates.length < trialWindows)
            {
                continue;
            }
            driven.trial = null;
            if (meanOf(trial.rates) < trial.before * (1 + yieldShare / trial.workers))
            {
                (decisions ??= []).push({ kind: 'leave', process: id });
                working--;
                driven.ceiling = trial.workers;
            }
            continue;
        }
        if (joined > 0 && allBelow(shares, idleBelow))
        {
            // It stopped translating to wait: every joined worker goes now.
            decisions ??= [];
            for (let n = 0; n < joined; n++)
            {
                decisions.push({ kind: 'leave', process: id });
            }
            working -= joined;
            driven.lowSince = NaN;
            driven.trial = null;
            continue;
        }
        if (middle >= joinAt)
        {
            driven.lowSince = NaN;
            if (trial === null && now >= driven.restUntil
                && shares.length < Math.min(perProcess, driven.ceiling) && working < ceiling)
            {
                (decisions ??= []).push({ kind: 'join', process: id });
                working++;
                driven.trial = { workers: shares.length, before: Math.max(before, rate),
                    rates: [], windows: 0 };
            }
            continue;
        }
        if (joined === 0 || middle >= leaveBelow)
        {
            driven.lowSince = NaN;
        }
        else if (Number.isNaN(driven.lowSince))
        {
            driven.lowSince = now;
        }
        else if (now - driven.lowSince >= leaveAfterMs)
        {
            (decisions ??= []).push({ kind: 'leave', process: id });
            working--;
            driven.trial = null;
            // The next one goes after as long again.
            driven.lowSince = now;
        }
    }
    return decisions ?? NOTHING;
}

/** What is kept of a process no longer sampled goes. @param {DriverState} state */
function forgetUnseen(state){
    for (const [id, driven] of state.driven)
    {
        if (driven.seen !== state.look)
        {
            state.driven.delete(id);
        }
    }
}

/** @param {readonly number[]} shares @param {number} most */
function allBelow(shares, most){
    for (let i = 0; i < shares.length; i++)
    {
        if (!(shares[i] < most))
        {
            return false;
        }
    }
    return true;
}

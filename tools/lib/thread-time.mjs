/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a thread did with its time, by the samples of its CPU profile: worked, looked at a word
 * in a loop until it moved (a spin, which the system counts as work), slept, or had nothing to
 * do. A thread that spins shows as busy in every system monitor, and a profile's own length,
 * sleep with it, was printed as "busy" for months.
 */

/** Functions that sleep in `Atomics.wait`, by their file. */
export const SLEEPS = new Set(['sleepFor bell.js', 'sleepOnce bell.js', 'pause bell.js',
    'await claims.js']);
/** Functions that look at a word in a loop before they sleep, or instead. */
export const SPINS = new Set(['waitFor bell.js']);

/** @typedef {'work' | 'spin' | 'asleep' | 'idle' | 'gc'} Kind */
/** @typedef {{ kinds: Record<Kind, number>, waits: { kind: Kind, by: string, ms: number }[],
 *     named: boolean }} ThreadTime  ms by kind; of a spin and a sleep who asked for them, the most
 *     first; `named`: the waits' own file is in it, as it is not where the page is built */

/** @param {any} frame */
const fileOf = frame=>String(frame.url ?? '').split('/').pop()?.replace(/\?.*$/, '') ?? '';

/** @param {any} frame @returns {Kind} */
export function kindOf(frame){
    const name = String(frame.functionName ?? '');
    const at = `${name} ${fileOf(frame)}`;
    return name === '(idle)' ? 'idle' : name === '(garbage collector)' ? 'gc'
        : SLEEPS.has(at) ? 'asleep' : SPINS.has(at) ? 'spin' : 'work';
}

/**
 * @param {any} profile  Profiler's Profile
 * @returns {ThreadTime}
 */
export function threadTime(profile){
    /** @type {Map<number, any>} */
    const nodes = new Map(profile.nodes.map((/** @type {any} */ node)=>[node.id, node]));
    /** @type {Map<number, number>} */
    const above = new Map(profile.nodes.flatMap((/** @type {any} */ node)=>
        (node.children ?? []).map((/** @type {number} */ child)=>[child, node.id])));
    /** Who asked for a wait: the first above it that is not Cellar's. @param {number} id */
    const asker = id=>{
        let at = above.get(id);
        while (at !== undefined && /\/cellar\/src\//.test(nodes.get(at).callFrame.url ?? ''))
        {
            at = above.get(at);
        }
        const frame = at === undefined ? null : nodes.get(at).callFrame;
        return !frame || frame.functionName === '(root)' ? 'the event loop'
            : `${frame.functionName || '(anonymous)'} ${fileOf(frame)}:${frame.lineNumber + 1}`;
    };
    /** @type {Record<Kind, number>} */
    const kinds = { work: 0, spin: 0, asleep: 0, idle: 0, gc: 0 };
    /** @type {Map<string, { kind: Kind, by: string, ms: number }>} */
    const waits = new Map();
    (profile.samples ?? []).forEach((/** @type {number} */ id, /** @type {number} */ n)=>{
        const ms = (profile.timeDeltas?.[n] ?? 0) / 1000;
        const kind = kindOf(nodes.get(id)?.callFrame ?? {});
        kinds[kind] += ms;
        if (kind === 'spin' || kind === 'asleep')
        {
            const by = asker(id);
            const one = waits.get(kind + by) ?? { kind, by, ms: 0 };
            one.ms += ms;
            waits.set(kind + by, one);
        }
    });
    return { kinds, waits: [...waits.values()].sort((a, b)=>b.ms - a.ms),
        named: [...nodes.values()].some(({ callFrame })=>fileOf(callFrame) === 'bell.js') };
}

/** Askers of waits named in a line. */
const ASKERS = 3;

/** One thread's time in a line, as shares of it. @param {ThreadTime} time */
export function describeThreadTime({ kinds, waits, named }){
    const all = Object.values(kinds).reduce((sum, ms)=>sum + ms, 0);
    if (!(all > 0))
    {
        return 'not measured: no samples';
    }
    const share = (/** @type {number} */ ms)=>`${(100 * ms / all).toFixed(1)} %`;
    /** @param {Kind} kind @param {string} name */
    const waited = (kind, name)=>{
        const by = waits.filter(one=>one.kind === kind && one.ms >= all / 1000).slice(0, ASKERS)
            .map(one=>`${one.by} ${share(one.ms)}`);
        return `${name} ${share(kinds[kind])}${by.length > 0 ? ` (${by.join(', ')})` : ''}`;
    };
    const unnamed = named ? '' : '; no wait of ours is in it: it made none, or the page is built'
        + ' and its spins and sleeps are under WORK';
    return `WORK ${share(kinds.work)}, garbage collector ${share(kinds.gc)}, ${
        waited('spin', 'waiting in a spin')}, ${waited('asleep', 'asleep in a wait')}, idle ${
        share(kinds.idle)}${unnamed}`;
}

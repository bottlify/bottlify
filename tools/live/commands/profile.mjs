/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * `live.mjs profile`: where a thread's time went, from a CPU profile sampled
 * now from a worker of the running launcher, or from a `.cpuprofile` already
 * on disk (`--file`: one this command wrote, a `game.mjs --cpu-profile` run's,
 * one DevTools saved). One reader, three views:
 *
 *   (default)          how much was idle and collection, the functions by self
 *                      and by inclusive time, and every stretch of `--min` ms
 *                      or more outside translated guest code with when it
 *                      began -- the pauses a guest thread waited through;
 *   --callers REGEX    who calls the matching function: the paths up from it,
 *                      folded to `--depth` callers, by the samples under it;
 *   --drops FRAMES     what the dropped frames did that the ordinary ones did
 *                      not: a report's `game-<stamp>-frames.json` laid over the
 *                      profile by its anchor (`ANCHOR` in profile.mjs), each
 *                      function's self ms a frame in the drops against the rest.
 *
 *   node tools/live/live.mjs profile [seconds=20] [worker] [--min 50] [--out FILE|DIR]
 *   node tools/live/live.mjs profile --file F.cpuprofile [--callers REGEX [--depth 4]]
 *       [--drops F-frames.json [--from S] [--to S] [--cause NAME]] [--top 20]
 *
 * Without `worker`, every worker of the page is sampled over the same window
 * (engine, process, each executor, translators, graphics, log), each written
 * to `--out` (dbg/<worker>.cpuprofile), a line each of where its time went
 * (`summary`) printed before the views: a guest thread placed on an executor
 * crosses back to its process for every host call, and only all of them
 * together say who worked and who waited. Executors are named by their index
 * (`executor-e2`, the threads the scheduler last placed there) where they
 * name themselves. `worker` picks one (`graphics`, `executor-e2`, the n-th of
 * a kind as `executor#2`), written to `--out` (dbg/worker.cpuprofile).
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { frameDrops } from '../../../modules/core/src/frame-drops.js';
import { option } from '../../lib/common.mjs';
import { kindOf } from '../../lib/thread-time.mjs';

/** A frame as the views name it. @param {any} frame */
const nameOf = frame=>`${frame.functionName || '(anonymous)'} `
    + `${String(frame.url).split('/').pop()}:${frame.lineNumber + 1}`;

/**
 * Guest code: translated regions and cork's interpreter, the wasm of the
 * page's workers (`wasm://`, or no URL in an older profile), and the call into it.
 *
 * @param {any} frame
 */
const isGuest = frame=>String(frame.url).startsWith('wasm://') || (frame.url === ''
    && /^(r[0-9a-f]{8}|wasm-function|runInteger|x87|js-to-wasm)/.test(frame.functionName));

/** A thread waiting, in a spin or asleep. @param {any} frame */
const isWait = frame=>['spin', 'asleep'].includes(kindOf(frame));

/**
 * Where one worker's sampled time went, as shares of it: busy (not idle);
 * and, by what the sample's stack holds, guest code, a host call out of it
 * (`wasm-to-js`), a wait, the collector. A stack can hold several, so the
 * shares overlap: a host call that waits for an answer is both.
 *
 * @param {any} profile
 * @returns {{ ms: number, busy: number, guest: number, host: number, waiting: number,
 *     gc: number }}
 */
export function summary(profile){
    const byId = new Map(profile.nodes.map((/** @type {any} */ node)=>[node.id, node]));
    /** @type {Map<number, number>} */
    const parent = new Map();
    for (const node of profile.nodes)
    {
        for (const child of node.children ?? [])
        {
            parent.set(child, node.id);
        }
    }
    /** What each node's stack holds, worked out once a node. @type {Map<number, number>} */
    const holds = new Map();
    const GUEST = 1;
    const HOST = 2;
    const WAIT = 4;
    /** @param {number} id @returns {number} */
    const holdsOf = id=>{
        let bits = holds.get(id);
        if (bits === undefined)
        {
            const frame = byId.get(id).callFrame;
            const up = parent.get(id);
            bits = (up === undefined ? 0 : holdsOf(up)) | (isGuest(frame) ? GUEST : 0)
                | (frame.functionName === 'wasm-to-js' ? HOST : 0)
                | (isWait(frame) ? WAIT : 0);
            holds.set(id, bits);
        }
        return bits;
    };
    const sums = { ms: 0, idle: 0, guest: 0, host: 0, waiting: 0, gc: 0 };
    profile.samples.forEach((/** @type {number} */ id, /** @type {number} */ index)=>{
        const ms = (profile.timeDeltas[index] ?? 0) / 1000;
        const name = byId.get(id).callFrame.functionName;
        const bits = holdsOf(id);
        sums.ms += ms;
        sums.idle += name === '(idle)' ? ms : 0;
        sums.gc += name === '(garbage collector)' ? ms : 0;
        sums.guest += bits & GUEST ? ms : 0;
        sums.host += bits & HOST ? ms : 0;
        sums.waiting += bits & WAIT ? ms : 0;
    });
    const total = Math.max(sums.ms, 1e-9);
    return { ms: sums.ms, busy: 100 * (1 - sums.idle / total), guest: 100 * sums.guest / total,
        host: 100 * sums.host / total, waiting: 100 * sums.waiting / total,
        gc: 100 * sums.gc / total };
}

/** @param {string} label @param {ReturnType<typeof summary>} of */
export const summaryLine = (label, of)=>`${label.padEnd(24)} busy ${of.busy.toFixed(0)
    .padStart(3)}%  guest ${of.guest.toFixed(0).padStart(3)}%  wasm-to-js ${of.host.toFixed(0)
    .padStart(3)}%  waiting ${of.waiting.toFixed(0).padStart(3)}%  gc ${of.gc.toFixed(1)
    .padStart(4)}%  of ${(of.ms / 1000).toFixed(1)} s`;

/** @param {Map<string, number>} table @param {number} count */
const top = (table, count)=>[...table].sort((a, b)=>b[1] - a[1]).slice(0, count);

/**
 * The default view: self and inclusive time, and the stretches outside guest code.
 *
 * @param {any} profile @param {{ minMs?: number, top?: number, began?: number }} [options]
 * @returns {string[]}
 */
export function timeView(profile, { minMs = 50, top: count = 20, began } = {}){
    const byId = new Map(profile.nodes.map((/** @type {any} */ node)=>[node.id, node]));
    /** @type {Map<number, number>} */
    const parent = new Map();
    for (const node of profile.nodes)
    {
        for (const child of node.children ?? [])
        {
            parent.set(child, node.id);
        }
    }
    /** @type {Map<string, number>} */
    const self = new Map();
    /** @type {Map<string, number>} */
    const inclusive = new Map();
    /** @type {{ at: number, ms: number, self: Map<string, number> }[]} */
    const stretches = [];
    /** @type {{ at: number, ms: number, self: Map<string, number> } | null} */
    let stretch = null;
    let clock = 0;
    let idle = 0;
    let collection = 0;
    profile.samples.forEach((/** @type {number} */ id, /** @type {number} */ index)=>{
        const ms = (profile.timeDeltas[index] ?? 0) / 1000;
        clock += ms;
        const frame = byId.get(id).callFrame;
        const name = nameOf(frame);
        self.set(name, (self.get(name) ?? 0) + ms);
        idle += frame.functionName === '(idle)' ? ms : 0;
        collection += frame.functionName === '(garbage collector)' ? ms : 0;
        const seen = new Set();
        for (let at = id; at !== undefined; at = parent.get(at))
        {
            const outer = nameOf(byId.get(at).callFrame);
            if (!seen.has(outer))
            {
                seen.add(outer);
                inclusive.set(outer, (inclusive.get(outer) ?? 0) + ms);
            }
        }
        if (isGuest(frame) || frame.functionName === '(idle)')
        {
            if (stretch && stretch.ms >= minMs)
            {
                stretches.push(stretch);
            }
            stretch = null;
            return;
        }
        stretch ??= { at: clock, ms: 0, self: new Map() };
        stretch.ms += ms;
        stretch.self.set(name, (stretch.self.get(name) ?? 0) + ms);
    });
    // The window can end inside a stretch: it is one all the same.
    const last = /** @type {{ at: number, ms: number, self: Map<string, number> } | null} */ (
        stretch);
    if (last && last.ms >= minMs)
    {
        stretches.push(last);
    }
    const total = Math.max(clock, 1e-9);
    const share = (/** @type {number} */ ms)=>`${(100 * ms / total).toFixed(1).padStart(5)}%`;
    const when = (/** @type {number} */ at)=>(began === undefined ? `${(at / 1000).toFixed(1)} s`
        : new Date(began + at).toLocaleTimeString());
    return [
        `${clock.toFixed(0)} ms sampled: idle ${share(idle)},`
            + ` garbage collection ${share(collection)}`,
        'self:', ...top(self, count).map(([name, ms])=>`  ${share(ms)}  ${name}`),
        'inclusive:', ...top(inclusive, count).map(([name, ms])=>`  ${share(ms)}  ${name}`),
        `stretches of ${minMs} ms or more outside guest code: ${stretches.length}`,
        ...stretches.slice(0, count).map(({ at, ms, self: own })=>
            `  ${when(at)} ${ms.toFixed(0)} ms: `
            + top(own, 4).map(([name, spent])=>`${name}=${spent.toFixed(0)}`).join(', ')),
    ];
}

/**
 * Who calls the functions whose name matches: the time of every sample whose
 * stack holds a matching frame counts once, for the callers above the innermost
 * such frame. Weighed by time, as the default view's self time is: samples come
 * at uneven intervals, and a count of them disagrees with the time they stand for.
 *
 * @param {any} profile @param {RegExp} wanted @param {{ depth?: number, top?: number }} [options]
 * @returns {string[]}
 */
export function callersView(profile, wanted, { depth = 4, top: count = 15 } = {}){
    const nodes = new Map(profile.nodes.map((/** @type {any} */ node)=>[node.id, node]));
    /** @type {Map<number, number>} */
    const parents = new Map();
    for (const node of profile.nodes)
    {
        for (const child of node.children ?? [])
        {
            parents.set(child, node.id);
        }
    }
    /** @type {Map<number, number>} */
    const hits = new Map();
    let total = 0;
    profile.samples.forEach((/** @type {number} */ id, /** @type {number} */ index)=>{
        const ms = (profile.timeDeltas?.[index] ?? 1000) / 1000;
        hits.set(id, (hits.get(id) ?? 0) + ms);
        total += ms;
    });
    total = Math.max(total, 1e-9);
    /** @type {Map<string, number>} */
    const paths = new Map();
    let matched = 0;
    for (const [id, samples] of hits)
    {
        let at = /** @type {number | undefined} */ (id);
        while (at !== undefined && !wanted.test(nameOf(nodes.get(at).callFrame)))
        {
            at = parents.get(at);
        }
        if (at === undefined)
        {
            continue;
        }
        matched += samples;
        const chain = [];
        for (let up = parents.get(at); up !== undefined && chain.length < depth;
            up = parents.get(up))
        {
            chain.push(nameOf(nodes.get(up).callFrame));
        }
        const key = chain.join('  <  ');
        paths.set(key, (paths.get(key) ?? 0) + samples);
    }
    return [`${wanted.source}: ${matched.toFixed(0)} of ${total.toFixed(0)} ms`
        + ` (${(matched / total * 100).toFixed(1)}%)`,
    ...top(paths, count).map(([key, ms])=>
        `  ${(ms / total * 100).toFixed(1).padStart(5)}%  ${key}`)];
}

/**
 * What the dropped frames did that the ordinary ones of the same stretch did not.
 *
 * @param {any} profile @param {any[]} frames
 * @param {{ from?: number, to?: number, cause?: string | null, top?: number }} [options]
 * @returns {string[]}
 */
export function dropsView(profile, frames, options = {}){
    const { from = 0, to = Infinity, cause = null, top: count = 25 } = options;
    if (typeof profile.bottlifyAnchor !== 'number')
    {
        return ['not measured: the profile has no anchor (profile.mjs sets one on a harness run)'];
    }
    if (!frames.every(frame=>typeof frame.startedAt === 'number'))
    {
        return ['not measured: the frames have no start times'];
    }
    const nodes = new Map(profile.nodes.map((/** @type {any} */ node)=>[node.id, node]));
    /** Each sample's time on the profile's clock, in microseconds. */
    const times = [];
    let clock = profile.startTime;
    for (let i = 0; i < profile.samples.length; i++)
    {
        clock += profile.timeDeltas[i] ?? 0;
        times.push(clock);
    }
    const anchorAt = profile.samples.findIndex((/** @type {number} */ id)=>
        nodes.get(id).callFrame.functionName === '__bottlifyAnchor__');
    if (anchorAt < 0)
    {
        return ['not measured: the anchor was never sampled'];
    }
    // Microseconds on the profile's clock at the worker's performance.now() of 0.
    const offset = times[anchorAt] - profile.bottlifyAnchor * 1000;
    let at = 0;
    const timed = frames.map(frame=>{
        at += frame.ms;
        return { ...frame, at };
    });
    const stretch = timed.filter(frame=>frame.at >= from * 1000 && frame.at < to * 1000
        && frame.ms < 1000);
    const report = frameDrops(stretch);
    const dropped = new Set(report.drops.filter(drop=>cause === null || drop.cause === cause)
        .map(drop=>drop.index));
    const anyDrop = new Set(report.drops.map(drop=>drop.index));
    /** Self ms a frame by function, over a set of frames. @param {any[]} chosen */
    const selfTime = chosen=>{
        /** @type {Map<string, number>} */
        const by = new Map();
        let total = 0;
        for (const frame of chosen)
        {
            const start = offset + frame.startedAt * 1000;
            const end = start + frame.ms * 1000;
            let lo = 0;
            let hi = times.length;
            while (lo < hi)
            {
                const mid = (lo + hi) >> 1;
                if (times[mid] < start)
                {
                    lo = mid + 1;
                }
                else
                {
                    hi = mid;
                }
            }
            for (let i = lo; i < times.length && times[i] < end; i++)
            {
                const ms = (profile.timeDeltas[i + 1] ?? 0) / 1000;
                const key = nameOf(nodes.get(profile.samples[i]).callFrame);
                by.set(key, (by.get(key) ?? 0) + ms);
                total += ms;
            }
        }
        const many = Math.max(1, chosen.length);
        return { by: new Map([...by].map(([key, ms])=>[key, ms / many])), total: total / many };
    };
    const drops = selfTime(stretch.filter(frame=>dropped.has(frame.index)));
    const ordinary = selfTime(stretch.filter(frame=>!anyDrop.has(frame.index)));
    const keys = new Set([...drops.by.keys(), ...ordinary.by.keys()]);
    const rows = [...keys].map(key=>/** @type {[string, number]} */ ([key,
        (drops.by.get(key) ?? 0) - (ordinary.by.get(key) ?? 0)]))
        .sort((one, two)=>two[1] - one[1]).slice(0, count);
    return [`${stretch.length} frames, ${dropped.size} drops${cause ? ` (${cause})` : ''};`
        + ` sampled ${drops.total.toFixed(2)} ms a drop,`
        + ` ${ordinary.total.toFixed(2)} ms an ordinary frame`,
    '  extra ms a drop  drop  ordinary  function',
    ...rows.map(([key, extra])=>`  ${extra.toFixed(3).padStart(14)}`
        + `  ${(drops.by.get(key) ?? 0).toFixed(3).padStart(6)}`
        + `  ${(ordinary.by.get(key) ?? 0).toFixed(3).padStart(8)}  ${key}`)];
}

/**
 * Samples workers of the running launcher over one window: every one, or the
 * one `which` names (a label, or a kind with `#n` for the n-th).
 *
 * @param {number} seconds @param {string} [which]
 */
async function sample(seconds, which){
    const { connect } = await import('../../lib/connect.mjs');
    const { cdp, namedWorkers } = await connect();
    const all = await namedWorkers();
    const [wanted, nth] = (which ?? '').split('#');
    const chosen = !which ? all : all.filter(one=>one.label === which).slice(0, 1);
    if (which && chosen.length === 0)
    {
        const kind = all.filter(worker=>worker.url.includes(wanted));
        const one = kind[Math.max(1, Number(nth ?? 1)) - 1];
        chosen.push(...one ? [one] : []);
    }
    if (chosen.length === 0)
    {
        throw new Error(`no worker${which ? ` matching ${which}` : ''} in the page`);
    }
    for (const worker of chosen)
    {
        await cdp.send('Profiler.enable', {}, worker.sessionId);
        await cdp.send('Profiler.setSamplingInterval', { interval: 250 }, worker.sessionId);
    }
    const began = Date.now();
    await Promise.all(chosen.map(worker=>cdp.send('Profiler.start', {}, worker.sessionId)));
    await new Promise(done=>setTimeout(done, seconds * 1000));
    const stopped = await Promise.all(chosen.map(worker=>
        cdp.send('Profiler.stop', {}, worker.sessionId).catch((/** @type {any} */ error)=>({
            error: String(error?.message ?? error) }))));
    return chosen.map((worker, at)=>({ ...worker, began, profile: stopped[at].profile ?? null,
        error: stopped[at].error ?? null, file: '' }));
}

/** @param {string[]} args */
export async function run(args){
    const flagged = new Set(['--file', '--callers', '--depth', '--drops', '--from', '--to',
        '--cause', '--top', '--min', '--out']);
    const positional = args.filter((arg, at)=>!arg.startsWith('--') && !flagged.has(args[at - 1]));
    const file = option(args, '--file');
    const callers = option(args, '--callers');
    const drops = option(args, '--drops');
    const one = Boolean(file || positional[1]);
    const count = Number(option(args, '--top', one ? '20' : '8'));
    /** @param {any} profile @param {number} [began] */
    const view = (profile, began)=>(callers ? callersView(profile, new RegExp(callers),
        { depth: Number(option(args, '--depth', '4')), top: count })
        : drops ? dropsView(profile, JSON.parse(readFileSync(drops, 'utf8')), {
            from: Number(option(args, '--from', '0')), to: Number(option(args, '--to', 'Infinity')),
            cause: option(args, '--cause') ?? null, top: count })
            : timeView(profile, { minMs: Number(option(args, '--min', '50')), top: count, began }));
    if (file)
    {
        const profile = JSON.parse(readFileSync(file, 'utf8'));
        console.log(`${file}:`);
        console.log(summaryLine('summary', summary(profile)));
        view(profile).forEach(line=>console.log(line));
        return;
    }
    const sampled = await sample(Number(positional[0] ?? 20), positional[1]);
    const out = option(args, '--out', one ? 'dbg/worker.cpuprofile' : 'dbg') ?? 'dbg';
    /** @param {{ label: string, threads: string[] }} worker */
    const name = worker=>`${worker.label}${worker.threads.length > 0
        ? ` (${worker.threads.join(', ')})` : ''}`;
    for (const worker of sampled)
    {
        worker.file = one ? out : join(out, `${worker.label}.cpuprofile`);
        if (worker.profile)
        {
            mkdirSync(dirname(worker.file), { recursive: true });
            writeFileSync(worker.file, JSON.stringify(worker.profile));
        }
        console.log(worker.profile ? summaryLine(name(worker), summary(worker.profile))
            : `${name(worker).padEnd(24)} not measured: ${worker.error}`);
    }
    for (const worker of sampled.filter(each=>each.profile))
    {
        console.log(`\n${name(worker)} ${worker.url} (written to ${worker.file}):`);
        view(worker.profile, worker.began).forEach(line=>console.log(line));
    }
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where every thread of a page stands, told from outside of it: V8's debugger stops a thread for
 * a moment even in `Atomics.wait`, and a stopped wait shows the word it waits on. Nothing in the
 * engine is asked, so its own thread may be the one that stands.
 *
 * A thread with nothing to run has no frames: it is in its event loop, waiting for a message or
 * for `Atomics.waitAsync`, and which of them is not told here.
 */

import { setTimeout as sleep } from 'node:timers/promises';
import { CdpEndpoint } from './cdp.mjs';

/** Between two looks at a thread: a wait seen in both has lasted so long. */
const APART_MS = 1200;
/** How long a thread has to stop: one that runs nothing never does. */
const STOP_MS = 700;
/** Frames told of a thread, its waits' own aside. */
const TOLD = 5;
/** What a frame of a wait knows of it (Cellar's bell.js: `waitFor`, `sleepFor`, `sleepOnce`). */
const WORD = `({ at: words.byteOffset + 4 * (typeof index === 'undefined' ? bell : index),
    seen: seen | 0, now: Atomics.load(words, typeof index === 'undefined' ? bell : index),
    left: typeof deadline === 'undefined' || deadline === Infinity ? null
        : Math.round(deadline - clock.now()) })`;

/**
 * @typedef {object} Look
 * @property {string[]} frames  functions, the innermost first, the waits' own left out
 * @property {{ at: number, seen: number, now: number, left: number | null } | null} word  waited on
 * @property {boolean} asleep  in `Atomics.wait`, not looking at the word in a loop
 */
/** @typedef {{ at: number, ms: number }} Hold  a time a thread was kept still: when, by its own
 *     clock, and for how long */
/** @typedef {{ name: string, looks: (Look | null)[], holds?: Hold[] }} Thread  a look null: it
 *     ran nothing */

/** @param {string} url */
const fileOf = url=>url.split('/').pop()?.replace(/\?.*$/, '') ?? '';

/**
 * Looks at every worker of a page twice. A connection of its own, so what else is attached to
 * the page keeps its settings.
 *
 * @param {string} browserWs @param {string} pageUrl
 * @returns {Promise<Thread[]>}
 */
export async function lookAtThreads(browserWs, pageUrl){
    const cdp = new CdpEndpoint(browserWs);
    await cdp.open();
    try
    {
        const { targetInfos } = await cdp.send('Target.getTargets');
        const page = targetInfos.find((/** @type {any} */ one)=>one.type === 'page'
            && one.url === pageUrl);
        if (!page)
        {
            throw new Error(`no page ${pageUrl}`);
        }
        const { sessionId } = await cdp.send('Target.attachToTarget',
            { targetId: page.targetId, flatten: true });
        /** @type {Map<string, { name: string, scripts: Map<string, string>, holds: Hold[],
         *     stopped: ((params: any) => Promise<void>) | null }>} */
        const threads = new Map();
        const attach = (/** @type {string} */ session)=>cdp.send('Target.setAutoAttach',
            { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, session);
        /** @type {Promise<any>[]} */
        const under = [];
        cdp.on('Target.attachedToTarget', ({ sessionId: own, targetInfo })=>{
            if (targetInfo.type === 'worker')
            {
                threads.set(own, { name: targetInfo.title && targetInfo.title !== targetInfo.url
                    ? targetInfo.title : fileOf(targetInfo.url), scripts: new Map(),
                holds: [], stopped: null });
                under.push(attach(own).catch(()=>{}));
            }
        });
        cdp.on('Debugger.scriptParsed', ({ scriptId, url }, own)=>
            threads.get(String(own))?.scripts.set(scriptId, url));
        cdp.on('Debugger.paused', async(params, own)=>{
            const thread = threads.get(String(own));
            const began = performance.now();
            const at = await cdp.send('Debugger.evaluateOnCallFrame', { returnByValue: true,
                callFrameId: params.callFrames[0]?.callFrameId, expression: 'performance.now()' },
            own).then((/** @type {any} */ { result })=>result.value, ()=>NaN);
            // A thread that ran nothing stops when it next does, long after it was asked: let go
            // at once. Left so till the second look, a run stood for 2.6 s.
            await thread?.stopped?.(params);
            await cdp.send('Debugger.resume', {}, own).catch(()=>{});
            thread?.holds.push({ at, ms: performance.now() - began });
        });
        await attach(sessionId);
        for (let seen = -1; seen !== under.length;)
        {
            seen = under.length;
            await Promise.all(under);
            await sleep(50);
        }
        const looks = [await lookAtEach(cdp, threads)];
        await sleep(APART_MS);
        looks.push(await lookAtEach(cdp, threads));
        await Promise.all([...threads.keys()].map(own=>
            cdp.send('Debugger.disable', {}, own).catch(()=>{})));
        return [...threads].map(([own, { name, holds }])=>({ name, holds,
            looks: looks.map(look=>look.get(own) ?? null) }));
    }
    finally
    {
        cdp.close();
    }
}

/**
 * @param {CdpEndpoint} cdp
 * @param {Map<string, { scripts: Map<string, string>,
 *     stopped: ((params: any) => Promise<void>) | null }>} threads
 * @returns {Promise<Map<string, Look | null>>}
 */
async function lookAtEach(cdp, threads){
    return new Map(await Promise.all([...threads].map(async([own, thread])=>{
        const urlOf = (/** @type {any} */ frame)=>String(
            thread.scripts.get(frame.location.scriptId) ?? frame.url ?? '');
        const isBell = (/** @type {any} */ frame)=>fileOf(urlOf(frame)) === 'bell.js';
        /** What it stands in, read while it is kept still. @type {Promise<Look | null>} */
        const look = new Promise(done=>{
            thread.stopped = async paused=>{
                thread.stopped = null;
                const top = paused.callFrames[0];
                const word = !top || !isBell(top) ? null
                    : await cdp.send('Debugger.evaluateOnCallFrame', { silent: true,
                        callFrameId: top.callFrameId, expression: WORD, returnByValue: true }, own)
                        .then((/** @type {any} */ { result })=>result.value ?? null, ()=>null);
                done({ word, asleep: Boolean(top) && isBell(top) && /^sleep/.test(top.functionName),
                    frames: paused.callFrames.filter((/** @type {any} */ frame)=>!isBell(frame))
                        .slice(0, TOLD).map((/** @type {any} */ frame)=>{
                            const at = urlOf(frame).startsWith('wasm:') ? 'wasm'
                                : `${fileOf(urlOf(frame))}:${frame.location.lineNumber + 1}`;
                            return `${frame.functionName || '(anonymous)'} ${at}`;
                        }) });
            };
        });
        // Not awaited: a thread that sleeps in its event loop answers, one that is gone never.
        cdp.send('Debugger.enable', {}, own).then(()=>cdp.send('Debugger.pause', {}, own))
            .catch(()=>{});
        const seen = await Promise.race([look, sleep(STOP_MS, null)]);
        thread.stopped = null;
        return /** @type {[string, Look | null]} */ ([own, seen]);
    })));
}

/** A line of each thread: what it does, or what it waits for. @param {Thread[]} threads */
export function describeThreads(threads){
    return threads.map(({ name, looks: [first, second] })=>{
        const same = first?.word && second?.word && first.word.at === second.word.at
            && first.word.seen === second.word.seen;
        const last = second ?? first;
        if (!last)
        {
            return `${name}: runs nothing, in its event loop (a message or a waitAsync to come:`
                + ' which is not told)';
        }
        const by = `in ${last.frames.join(' < ')}`;
        if (!last.word)
        {
            // Stopped as something woke it: its timers and its waits, no work of its own.
            return last.frames.length === 0 ? `${name}: in its event loop, woken now and then`
                : `${name}: ${first && second ? 'runs' : 'ran nothing in one look of two'}, ${by}`;
        }
        const { at, seen, now, left } = last.word;
        const long = same ? `for more than ${(APART_MS / 1000).toFixed(1)} s` : 'just now';
        return `${name}: ${last.asleep ? 'ASLEEP' : 'LOOKS IN A LOOP'} ${long} on the word at 0x${
            at.toString(16)}, waiting while it holds ${seen}${now === seen ? ''
            : ` - IT HOLDS ${now}: MOVED, AND THE THREAD NOT WOKEN`}, ${left === null
            ? 'with no deadline' : `${left} ms to its deadline`}; ${by}`;
    });
}

/** The threads a look kept still, in a line. @param {Thread[]} threads */
export const describeHolds = threads=>{
    const kept = threads.flatMap(({ name, holds = [] })=>holds.map(({ at, ms })=>
        `${name} ${ms.toFixed(0)} ms at ${(at / 1000).toFixed(1)} s of its clock`));
    return `this look kept still: ${kept.length > 0 ? kept.join(', ') : 'no thread'}`;
};

/**
 * Frames without what the looks kept their thread still for, so that an instrument's stop is no
 * long frame. The kind of time that has the most of a frame has the stop too.
 *
 * @template {{ startedAt: number, ms: number, byKind?: Record<string, number> }} F
 * @param {F[]} frames @param {Hold[]} holds  of the thread that has the frames, by its clock
 * @returns {F[]}
 */
export const withoutHolds = (frames, holds)=>(holds.length === 0 ? frames : frames.map(frame=>{
    const taken = holds.reduce((sum, { at, ms })=>sum + Math.max(0,
        Math.min(at + ms, frame.startedAt + frame.ms) - Math.max(at, frame.startedAt)), 0);
    if (!(taken > 0))
    {
        return frame;
    }
    const kinds = { ...frame.byKind };
    const most = Object.keys(kinds).sort((a, b)=>kinds[b] - kinds[a])[0];
    if (most !== undefined)
    {
        kinds[most] = Math.max(0, kinds[most] - taken);
    }
    return { ...frame, ms: frame.ms - taken, byKind: kinds };
}));

/** Stands told of a run: each look stops its threads for a moment. */
const MOST_TOLD = 3;

/**
 * Follows the count of frames and looks at the threads once none came for `forMs`: a run that
 * hangs says where by itself. A load is such a time too, and is told as one: by its threads.
 *
 * @param {object} of
 * @param {() => Promise<number | null>} of.presents  counted so far, null where nobody counts
 * @param {() => Promise<Thread[]>} of.look
 * @param {() => Promise<string[] | null>} [of.ask]  what the engine says the program waits for,
 *     null where its thread did not answer
 * @param {number} of.forMs
 * @param {number} [of.everyMs]
 * @param {(lines: string[]) => void} [of.say]  as it happens
 * @returns {{ end: () => string[], holds: (name: string) => Hold[] }}  what was told, for the
 *     report, and the times a thread was kept still
 */
export function watchStands({ presents, look, ask, forMs, everyMs = 1000, say = ()=>{} }){
    const began = Date.now();
    /** @type {string[]} */
    const told = [];
    /** @type {Map<string, Hold[]>} */
    const held = new Map();
    let last = -1;
    let moved = began;
    let times = 0;
    let looked = false;
    let busy = false;
    const timer = setInterval(async()=>{
        if (busy)
        {
            return;
        }
        busy = true;
        try
        {
            const count = await presents();
            if (count === null)
            {
                return;
            }
            if (count !== last)
            {
                last = count;
                moved = Date.now();
                looked = false;
            }
            else if (!looked && times < MOST_TOLD && Date.now() - moved >= forMs)
            {
                looked = true;
                times++;
                const seconds = (/** @type {number} */ ms)=>(ms / 1000).toFixed(0);
                const threads = await look();
                threads.forEach(({ name, holds = [] })=>
                    held.set(name, [...held.get(name) ?? [], ...holds]));
                const lines = [`NO FRAME FOR ${seconds(Date.now() - moved)} S, at ${
                    seconds(Date.now() - began)} s of the run, ${count} shown before:`,
                ...describeThreads(threads).map(line=>`  ${line}`), `  ${describeHolds(threads)}`];
                const waits = await ask?.();
                waits === undefined || lines.push(`  the program's threads wait for: ${
                    waits === null ? 'the engine\'s thread did not answer in 2 s'
                        : waits.join('; ') || 'nothing'}`);
                told.push(...lines);
                say(lines);
            }
        }
        catch (e){
            told.push(`where the run stood was not looked at: ${
                e instanceof Error ? e.message : e}`);
            times = MOST_TOLD;
        }
        finally
        {
            busy = false;
        }
    }, everyMs);
    timer.unref();
    return { end: ()=>{
        clearInterval(timer);
        return told;
    }, holds: name=>held.get(name) ?? [] };
}

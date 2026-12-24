/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the run did over the next N seconds, not since it started, for each
 * process standing: the frames a person saw, where each executor's time went
 * (in slices, waiting there for the process's answers, idle), each thread's
 * time and where the scheduler last placed it, the engine thread's phases
 * (guest; trap; idle-host, a thread parked on a host call that answers later;
 * yield; idle-message-wait) and the host calls that took the most time, each
 * as the difference of two readings. A run's totals mix its menus and loads
 * into the scene being measured; a window of the scene is what a slow frame
 * is made of.
 *
 *   node tools/live/live.mjs phases [seconds=10] [windows=1] [top=8]
 *
 * Every process `app.debug.processes()` lists answers through
 * `app.debug.diagnosticsOf(id)`; a run without that list, through `diagnostics()`.
 */

const NOT = 'not measured';

/**
 * One reading of every process, as the page answers it. A process says the
 * answer each executor gave it last, and the first asks after a pause were
 * measured answering with figures twenty seconds old. An executor's clock
 * (`spent.wallMs`) less the page's is the same for every fresh answer and less
 * for a late one, so the process is asked until two answers in a row neither
 * fall behind nor jump past the highest seen, for five seconds at most.
 */
const READ = `(async()=>{
    const app = window.__bottlify__.app;
    const listed = [...new Map(((await app.debug?.processes?.()) ?? [])
        .map(one=>[one.id, one])).values()];
    const ask = one=>(one ? app.debug.diagnosticsOf(one.id) : app.debug.tables());
    const offsets = (d, at)=>((Array.isArray(d) ? d.find(x=>x.name === 'cpu') : d?.cpu)
        ?.metrics?.executors ?? []).map(e=>(e.spent?.wallMs ?? -Infinity) - at);
    const out = [];
    for (const one of listed.length > 0 ? listed : [null])
    {
        let d = await ask(one);
        let highest = offsets(d, performance.now());
        let fresh = 0;
        for (const until = Date.now() + 5000; fresh < 2 && highest.length > 0
            && Date.now() < until;)
        {
            await new Promise(done=>setTimeout(done, 100));
            const at = performance.now();
            d = await ask(one);
            const now = offsets(d, at);
            const atTop = now.every((offset, i)=>Math.abs(offset - highest[i]) < 150);
            highest = now.map((offset, i)=>Math.max(offset, highest[i]));
            fresh = atTop ? fresh + 1 : 0;
        }
        const of = name=>(Array.isArray(d) ? d.find(x=>x.name === name) : d?.[name])?.metrics;
        const json = text=>{ try { return JSON.parse(text); } catch { return null; } };
        const phases = {};
        for (const line of of('log')?.topPhases ?? [])
        {
            const m = String(line).match(/^(\\S+) \\S+ x(\\d+) self=([\\d.]+)/);
            if (m) phases[m[1]] = [Number(m[2]), Number(m[3])];
        }
        const calls = {};
        for (const line of of('bridge')?.byFunction ?? [])
        {
            const m = String(line).match(/^(\\S+) (\\d+) (\\d+)ms/);
            if (m) calls[m[1]] = [Number(m[2]), Number(m[3])];
        }
        const presenter = of('graphics')?.presenter;
        const kernel = of('kernel') ?? {};
        const executors = of('cpu')?.executors;
        out.push({ id: one?.id ?? 'run', image: one?.image ?? '', phases, calls,
            presenter: presenter ? { presents: presenter.presents, shown: presenter.shown,
                shownByOwner: presenter.shownByOwner } : null,
            executors: Array.isArray(executors) ? executors.map(e=>({ index: e.index,
                spent: e.spent ?? null })) : null,
            shared: typeof kernel.sharedTime === 'string' ? json(kernel.sharedTime) : null,
            threads: typeof kernel.threadTimes === 'string' ? json(kernel.threadTimes) : null,
            placements: kernel.recentPlacements ?? null });
    }
    return JSON.stringify({ at: Date.now(), processes: out });
})()`;

/** @param {number} ms @param {number} spanMs */
const secs = (ms, spanMs)=>`${(ms / 1000).toFixed(2)} s (${Math.round(100 * ms / spanMs)}%)`;

/**
 * A figure's change over the window; null where the later reading lacks it.
 *
 * @param {any} now @param {any} then @param {string} key
 * @returns {number | null}
 */
const delta = (now, then, key)=>(typeof now?.[key] === 'number'
    ? now[key] - (typeof then?.[key] === 'number' ? then[key] : 0) : null);

/**
 * The lines of one process over the window between two of its readings.
 *
 * @param {any} after @param {any} before  undefined for a process started in the window
 * @param {number} spanMs @param {number} top
 * @returns {string[]}
 */
export function processLines(after, before, spanMs, top){
    const lines = [`process ${after.id} ${after.image}`.trimEnd()];
    // A present is a call; the presenter folds the presents of one turn into
    // one frame, which the device that owns the surface shows (a Direct3D or
    // GL device, on the graphics worker) or the presenter copies to the canvas.
    const byDevice = delta(after.presenter, before?.presenter, 'shownByOwner');
    const byPresenter = delta(after.presenter, before?.presenter, 'shown');
    lines.push(byDevice === null || byPresenter === null ? `  frames: ${NOT}`
        : `  frames: ${byDevice + byPresenter}`
        + ` (${((byDevice + byPresenter) / spanMs * 1000).toFixed(1)}/s) shown - by the device`
        + ` ${byDevice}, by the presenter ${byPresenter};`
        + ` presents ${delta(after.presenter, before?.presenter, 'presents') ?? NOT}`);
    if (after.executors === null)
    {
        lines.push(`  executors: ${NOT}`);
    }
    else if (after.executors.length === 0)
    {
        lines.push('  one executor, the process\'s own: its threads below');
    }
    else
    {
        /** @param {any} now @param {any} then @param {string} key */
        const ms = (now, then, key)=>{
            const value = delta(now, then, key);
            return value === null ? NOT : secs(value, spanMs);
        };
        const shared = after.shared;
        const was = before?.shared;
        lines.push(`  e0 (the process's own): its slices ${ms(shared, was, 'hereMs')}, answering`
            + ` the others ${ms(shared, was, 'answerMs')}, waiting for them`
            + ` ${ms(shared, was, 'waitMs')}, between turns ${ms(shared, was, 'betweenMs')};`
            + ` ${delta(shared, was, 'answers') ?? NOT} answers to`
            + ` ${delta(shared, was, 'crossings') ?? NOT} crossings`);
        for (const executor of after.executors)
        {
            const spent = executor.spent;
            const then = before?.executors?.find((/** @type {any} */ one)=>
                one.index === executor.index)?.spent;
            // A worker opened again counts from zero.
            const from = then?.startedAt === spent?.startedAt ? then : undefined;
            // It answers when its event loop turns, so its two answers are
            // not the window's ends: its own clock (`wallMs`) spans them.
            const wall = delta(spent, from, 'wallMs');
            if (wall === null || wall <= 0)
            {
                lines.push(`  e${executor.index}: ${NOT} (no answer in the window)`);
                continue;
            }
            /** @param {string} key */
            const own = key=>{
                const value = delta(spent, from, key);
                return value === null ? NOT : secs(value, wall);
            };
            /** @param {string} key */
            const count = key=>delta(spent, from, key) ?? NOT;
            const late = Math.abs(wall - spanMs) > spanMs / 5
                ? ` (its answers came late: not the window's ${(spanMs / 1000).toFixed(2)} s)` : '';
            lines.push(`  e${executor.index} over its ${(wall / 1000).toFixed(2)} s${late}: slices`
                + ` ${own('slicesMs')}, of them waiting for answers ${own('answerWaitMs')};`
                + ` idle ${own('idleMs')} (a wait counted when it ends); ${count('slices')} slices,`
                + ` ${count('traps')} traps, ${count('faults')} faults`);
        }
    }
    if (after.placements === null)
    {
        lines.push(`  placements: ${NOT}`);
    }
    else if (after.placements.length > 0)
    {
        /** @type {Map<string, number>} */
        const placed = new Map();
        for (const line of after.placements)
        {
            const key = String(line).split(' x')[0];
            placed.set(key, (placed.get(key) ?? 0) + 1);
        }
        lines.push(`  last ${after.placements.length} placements (thread>executor): `
            + [...placed].map(([key, times])=>`${key} x${times}`).join(', '));
    }
    if (after.threads === null)
    {
        lines.push(`  threads: ${NOT}`);
    }
    else
    {
        // [instructions, ms in slices, ms ready, ms its slices elsewhere waited
        // for answers here, ms of its host calls, crossings], running totals.
        const rows = Object.entries(after.threads).map(([name, now])=>{
            const then = before?.threads?.[name] ?? [];
            return /** @type {[string, number[]]} */ ([name,
                now.map((/** @type {number} */ value, /** @type {number} */ at)=>
                    value - (then[at] ?? 0))]);
        }).filter(([, d])=>d[0] > 0 || d[1] > 0).sort((a, b)=>b[1][1] - a[1][1]);
        for (const [name, [instructions, ms, ready, waited, host, crossings]] of rows.slice(0, top))
        {
            lines.push(`  thread ${name}: slices ${secs(ms, spanMs)}, ready ${secs(ready, spanMs)},`
                + ` answers waited for ${secs(waited, spanMs)}, host calls ${
                    after.threads[name][4] === null ? NOT : secs(host, spanMs)};`
                + ` ${crossings} crossings, ${(instructions / 1e6).toFixed(0)} M instructions`);
        }
    }
    /** @param {Record<string, number[]>} now @param {Record<string, number[]>} then */
    const deltas = (now, then = {})=>Object.keys(now).map(name=>[name,
        now[name][1] - (then[name]?.[1] ?? 0), now[name][0] - (then[name]?.[0] ?? 0)])
        .filter(([, ms, count])=>Number(ms) > 0 || Number(count) > 0)
        .sort((a, b)=>Number(b[1]) - Number(a[1]));
    for (const [name, ms, count] of deltas(after.phases, before?.phases).slice(0, top))
    {
        lines.push(`  phase ${String(name).padEnd(20)} ${(Number(ms) / 1000).toFixed(2)} s`
            + `  x${count}`);
    }
    for (const [name, ms, count] of deltas(after.calls, before?.calls).slice(0, top))
    {
        lines.push(`  call  ${String(ms).padStart(6)} ms  x${String(count).padEnd(8)} ${name}`);
    }
    return lines;
}

/**
 * Every process's lines over the window between two readings.
 *
 * @param {any} before @param {any} after @param {number} top
 * @returns {string[]}
 */
export function windowLines(before, after, top){
    const spanMs = after.at - before.at;
    return [`${(spanMs / 1000).toFixed(1)} s:`, ...after.processes.flatMap((/** @type {any} */ one)=>
        processLines(one, before.processes.find((/** @type {any} */ was)=>was.id === one.id),
            spanMs, top))];
}

/** @param {string[]} args */
export async function run(args){
    const [seconds = 10, windows = 1, top = 8] = args.map(Number);
    const { connect } = await import('../../lib/connect.mjs');
    const { evaluate } = await connect();
    const read = async()=>JSON.parse(await evaluate(READ));
    for (let window = 0; window < windows; window++)
    {
        const before = await read();
        await new Promise(done=>setTimeout(done, seconds * 1000));
        for (const line of windowLines(before, await read(), top))
        {
            console.log(line);
        }
    }
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { storesOnCode } from '../../modules/cork/src/runtime/code-granules.js';
import { heldCalls } from './long-calls.mjs';

/**
 * The run-level lines of a game report (`tools/run/game.mjs`): which process
 * the report is of, and the run's cache as its keeper stood. Both are the
 * run's, not a process's, and both say "not measured" where nothing answered.
 */

/** @param {number} bytes */
const mib = bytes=>(bytes / (1024 * 1024)).toFixed(1);

/**
 * Whence a relink's functions came, in one line: taken from the store's modules, or emitted
 * again and why, and how long relinks were held for records on the disk (cork's `relinkHow`,
 * `relinkWaits`).
 *
 * @param {any} cork  a runtime's diagnostics
 * @returns {string}
 */
export function describeRelinked(cork){
    if (cork?.relinkHow === undefined)
    {
        return 'relinked functions: not measured';
    }
    const counted = Object.entries(cork.relinkHow).sort((a, b)=>b[1] - a[1]);
    const all = counted.reduce((sum, [, n])=>sum + n, 0);
    const waits = cork.relinkWaits;
    return `relinked functions: ${all}${all === 0 ? ''
        : `: ${counted.map(([how, n])=>`${how} ${n}`).join(', ')}`}; held for records on the disk`
        + ` ${waits.chunks} chunks, ${waits.ms.toFixed(0)} ms, longest`
        + ` ${waits.longestMs.toFixed(0)} ms; ${waits.away} records not there, ${waits.notBack} not`
        + ' waited for';
}

/**
 * What ran of code that is never translated, lying in no block of code of the translator's; no line
 * where none did. @param {any} cork @returns {string[]}
 */
export function describeUntranslatable(cork){
    const { ran = 0, at = 0 } = cork?.untranslatable ?? {};
    return ran > 0 ? [`NEVER TRANSLATED: ${ran} instructions (${(100 * ran
        / Math.max(1, cork.allRetired ?? 0)).toFixed(1)}% of all), last at 0x${at.toString(16)}:`
        + ' in no block of code'] : [];
}

/**
 * How much of what an executor retired its translated code did. A part of more than there was,
 * or of nothing, is no share: it says what was counted instead.
 *
 * @param {any} cork  a runtime's diagnostics
 * @returns {string}
 */
export function describeShare(cork){
    const { translatedShare: share, retired = 0, allRetired = 'not measured', interpreted = 0,
        instructionsRead, lentRecords: lent } = cork;
    const byInterpreter = interpreted > 0 ? `, interpreted ${interpreted}${
        instructionsRead === undefined ? '' : `, read anew ${instructionsRead} (${
            (100 * instructionsRead / interpreted).toFixed(1)}%)`}${lent?.lent > 0
        ? `, room for more records lent ${lent.lent} times, back ${lent.back}` : ''}` : '';
    return (share >= 0 && share <= 1 && allRetired > 0
        ? `share ${(share * 100).toFixed(1)}% (retired ${retired})`
        : `share not measured (retired ${retired} of ${allRetired})`) + byInterpreter;
}

/**
 * The relink that had the most held at once: what was held as it began, at the most with old and
 * new modules side by side, and after; and how many of the old it could let go of only once hot
 * and cold regions alike had moved.
 *
 * @param {any} cork  a runtime's diagnostics
 * @returns {string}
 */
export function describeRelinkWave({ relinkWave: wave }){
    return wave ? `the relink that held the most: ${mib(wave.from)} MiB as it began,`
        + ` ${mib(wave.most)} at the most, ${mib(wave.after)} after; ${wave.regions} regions of`
        + ` ${wave.modules} modules, ${wave.mixed} of them with hot and cold both`
        : `the relink that held the most: ${wave === null ? 'none was made' : 'not measured'}`;
}

/**
 * What the relinks took over in all, and how much of it the program had not entered lately: code
 * a move makes no faster.
 *
 * @param {any} cork  a runtime's diagnostics
 * @returns {string}
 */
export function describeRelinkTook({ relinkTook: took }){
    return took ? `the relinks took ${took.regions} regions of ${took.modules} modules,`
        + ` ${mib(took.bytes)} MiB; not entered lately: ${took.idleRegions} regions, and all of`
        + ` ${took.idleModules} modules, ${mib(took.idleBytes)} MiB`
        : 'what the relinks took: not measured';
}

/**
 * Where the translator's batches were made, in one line (cork's `batchRooms`): in ranges of
 * the run's free pages, or in arrays of their own.
 *
 * @param {any} cork  a runtime's diagnostics
 * @returns {string}
 */
export function describeBatchRooms(cork){
    const rooms = cork?.batchRooms;
    return rooms === undefined ? 'batch rooms: not measured'
        : `batch rooms: ${rooms.batches} batches lent, ${rooms.none} of them nothing;`
            + ` ${rooms.ranges} ranges, ${mib(rooms.bytes)} MiB; ${mib(rooms.ownBytes)} MiB in`
            + ` arrays of their own; takes ${rooms.takeMs.toFixed(1)} ms, longest`
            + ` ${rooms.longestMs.toFixed(2)} ms`;
}

/**
 * What went between the executors of a process of the stores into code, in one line (cork's
 * `codeMarks`): the stores each told the others, those that marked a page not waiting already,
 * and the looks that found pages.
 *
 * @param {any} cork  a runtime's diagnostics
 * @returns {string}
 */
export function describeCodeMarks(cork){
    const one = cork?.codeMarks;
    return one === undefined ? 'code marks: not measured'
        : `code marks: ${one.stores} stores told the other executors, ${one.marked} new to one;`
            + ` ${one.looks} looks found ${one.pages} pages`;
}

/**
 * How long code that waited for its translation had no translator to wait for, in one line
 * (cork's `noTranslator`): none lent by the run's pool, or none loaded yet.
 *
 * @param {any} cork  a runtime's diagnostics
 * @returns {string}
 */
export function describeNoTranslator(cork){
    const one = cork?.noTranslator;
    return one === undefined ? 'waits for a translator: not measured'
        : `waits for a translator, none there: ${one.times}, ${one.ms.toFixed(0)} ms in all, the`
            + ` longest ${one.longestMs.toFixed(0)} ms`;
}

/**
 * What each emitter took on the translation workers (cork's `emitRust`): of the regions and their
 * code's bytes the Rust's share, the time of both, and what the JavaScript had left to it by the
 * layers a region needs and by the first thing the Rust refused it for.
 *
 * @param {any} cork  a runtime's diagnostics
 * @returns {string[]}
 */
export function describeEmitters(cork){
    if (cork?.emitters === undefined)
    {
        return [];
    }
    const { taken, left, why, layers } = cork.emitters;
    /** @param {'regions' | 'bytes'} what */
    const share = what=>`${taken[what]} of ${taken[what] + left[what]} ${what} (${(100
        * taken[what] / Math.max(1, taken[what] + left[what])).toFixed(1)} %)`;
    /** @param {Record<string, number>} counts */
    const listed = counts=>Object.entries(counts).sort((one, two)=>two[1] - one[1])
        .map(([name, times])=>`${name} ${times}`).join(', ') || 'nothing';
    return [`emitted by the Rust: ${share('regions')}, ${share('bytes')} in ${taken.ms.toFixed(1)}`
        + ` ms; by the JavaScript in ${left.ms.toFixed(1)} ms`,
    `left, by the layers a region needs: ${Object.keys(layers).length === 0 && left.regions > 0
        ? 'not counted (emitRust: \'layers\')' : listed(layers)}`,
    `left, by the first refusal: ${listed(why)}`];
}

/**
 * What an executor took of the translations stored before it, in one line: its hits and
 * misses, and the regions it cut out of stored batches rather than take those whole.
 *
 * @param {any} cork  a runtime's diagnostics
 * @returns {string}
 */
export function describeStart(cork){
    const cut = cork?.cutBatches;
    if (cut === undefined)
    {
        return 'stored translations: not measured';
    }
    return `stored translations: ${cork.cacheHits} of ${cork.cacheHits + cork.cacheMisses} regions`
        + ` taken; ${cut.regions} cut out of ${cut.batches} batches (${mib(cut.bytes)} MiB) in`
        + ` ${cut.cuts} cuts (${mib(cut.spent)} MiB), ${cut.whole} of those batches taken whole`
        + ` since; holds ${cork.heldModules} modules, ${mib(cork.heldBytes)} MiB`;
}

/**
 * Of the pages of code an executor dropped for stores there, how many had no region whose
 * bytes a store had changed, in one line (cork's `codeMarks.drops`): translations thrown away
 * for nothing, by the finder of the store and at an executor's look at the others'.
 *
 * @param {any} cork  a runtime's diagnostics
 * @returns {string}
 */
export function describeCodeDrops(cork){
    const drops = cork?.codeMarks?.drops;
    if (drops === undefined)
    {
        return 'code drops: not measured';
    }
    /** @param {{ pages: number, unchanged: number, regions: number, same: number }} by */
    const said = by=>`${by.pages} pages, ${by.unchanged} with no byte of a region changed;`
        + ` ${by.regions} regions, ${by.same} unchanged`;
    return `code drops: at its own stores ${said(drops.found)}; at a look ${said(drops.looked)};`
        + ` counted in ${drops.ms.toFixed(0)} ms`;
}

/**
 * Where the stores into code fell, over a process's executors, in one line (cork's
 * `codeMarks.granules`, joined by `storesOnCode`): on bytes near code, which must leave
 * translated code, or on data between a page's code, which leaves it for its place alone.
 *
 * @param {any} own  the process's own executor's diagnostics
 * @param {{ index: number, cork?: any, answer?: string | null }[]} remotes  the others' rows
 * @returns {string}
 */
export function describeStoresOnCode(own, remotes){
    const rows = [{ index: 0, cork: own }, ...remotes];
    const silent = rows.filter(row=>row.cork?.codeMarks?.granules === undefined);
    if (remotes.length === 0 || silent.length > 0)
    {
        // Of some executors alone, code that one dropped would count as none.
        return `stores on code: not measured${silent.map(({ index, answer })=>
            `; executor ${index}: ${answer ?? 'counts none'}`).join('')}`;
    }
    const each = rows.map(row=>row.cork.codeMarks.granules);
    const { on, beside, unknown, unplaced, long, pages } = storesOnCode(each);
    const all = Math.max(1, on + beside + unknown + unplaced);
    const share = (/** @type {number} */ n)=>`${n} (${(100 * n / all).toFixed(1)} %)`;
    return `stores on code: in 32 bytes with code ${share(on)}, beside the page's code`
        + ` ${share(beside)}, on a page nobody dropped code of ${share(unknown)}, not followed`
        + ` ${share(unplaced)}; ${long} longer than 32 bytes; ${pages.length} pages, the busiest`
        + ` ${pages.slice(0, 6).map(one=>`0x${one.page.toString(16)}: ${one.stores}, ${one.beside}`
            + ` beside, code in ${one.granules} of 128`).join('; ')}`;
}

/**
 * The longest stretches an executor ran with its code not translated (cork's `stretches`), each
 * with what the translator did in the five seconds before it and in it.
 * @typedef {import('../../modules/cork/src/runtime/untranslated-stretches.js').Stretch} Stretch
 * @param {{ stretches?: Stretch[] }} cork
 */
export function describeStretches({ stretches }){
    return stretches === undefined ? ['stretches not translated: not measured (timings)']
        : stretches.length === 0 ? ['stretches not translated: none of 100 ms']
            : stretches.map(({ at, ms, interpreted, eip, events })=>`not translated for ${ms} ms at`
                + ` ${at}: ${interpreted} instructions, at 0x${eip.toString(16)}; ms from its`
                + ` start: ${events.join('; ') || 'nothing of the translator\'s'}`);
}

/**
 * Why an executor's translated code went over to reads that test their pages, and how often it
 * came back (cork's `readSwitchesBy`): `faulted`, the program met a page it cannot reach;
 * `holed`, a page of the space's run went away.
 *
 * @param {{ readSwitchesBy?: Record<string, { switched: number, returned: number }> }} cork
 */
export const describeReadSwitches = ({ readSwitchesBy: by })=>
    `reads gone over to tested: ${by === undefined ? 'by reason not measured'
        : Object.entries(by).map(([why, { switched, returned }])=>
            `${why} ${switched}, came back ${returned}`).join('; ')}`;

/**
 * The waits for pages of the run's memory that took a second and more, on any thread, and what a
 * take was last refused over; and the regions of code let go of as the way code reads changed.
 *
 * @param {{ frameBacking?: any, formChanges?: number }} cork
 */
export function describePageWaits({ frameBacking, formChanges }){
    const pages = frameBacking?.pages;
    const long = pages?.longWaits;
    const last = pages?.refused;
    const code = `code let go of as its way of reading changed: ${formChanges === undefined
        ? 'not measured' : `${formChanges} regions`}`;
    if (!long)
    {
        return `waits for pages past a second: not measured; ${code}`;
    }
    const { longest } = long;
    return `waits for pages past a second: ${long.times}, ${Math.round(long.ms)} ms in all`
        + (longest ? `, the longest ${Math.round(longest.ms)} ms for ${longest.wanted} by thread ${
            longest.thread}${longest.heldBy === 0 ? '' : `, held up by ${longest.heldBy}`}` : '')
        + `; pages kept for the cache's floor ${pages.floorStops} times`
        + `; refused ${last ? `${last.times} times, last ${last.wanted} by ${last.by}: free ${
            last.free}, the frames' ${last.frames}, the cache's ${last.cache}, of ${
            last.taken + last.free}` : 'never'}; ${code}`;
}

/**
 * The calls the executors past the process's own waited for the process to answer, the longest in
 * all first. Past the handler's own time (`byFunction`) a wait is the way there and back, and the
 * process's thread busy meanwhile.
 *
 * @param {{ name: string, count: number, ms: number, worstMs: number, long: number }[]
 *     | null | undefined} rows  the bridge's `awaitedAnswers`; null where the process runs on one
 *     executor
 * @param {number} [most]  rows told
 * @returns {string[]}
 */
export function describeAwaitedAnswers(rows, most = 20){
    if (!rows)
    {
        return [`calls executors waited on: not measured (${rows === null
            ? 'one executor, or a build without diagnostics' : 'the report has none'})`];
    }
    if (rows.length === 0)
    {
        return ['calls executors waited on: none'];
    }
    const sum = (/** @type {'count' | 'ms' | 'long'} */ of)=>
        rows.reduce((all, row)=>all + row[of], 0);
    return [`calls executors waited on: ${sum('count')}, ${(sum('ms') / 1000).toFixed(2)} s waited,`
        + ` ${sum('long')} for 5 ms or more (call, times, ms in all, the longest,`
        + ' of 5 ms or more):',
    ...rows.slice(0, most).map(({ name, count, ms, worstMs, long })=>
        `  ${name} ${count} ${ms.toFixed(1)} ${worstMs.toFixed(2)} ${long}`),
    ...rows.length > most ? [`  and ${rows.length - most} calls more`] : []];
}

/**
 * Why calls the guest answers mostly came to the host: the heap's and the C runtime's by size and
 * reason, and the reads of files with the rows and the pieces the guest reads from.
 *
 * @param {Record<string, any> | null | undefined} win32  the layer's metrics
 * @returns {string[]}
 */
export function describeHanded(win32){
    const parts = /** @type {const} */ ([['heap', win32?.heapHanded], ['C runtime', win32?.crtHanded],
        ['files read', win32?.fileReads], ['file rows', win32?.fileRows]]);
    return ['calls the guest handed to the host, by what:', ...parts.flatMap(([name, told])=>{
        const lines = Object.entries(told ?? {});
        if (!told)
        {
            return [`  ${name}: not measured`];
        }
        // Counts are one line; what is said in words is a line each.
        const counts = lines.filter(([, value])=>typeof value === 'number');
        const words = lines.filter(([, value])=>typeof value === 'string');
        return [`  ${name}: ${counts.map(([what, count])=>`${what} ${count}`).join(', ')
            || (words.length > 0 ? '' : 'none')}`.trimEnd(),
        ...words.map(([what, line])=>`    ${what}: ${line}`)];
    })];
}

/**
 * The calls that held the program for 8 ms or more, the longest first, each with what held it: a
 * frame that stands has one of them in it, which the sums by call do not show.
 *
 * @param {({ count: number } & Parameters<typeof heldCalls>[0]) | null | undefined}
 *     told  the bridge's `longCalls`
 * @param {number | null} [playsFrom]  when the level began, by the engine's clock: those after it
 *     alone; null where the load is not told from the play
 * @param {number} [most]  calls told
 * @returns {string[]}
 */
export function describeLongCalls(told, playsFrom = null, most = 20){
    if (!told)
    {
        return [`calls of 8 ms or more: not measured (${told === null
            ? 'a build without diagnostics' : 'the report has none'})`];
    }
    const from = playsFrom ?? 0;
    const held = heldCalls(told);
    const calls = held.filter(({ at })=>at >= from).sort((one, two)=>two.ms - one.ms);
    const when = playsFrom === null ? 'in the whole run, its load not told from its play'
        : 'once it played';
    const lost = told.count > told.calls.length && held.every(({ at })=>at >= from)
        ? `, the last ${told.calls.length} of ${told.count} known` : '';
    if (calls.length === 0)
    {
        return [`calls of 8 ms or more ${when}: none, ${told.count} in the run`];
    }
    const ms = (/** @type {number} */ value)=>value.toFixed(1);
    /** @param {import('./long-calls.mjs').HeldCall} one */
    const why = one=>{
        const rest = one.ms - one.engineMs - one.laterMs;
        return [one.engineMs > 0 ? `the engine at work ${ms(one.engineMs)}` : '',
            one.laterMs > 0 ? `an answer that came later ${ms(one.laterMs)}` : '',
            rest >= 1 ? `the engine at something else ${ms(rest)}${
                one.busyWith === '' ? '' : ` (${one.busyWith})`}` : ''].filter(Boolean).join(', ');
    };
    return [`calls of 8 ms or more ${when}: ${calls.length}, ${(calls.reduce((sum, one)=>
        sum + one.ms, 0) / 1000).toFixed(2)} s, ${told.count} in the run${lost} (second, call, ms,`
            + ' by what):',
    ...calls.slice(0, most).map(one=>
        `  ${((one.at - from) / 1000).toFixed(1)} ${one.name} ${ms(one.ms)}: ${why(one)}`),
    ...calls.length > most ? [`  and ${calls.length - most} more, the longest ${
        ms(calls[most].ms)}`] : []];
}

/**
 * What several executors of a process hold alike (cork's `heldDigests`): of the modules by
 * their bytes, and of the regions, which one executor may hold in a module of its own, the
 * wasm held past one holding of each.
 *
 * @param {{ heldDigests?: { modules: [string, number][], regions: [string, number][] } }[]} corks
 *     each executor's diagnostics
 * @returns {string}
 */
export function describeHeldTwice(corks){
    if (corks.length < 2 || corks.some(cork=>cork.heldDigests === undefined))
    {
        return 'held alike by several executors: not measured (--cork-config \'{"heldDigests":'
            + 'true}\', two executors or more)';
    }
    const mb = (/** @type {number} */ bytes)=>(bytes / 1048576).toFixed(1);
    /** @param {'modules' | 'regions'} of */
    const said = of=>{
        /** @type {Map<string, number>} by name, the most one executor holds it in */
        const once = new Map();
        let held = 0, names = 0, again = 0;
        for (const cork of corks)
        {
            // One with no digest is like no other.
            const mine = new Map(/** @type {any} */ (cork.heldDigests)[of].map(
                (/** @type {[string, number]} */ [name, bytes])=>[name || `${++names}`, bytes]));
            for (const [name, bytes] of mine)
            {
                held += bytes;
                again += once.has(name) ? 1 : 0;
                once.set(name, Math.max(once.get(name) ?? 0, bytes));
            }
        }
        const single = [...once.values()].reduce((sum, bytes)=>sum + bytes, 0);
        return `${again} ${of} again, ${mb(held - single)} MB of ${mb(held)}`;
    };
    return `held alike by ${corks.length} executors: the same bytes ${said('modules')}; the same`
        + ` regions, whatever module they lie in: ${said('regions')}`;
}

/**
 * What a run went on making (cork's `madeLog`): a line a minute, by why, and the addresses met
 * most often; then the wasm made and dead by the minute, and what it died of.
 *
 * @param {Pick<ReturnType<ReturnType<typeof
 *     import('../../modules/cork/src/runtime/made-log.js').createMadeLog>['report']>,
 *     'minutes' | 'often' | 'wasm' | 'modules'>} made
 * @returns {string[]}
 */
export function describeMade({ minutes, often, wasm, modules }){
    const { made, dead } = wasm;
    return [...Object.entries(minutes).map(([minute, row])=>`minute ${minute}: ${
        Object.entries(row).map(([why, { regions, guest, stored }])=>`${why} ${regions}${
            guest > 0 ? ` (${(guest / 1024).toFixed(0)} KB of code)` : ''}${
            stored > 0 ? `, ${stored} of them stored` : ''}`).join('; ')}`),
    ...often.map(([at, by])=>`often at ${at}: ${Object.entries(by).sort(([, a], [, b])=>b - a)
        .map(([why, times])=>`${why} x${times}`).join(', ')}`),
    `wasm made ${mib(made)} MiB, of it alive ${mib(made - dead)}: ${
        made > dead ? `${(made / (made - dead)).toFixed(2)} made to one alive` : 'none alive'}`,
    ...Object.entries(wasm.minutes).map(([minute, one])=>
        `wasm of minute ${minute}: made ${mib(one.made)} MiB, dead ${mib(one.dead)}`),
    ...Object.entries(wasm.deaths).sort(([, a], [, b])=>b.bytes - a.bytes).map(([why, one])=>
        `died, ${why}: ${one.regions} regions, ${mib(one.bytes)} MiB; never entered ${
            one.never}, ${mib(one.neverBytes)} MiB; not asked for ${
            mib(one.alongBytes)}; moved before ${mib(one.againBytes)}`),
    `modules made ${modules.made}, gone ${modules.gone}, held ${modules.made - modules.gone}`,
    ...Object.entries(modules.minutes).map(([minute, one])=>
        `modules of minute ${minute}: made ${one.made}, gone ${one.gone}`),
    ...Object.entries(modules.why).sort(([, a], [, b])=>b.modules - a.modules).map(([why, one])=>
        `gone, its last region ${why}: ${one.modules} modules, ${mib(one.bytes)} MiB, ${
            (one.regions / one.modules).toFixed(1)} regions each, ${one.single} of one region, ${
            one.mixed} for several reasons, here ${(one.seconds / one.modules).toFixed(1)} s`)];
}

/**
 * The held regions by why they were made (`madeLog`), and of each kind those never entered, the
 * most bytes of these first: what a rule that made fewer could spare.
 *
 * @param {{ byCause?: Record<string, { regions: number, bytes: number, never: number,
 *     neverBytes: number }> }} entered  cork's `entered`
 * @returns {string[]}
 */
export function describeCauses({ byCause }){
    return byCause === undefined ? ['not measured'] : Object.entries(byCause)
        .sort(([, a], [, b])=>b.neverBytes - a.neverBytes)
        .map(([cause, { regions, bytes, never, neverBytes }])=>`${cause}: ${regions} held, ${
            mib(bytes)} MiB; never entered ${never}, ${mib(neverBytes)} MiB`);
}

/**
 * The regions let go and asked for again (cork's `returns`): how many, after how long, and
 * how many of them had been let go before.
 *
 * @param {{ regions: number, afterSeconds: Record<string, number>,
 *     byTime: Record<string, number>, from: Record<string, number> } | undefined} returns
 * @returns {string}
 */
export function describeReturns(returns){
    if (returns === undefined)
    {
        return 'not measured';
    }
    const { regions, afterSeconds: { more, ...ages }, byTime, from } = returns;
    return regions === 0 ? '0' : `${regions} regions (gone ${Object.entries(ages)
        .map(([age, n])=>`up to ${age} s ${n}`).join(', ')}, longer ${more}; for the first time`
        + ` ${byTime[1]}, the second ${byTime[2]},`
        + ` the third ${byTime[3]}, later ${byTime.more}; cut out of`
        + ` their stored module ${from.cut}, in it whole ${from.module}, in an instance still here`
        + ` ${from.instance}, formed again ${from.formed})`;
}

/**
 * The translator's wasm modules in one line: the instances and compiled modules made, how
 * many the engine collected, and of those alive how many no region holds (cork's
 * `moduleLives`, `heldModules`). Alive past held is code something keeps after a relink
 * replaced it; a count only falls after a collection, so a run read early overstates it.
 *
 * @param {any} cork  a runtime's diagnostics
 * @returns {string}
 */
export function describeModuleLives(cork){
    const lives = cork?.moduleLives;
    if (lives === null || typeof lives !== 'object')
    {
        return `module lives: ${typeof lives === 'string' ? lives : 'not measured'}`;
    }
    const alive = lives.instances - lives.instancesCollected;
    return `module lives: instances ${lives.instances} made, ${lives.instancesCollected}`
        + ` collected, ${alive} alive, ${alive - (cork.heldModules ?? 0)} past the`
        + ` ${cork.heldModules ?? 0} held; compiled ${lives.compiled} made,`
        + ` ${lives.compiled - lives.compiledCollected} alive; held by kind:`
        + ` ${heldKindsOf(cork.heldKinds)}`;
}

/**
 * What came to be held of wasm modules and what was let go, half minute by half minute (cork's
 * `moduleFlow`): an engine compiles each anew, so what a run made says more of its machine code
 * than what it holds at the end.
 * @param {any} cork
 */
export function describeModuleFlow(cork){
    const flow = cork?.moduleFlow;
    if (!Array.isArray(flow))
    {
        return 'modules by the half minute: not measured';
    }
    const mb = (/** @type {number} */ bytes)=>(bytes / 2 ** 20).toFixed(1);
    const rows = flow.map(row=>`${row.fromMs / 1000} s made ${mb(row.madeBytes)} (${row.made}),`
        + ` let go ${mb(row.goneBytes)} (${row.gone}), held ${mb(row.heldBytes)} (${row.held})`);
    return `modules by the half minute, MB (how many): ${rows.join('; ')}`;
}

/**
 * What the last run of the program translated, and how much of it this one asked for ahead and
 * came to (cork's `known-code.js`).
 * @param {any} cork
 */
export function describeKnownCode(cork){
    const known = cork?.knownCode;
    if (known === undefined)
    {
        return 'known code: not measured';
    }
    return `known code: ${known.listed} regions of the last run, ${known.asked} asked for ahead;`
        + ` of this run's ${known.met}, ${known.came} were on the list, ${known.alike} of the same`
        + ` bytes`;
}

/**
 * What was interpreted by why it was not translated, and where the most of it ran (cork's
 * `met-code.js`), with `interpretedBy`; no line without it.
 * @param {any} cork
 * @returns {string[]}
 */
export function describeMetCode(cork){
    const met = cork?.metCode;
    if (!met)
    {
        return [];
    }
    const share = (/** @type {number} */ ran)=>`${(100 * ran / Math.max(1, met.ran)).toFixed(1)} %`;
    const why = Object.entries(met.byWhy).sort(([, a], [, b])=>b.ran - a.ran)
        .map(([name, { ran, starts }])=>`${name} ${share(ran)} (${starts} starts)`);
    const asItRan = Object.entries(met.asItRan).map(([name, ran])=>`${name} ${share(ran)}`);
    const often = met.often.map((/** @type {any} */ { most, ran, starts })=>
        `${Number.isFinite(most ?? Infinity) ? `to ${most}` : 'more'} ${share(ran)} (${starts})`);
    return [`interpreted for ${(met.forMs / 1000).toFixed(1)} s: ${(met.ran / 1e6).toFixed(2)} M`
        + ` instructions in ${met.stretches} stretches, ${met.leftOut} of them from starts there`
        + ' was no row for',
    `  read, having no record: ${met.read.first} for the first time, ${met.read.pushedOut} again,`
        + ` pushed out by others or too long to keep, ${met.read.rewritten} again, other bytes`
        + ' there',
    `  why, as it stands now: ${why.join(', ')}`,
    `  as it ran: ${asItRan.join(', ')}`,
    `  by how often a start was come to: ${often.join(', ')}`,
    ...met.top.map((/** @type {any} */ one)=>`  0x${one.address.toString(16).padStart(8, '0')}`
        + ` ${share(one.ran)}, ${one.ran} instructions in ${one.times} over ${one.halvings}`
        + ` halvings: ${one.why}`)];
}

/** Where an executor's time went, all of it from its start. @param {any} spent */
const describeSpent = spent=>{
    const seconds = (/** @type {number | undefined} */ ms)=>(ms === undefined ? 'not measured'
        : `${(ms / 1000).toFixed(1)} s`);
    return `of ${seconds(spent?.wallMs)}: in slices ${seconds(spent?.slicesMs)} (answers waited for`
        + ` ${seconds(spent?.answerWaitMs)},`
        + ` ${spent?.inChainYields ?? 'not measured'} turns of its queue`
        + ` ${seconds(spent?.inChainYieldMs)},`
        + ` ${spent?.sleeps ?? 'not measured'} sleeps by itself ${seconds(spent?.sleptMs)}),`
        + ` between them ${seconds(spent?.idleMs)}, forming there ${seconds(spent?.feedMs)}`;
};

/**
 * What an executor said of itself as it worked (`interpretedBy`), unasked and so there though its
 * report is not: what it interpreted and why, and its regions' pace.
 * @param {any} one  its row
 * @returns {string[]}
 */
export function describeBrief({ index, brief }){
    return !brief ? [] : [`e${index} at work, ${(brief.agoMs / 1000).toFixed(1)} s before this:`
        + ` ${describeShare(brief)}`, `  ${describeSpent(brief.spent)}`,
    `  ${describeKnownCode(brief)}`,
    ...describeMetCode(brief).map(line=>`  ${line}`),
    ...describeRegionPace(brief).map(line=>`  ${line}`)];
}

/**
 * Who made the rounds of the slices: a region entered or code without one interpreted up to the
 * next, in wasm, and what of them was the host's, by why it was asked.
 * @param {any} cork
 */
export function describeRounds(cork){
    const made = cork?.rounds;
    if (!(made?.slices > 0))
    {
        return 'rounds of the slices: not measured';
    }
    const asked = Object.entries(made.asked).sort(([, a], [, b])=>Number(b) - Number(a))
        .map(([why, n])=>`${why} ${n}`).join(', ');
    return `rounds of ${made.slices} slices, ${made.whole ?? 0} of them whole in wasm,`
        + ` ${made.begun ?? 0} begun by the host: in wasm`
        + ` ${cork.turnsInWasm} regions and`
        + ` ${made.stretches} stretches interpreted, by ${made.calls} calls; the host's`
        + ` ${made.host}; asked for: ${asked || 'nothing'}`;
}

/**
 * Whether the program had SSE take the smallest numbers for zero, which is not done
 * (`tiny-floats.js`): its tails of sound are then computed slowly and to another answer.
 * @param {any} cork
 */
export function describeTinyFloats(cork){
    const met = cork?.tinyFloats;
    if (met === undefined)
    {
        return 'FTZ and DAZ: not measured';
    }
    return met.slices === 0 ? 'FTZ and DAZ: not asked for as a slice ended'
        : `FTZ and DAZ: ${met.modes} asked for and not done, ${met.slices} slices of executor ${
            met.executor} ended so, the first at 0x${met.at.toString(16)}`;
}

/**
 * How much of its time a program spends in code with x87 arithmetic, and at which precision, by
 * the regions its slices ended in: Direct3D 7 to 9 set single on the thread that made the device,
 * and single is the dearer here. @param {any} cork
 */
export function describeX87(cork){
    const ends = cork?.x87Ends, of = cork?.sliceEnds;
    const all = (of?.flat ?? 0) + (of?.table ?? 0);
    if (ends === undefined || all === 0)
    {
        return 'x87 precision: not measured';
    }
    const share = (/** @type {number} */ n)=>`${(100 * n / all).toFixed(0)}%`;
    return `x87 precision: of ${all} slices that ended in translated code ${
        share(ends.floats + ends.single)} did in code at single (${
        share(ends.single)} of them all rounded from doubles), ${share(ends.wide)} at double or`
        + ` extended, ${share(ends.tested)} where it changes`;
}

/**
 * What the engine was given to compile against the room it has for it, and what of it turns over:
 * code held back for want of room (`codeRoom`) is told from a program that needs none.
 * @param {any} cork
 */
export function describeCodeRoom(cork){
    const code = cork?.codeRoom, lives = cork?.moduleLives;
    if (code?.used === undefined || typeof lives !== 'object')
    {
        return 'room for code: not measured';
    }
    const mb = (/** @type {number} */ bytes)=>`${(bytes / 2 ** 20).toFixed(1)} MB`;
    const room = Number.isFinite(code.room ?? Infinity) ? `of ${mb(code.room)}` : 'with no bound';
    const gone = Object.entries(cork.regionsGone ?? {}).sort(([, a], [, b])=>Number(b) - Number(a))
        .map(([why, n])=>`${why} ${n}`).join(', ');
    return `room for code: the run has ${mb(code.used)} of machine code by what its wasm is`
        + ` reckoned to make, ${room}, so a start is to be ${code.wanted} times as hot,`
        + ` for which ${code.heldBack} wait;`
        + ` this executor made ${mb(lives.bytes)} in ${lives.compiled} modules`
        + ` and holds ${mb(cork.heldBytes ?? 0)}; its regions left: ${gone || 'none'}`;
}

/**
 * The regions a program was in most, how fast each went and when its module was made (cork's
 * `regionPace`): one several times slower than all of them is code the engine has not compiled.
 * @param {any} cork @returns {string[]}
 */
export function describeRegionPace(cork){
    const pace = cork?.regionPace;
    if (!pace || !(pace.instructions > 0))
    {
        return ['regions by their pace: not measured (a look before this one has them timed, and'
            + ' slices with no call in them)'];
    }
    const { slices, instructions, ms, regions, lost } = pace;
    const mean = ms * 1e6 / instructions;
    return [`regions by their pace: ${slices} slices that crossed into nothing, ${
        (instructions / 1e6).toFixed(0)} M instructions, ${mean.toFixed(2)} ns each${
        lost > 0 ? `; ${lost} slices of regions past those kept` : ''}`,
    ...regions.map((/** @type {any} */ one)=>`  0x${one.entry.toString(16).padStart(8, '0')} ${
        (100 * one.instructions / instructions).toFixed(1)} % ${
        one.nsAnInstruction.toFixed(2)} ns (${(one.nsAnInstruction / mean).toFixed(1)} of the`
        + ` mean), module made at ${one.madeMs === null ? 'no time told: let go'
            : `${(one.madeMs / 1000).toFixed(0)} s`}`)];
}

/**
 * The held modules by what made them (cork's `heldKinds`): many batch modules of a region
 * or two each are code no relink gathered.
 * @param {any} kinds
 */
const heldKindsOf = kinds=>(kinds === null || typeof kinds !== 'object' ? 'not measured'
    : ['batch', 'relinked', 'adopted'].map(kind=>`${kind} ${kinds[kind]?.modules ?? 0}`
        + ` (${kinds[kind]?.regions ?? 0} regions)`).join(', '));

/**
 * The compiled modules the run's thread keeps for its processes, in one line
 * (`app.storeModules()`). Retirement counts immediate drops on request.
 *
 * @param {any} figures  the holder's figures, or why there are none
 * @returns {string}
 */
export function describeStoreModules(figures){
    if (figures === null || typeof figures !== 'object')
    {
        return `store modules: ${typeof figures === 'string' ? figures : 'not measured'}`;
    }
    return `store modules: ${figures.held} held (${mib(figures.bytes)} MiB), ${figures.added}`
        + ` added, ${figures.hits} sent again, ${figures.dropped} let go, of them`
        + ` ${figures.retired ?? 'not measured'} retired after replacement or eviction`;
}

/**
 * What the programs wrote to their files, in one line (the filesystem layer's `pageFile`):
 * the memory held for pieces being written, which no disk relieves, and the pieces put in
 * the run's cache, which may go to the disk.
 *
 * @param {any} layers  a run's layer diagnostics
 * @returns {string}
 */
export function describePageFile(layers){
    const metrics = (layers ?? []).find((/** @type {any} */ layer)=>
        layer.name === 'filesystem')?.metrics;
    const file = metrics?.pageFile;
    if (!file)
    {
        return metrics ? 'page file: none, the files the program wrote are not in the run\'s cache'
            : 'page file: not measured';
    }
    const mb = (/** @type {number | undefined} */ bytes)=>(bytes === undefined ? 'not measured'
        : `${(bytes / 2 ** 20).toFixed(1)} MiB`);
    const refused = ['refused', 'full', 'unread'].filter(what=>file[what] !== undefined)
        .map(what=>`; ${what}: ${file[what]}`).join('');
    return `page file: ${mb(file.workingBytes)} held for ${file.workingPieces} pieces being`
        + ` written (at most ${mb(file.workingPeak)}, put past ${mb(file.workingLimit)}),`
        + ` ${file.holds} holds taken;`
        + ` ${mb(file.keptBytes)} in ${file.keptPieces} pieces in the cache, ${file.put} put`
        + ` (${mb(file.putBytes)}), ${file.loaded} brought into memory to be written,`
        + ` ${file.copied} copied as another held them; ${file.diskFull} writes refused,`
        + ` ${file.outstanding} contents handed out${refused}`;
}

/**
 * Which instruments of a run changed what its memory dump measured, or null where none did
 * (`tools/run/README.md` has the figures).
 *
 * @param {{ memoryDumps: number[], cpuProfile: number, heapSnapshots: number[] }} options
 * @returns {string | null}
 */
export function describeSpoiled({ memoryDumps, cpuProfile, heapSnapshots }){
    const last = Math.max(...memoryDumps);
    const by = [...cpuProfile > 0 ? ['--cpu-profile'] : [],
        ...heapSnapshots.some(at=>at <= last) ? ['--heap-snapshot'] : []];
    return memoryDumps.length === 0 || by.length === 0 ? null
        : `the memory dump is not the run's own: ${by.join(' and ')} beside it put tens to hundreds`
            + ' of MB on the renderer\'s malloc; take each in a run of its own';
}

/**
 * When an executor was opened by need or let go and by what share of a window, how often one
 * came back within a minute, and the threads that ran whole windows with no call into the host:
 * one that spins looks like one that computes, and may have had an executor for nothing.
 *
 * @param {{ soonAgain: number, changes: { atMs: number, index: number, opened: boolean,
 *     share: number }[], spun: Record<string, number> } | null | undefined} need
 *     The scheduler's `executorNeed`.
 * @param {{ bytes: number, refused: number } | null} [room]  The cpu layer's `executorRoom`.
 * @returns {string[]}
 */
export function describeNeed(need, room = null){
    if (!need)
    {
        return ['executors by need: not measured'];
    }
    const spun = Object.entries(need.spun).sort(([, left], [, right])=>right - left).slice(0, 4);
    return [`executors by need: ${need.changes.map(({ atMs, index, opened, share })=>
        `${index} ${opened ? 'asked for' : 'let go'} at ${(atMs / 1000).toFixed(1)} s (${
            Math.round(share * 100)} % waited)`).join(', ') || 'none asked for or let go'}; ${
        need.soonAgain} back within a minute${room === null ? '' : `; their pages ${
        Math.round(room.bytes / 1048576)} MiB, none free for one ${room.refused} times`}`,
    ...spun.length === 0 ? [] : [`  seconds a thread ran through with no call into the host: ${
        spun.map(([name, seconds])=>`${name} ${seconds}`).join(', ')}`]];
}

/**
 * How long a thread stood between the end of its wait and its first instruction: on the process's
 * own executor, and on another until its slice was given there, with what the other then took.
 *
 * @param {{ boundsUs: number[], here: Woken, elsewhere: Woken } | null | undefined} wakes
 *     The scheduler's `wakes`.
 * @param {({ slices: number, takenAfterMs?: number } | null | undefined)[]} [spent]  Each other
 *     executor's account.
 * @typedef {{ count: number, ms: number, under: number[] }} Woken
 * @returns {string[]}
 */
export function describeWakes(wakes, spent = []){
    if (!wakes)
    {
        return ['woken threads: not measured'];
    }
    const mean = (/** @type {number} */ ms, /** @type {number} */ count)=>
        (count === 0 ? 'none' : `${(ms * 1000 / count).toFixed(0)} us each`);
    const line = (/** @type {Woken} */ { count, ms, under })=>`${count}, ${mean(ms, count)}${
        count === 0 ? '' : ` (${wakes.boundsUs.map((bound, at)=>`<${bound} us ${under[at]}`)
            .join(', ')}, longer ${under.at(-1)})`}`;
    const taken = spent.filter(one=>one?.takenAfterMs !== undefined);
    const slices = taken.reduce((sum, one)=>sum + /** @type {any} */ (one).slices, 0);
    const after = taken.length === 0 ? 'not measured'
        : mean(taken.reduce((sum, one)=>sum + Number(one?.takenAfterMs), 0), slices);
    return [`woken threads run here: ${line(wakes.here)}`,
        `  given to another executor: ${line(wakes.elsewhere)};`
            + ` a slice given is taken there after ${after}`];
}

/** How long after threads could run on an executor its cost to the frames is looked for, and how
 * long before: a game's thread met its code again there for some seconds. */
const OPENING_MS = 10_000;
const LONG_FRAMES_MS = 60_000;

/**
 * What opening an executor cost the program: how long it took the program's code before threads
 * were let on it (`cpu.takeCode`), and the long frames from then on beside those before.
 *
 * @param {{ index: number, asked: number, open: number, ready?: number, listed?: number,
 *     taken?: number, made?: number, failed?: string }[]} opened  `executorsOpened`
 * @param {{ startedAt: number, ms: number }[]} frames  The run's frames, on the same clock.
 * @returns {string[]}
 */
export function describeOpenings(opened, frames){
    const between = (/** @type {number} */ from, /** @type {number} */ to)=>frames
        .filter(one=>one.startedAt + one.ms > from && one.startedAt < to).map(one=>one.ms);
    const longest = (/** @type {number} */ from, /** @type {number} */ to)=>{
        const ms = between(from, to);
        return ms.length === 0 ? 'not measured' : `${Math.max(...ms).toFixed(1)} ms`;
    };
    const over = (/** @type {number} */ from, /** @type {number} */ to)=>{
        const ms = between(from, to);
        return ms.length === 0 ? 'not measured' : [100, 200].map(least=>
            `${ms.filter(one=>one > least).length} past ${least} ms`).join(', ');
    };
    return opened.flatMap(({ index, asked, open, ready = open, listed = 0, taken = 0, made = 0,
        failed })=>[
        `executor ${index} asked for at ${(asked / 1000).toFixed(1)} s, open ${
            (open - asked).toFixed(0)} ms later, to threads ${(ready - open).toFixed(0)
        } ms after, ${
            listed === 0 ? 'with no code taken ahead' : `with ${taken} of ${listed} regions, ${
                (made / 1024).toFixed(0)} KB of them made anew`}${failed ? ` (${failed})` : ''}`,
        `  longest frame ${longest(asked, ready + OPENING_MS)
        } from the asking to 10 s after that, ${
            longest(asked - OPENING_MS, asked)} in the 10 s before`,
        `  in the minute after: ${over(ready, ready + LONG_FRAMES_MS)}; in the minute before: ${
            over(asked - LONG_FRAMES_MS, asked)}`]);
}

/**
 * What mapping files (images, views) held the program's thread for, and what its waits for
 * pages of memory did, in one line.
 *
 * @param {{ mappings: { count: number, ms: number, most: number, missed: number,
 *     left: number },
 *     roomWaits: { count: number, ms: number, most: number, refused: number } } | null
 *     | undefined} told  the cpu layer's `frames`
 * @returns {string}
 */
export function describeMappings(told){
    if (!told)
    {
        return 'files mapped: not measured';
    }
    const { mappings, roomWaits } = told;
    return `files mapped: ${mappings.count}, ${mappings.ms.toFixed(0)} ms in all, the longest`
        + ` ${mappings.most.toFixed(0)} ms; ${mappings.missed} met bytes not here yet,`
        + ` ${mappings.left} of them left to their first access; the thread waited for pages`
        + ` ${roomWaits.count} times, ${roomWaits.ms.toFixed(0)} ms in all,`
        + ` the longest ${roomWaits.most.toFixed(0)} ms, ${roomWaits.refused} refused`;
}

/**
 * What the other executors took off the process's own: how long a stretch would have taken one
 * executor, against how long it took. One would not have waited for the others, and would have run
 * their slices itself: by time, for as long as they computed there; by instructions, at the rate
 * of its own slices. Neither is proven: a thread that spins counts as work in both, and in the
 * second one whose code is of another kind.
 *
 * @param {{ own: any, remotes: any[] } | null | undefined} now
 *     The scheduler's `sharedTime` and each other executor's `slicesMs` and `answerWaitMs`.
 * @param {{ own: any, remotes: any[] } | null} [then]  The same as the stretch began.
 * @returns {{ wall: number, byTime: number | null, byInstructions: number | null } | null}
 *     The stretch in ms, and how many times as long one would have taken: 1 is nothing gained.
 */
export function takenOff(now, then = null){
    if (!now?.own)
    {
        return null;
    }
    const since = (/** @type {string} */ name)=>now.own[name] - (then?.own?.[name] ?? 0);
    const wall = since('hereMs') + since('answerMs') + since('waitMs') + since('betweenMs');
    const computed = now.remotes.map(one=>{
        const before = then?.remotes.find(other=>other.index === one.index);
        return one.slicesMs === null || one.answerWaitMs === null ? NaN
            : one.slicesMs - one.answerWaitMs
                - ((before?.slicesMs ?? 0) - (before?.answerWaitMs ?? 0));
    });
    // One closed or not answering leaves the sum short, or behind what was said before.
    const others = computed.some(ms=>!(ms >= 0)) || computed.length === 0 ? null
        : computed.reduce((sum, ms)=>sum + ms, 0);
    if (!(wall > 0))
    {
        return null;
    }
    return { wall,
        byTime: others === null ? null : (wall - since('waitMs') + others) / wall,
        byInstructions: since('hereRetired') > 0 ? (wall - since('waitMs')
            + since('hereMs') * since('elsewhereRetired') / since('hereRetired')) / wall : null };
}

/**
 * `takenOff` over a stretch, in a line.
 * @param {string} when @param {ReturnType<typeof takenOff>} taken
 */
export function describeTakenOff(when, taken){
    const worth = (/** @type {number | null | undefined} */ times)=>
        (typeof times === 'number' ? times.toFixed(2) : 'not measured');
    return `one executor would have taken ${when}, ${taken === null ? '-'
        : (taken.wall / 1000).toFixed(1)} s, so many times as long: by time ${
        worth(taken?.byTime)}, by instructions ${worth(taken?.byInstructions)}`;
}

/**
 * How much of its slices' time a process ran while another thread was ready to compute as well,
 * which is the most an executor more could take off it; then what each thread stood ready, ran
 * and retired. One that spins without a call stands ready and retires as if it computed: the
 * scheduler cannot tell it, and its instructions a ms are for the reader to compare.
 *
 * @param {{ ms: number[], most: number, mostOver: number, mostAt: number, shares?: string,
 *     threads: Record<string, number[]> } | null | undefined} together
 *     The scheduler's `parallel`, with its `threadTimes`.
 * @returns {string[]}
 */
export function describeTogether(together){
    const all = (together?.ms ?? []).reduce((sum, ms)=>sum + ms, 0);
    if (!together || all === 0)
    {
        return ['two threads ready to compute at once: not measured'];
    }
    const two = all - together.ms[0];
    const threads = Object.entries(together.threads).filter(([, [instructions]])=>instructions > 0)
        .sort(([, left], [, right])=>right[1] - left[1]).slice(0, 6);
    return [`two threads ready to compute at once: ${(two / 1000).toFixed(1)} s of ${
        (all / 1000).toFixed(1)} s of slices (${(100 * two / all).toFixed(1)} %), at most ${
        (100 * together.most).toFixed(1)} % of ${together.mostOver} seconds together, ${
        together.mostAt} s into the run`,
    ...together.shares ? [`  each second's share, per cent, from the first slice to the last such`
        + ` second: ${together.shares}`] : [],
    ...threads.map(([name, [instructions, ran, ready]])=>`  ${name}: stood ready ${
        (ready / 1000).toFixed(1)} s, ran ${(ran / 1000).toFixed(1)} s, retired ${
        (instructions / 1e6).toFixed(0)} M`)];
}

/**
 * Whether the audio device took what the program played. Loud where it took nothing: the player
 * page was mute for a week, each run's figures saying so and no one reading them.
 *
 * @param {any} audio  the audio layer's figures, or null
 * @returns {string}
 */
export function describeSoundTaken(audio){
    if (typeof audio?.deviceBlocks !== 'number' || typeof audio.pumps !== 'number')
    {
        return 'sound: what the device took is not measured';
    }
    // A pump with no track open is an idle one, so any other had something to play.
    const played = audio.pumps > audio.idlePumps;
    return !played ? 'sound: the program opened none'
        : audio.deviceBlocks > 0 ? `sound: the device took ${audio.deviceBlocks} blocks,`
            + ` ${audio.starvedBlocks ?? 0} of them with too little there`
            : '!!! NO SOUND: the program plays and the audio device took no block of it: no one'
                + ' pressed to start it, the page connected no speaker, or its worklet is not'
                + ' this build\'s !!!';
}

/**
 * Whether translated code reads the program's memory at a constant or by the frame table
 * (`flatSpace`). Loud where by the table: a program that does little but read and write ran 1.45
 * times slower so (24.12.2026), and figures of two runs on different roads say nothing.
 *
 * @param {any} cork  the translator's figures, or null
 * @param {(hot: number) => number} flatBytesOf  the engine's rule (app.js), so that the size
 *     named is its own
 * @returns {string}
 */
export function describeMemoryRoad(cork, flatBytesOf){
    if (typeof cork?.oneRun !== 'boolean')
    {
        return 'memory: oneRun not measured';
    }
    const least = Array.from({ length: 64 }, (_, k)=>(k + 1) * 64).find(mb=>
        flatBytesOf(mb * 2 ** 20) > 0);
    if (cork.oneRun && (cork.runLeft || cork.framesMapped === true))
    {
        const { frame, retired } = cork.framesMappedAt ?? {};
        return `!!! THE RUN WAS LEFT, THE SLOW ROAD: ${cork.runLeft?.why ?? 'no reason given'}`
            + `${frame === undefined ? '' : `, first at 0x${(frame * 0x10000).toString(16)}`}`
            + `, after ${retired ?? '?'} instructions; from there on every read goes by the frame`
            + ' table, and these figures are not to be set beside a run\'s that kept it !!!';
    }
    return cork.oneRun ? 'memory: oneRun true, read at a constant'
        : `!!! oneRun: false, THE SLOW ROAD: ${cork.noRunFor ?? 'no reason given'}; a 32-bit`
            + ` program has one from ${least} MB up here, and these figures are not to be set`
            + ' beside such a one\'s !!!';
}

/**
 * How full the hash of entries into translated code is, which a small bottle has a small one of
 * (core's `entrySlotsOf`). Loud where it is full: what it has no room for is reached through the
 * host each time, and Gothic 3 left translated code 42.7 million times in four minutes so.
 *
 * @param {any} cork  the translator's figures, or null
 */
export function describeEntryHash(cork){
    if (!(cork?.hashSlots > 0))
    {
        return 'entry hash: not measured';
    }
    const { entries, entriesAll, hashSlots } = cork;
    const said = `${entries} of ${hashSlots} slots live (${
        (entries / hashSlots * 100).toFixed(0)} %)`;
    return entries < hashSlots * 0.75 ? `entry hash: ${said}`
        : `!!! THE ENTRY HASH IS FULL: ${said}, ${entriesAll - entries} entries reached through the`
            + ' host each time; a larger one is cork\'s `hashSlots` !!!';
}

/**
 * The tab's account in one line. It is no measurement: the browser's own part is one
 * constant (app.js) and a translated module its wasm bytes by a factor, so the line says so
 * and names what measures the tab.
 *
 * @param {any} figures  the cpu layer's `tabMemory`, or null
 * @returns {string}
 */
export function describeTabMemory(figures){
    return 'tab memory, the engine\'s own estimate (a constant for the browser, a factor for'
        + ` translated modules; what the tab really holds is the footprint's line): ${
            figures ? JSON.stringify(figures) : 'not measured'}`;
}

/**
 * What the browser's processes really held as the run played, in one line: at the end and at
 * most, the page's renderer first.
 *
 * @param {{ at: number, held?: import('./memory-dump.mjs').Footprint, failed?: string }[]} looks
 *     `at`: seconds into the run
 * @returns {string}
 */
export function describeFootprint(looks){
    const read = looks.flatMap(({ at, held })=>(held ? [{ at, ...held }] : []));
    const failed = looks.filter(one=>one.failed !== undefined);
    if (read.length === 0)
    {
        return `memory really held: not measured, ${failed[0]?.failed
            ?? 'the run ended before the first look'}`;
    }
    const last = read[read.length - 1];
    const most = read.reduce((one, other)=>((other.renderer ?? 0) > (one.renderer ?? 0)
        ? other : one));
    /** @param {number | null} held */
    const mb = held=>(held === null ? 'not measured' : `${mib(held)} MiB`);
    return `memory really held (private footprint, ${read.length} looks${failed.length === 0 ? ''
        : `, ${failed.length} more failed: ${failed[0].failed}`}): the page's renderer`
        + ` ${mb(last.renderer)} at ${last.at} s, at most ${mb(most.renderer)} at ${most.at} s;`
        + ` the GPU process ${mb(last.gpu)}; the whole browser ${mb(last.all)}`;
}

/**
 * What the watch of memory given back looked at (`--watch-left`) and found written since.
 *
 * @param {{ rooms: any, pages: any }} watched
 */
export function describeWatchedLeft({ rooms, pages }){
    const said = (/** @type {string} */ what, /** @type {any} */ one)=>(one
        ? `${one.given} ${what} given back, ${one.looked} looks, ${one.found} written after`
        : `${what} NOT WATCHED`);
    return `memory given back: ${said('rooms of the cache', rooms)}; ${said('pages', pages)}`;
}

/**
 * Who holds the bottle's pages, by kind, the most first (`runPlaces`, `runCache`): what a run
 * that is refused memory is short of.
 *
 * @param {any} places @param {any} cache
 */
export function describeBottle(places, cache){
    if (!places || typeof cache?.segmentBytes !== 'number')
    {
        return 'the bottle\'s pages: not measured';
    }
    const mb = (/** @type {number} */ bytes)=>`${(bytes / 2 ** 20).toFixed(1)} MB`;
    const kinds = [['the programs\' frames', places.frames],
        ['the cache\'s bodies', cache.segmentBytes],
        ['the processes\' tables and the cache\'s own words', places.cache - cache.segmentBytes],
        ['placed by the engine', places.placed + places.taken], ['free', places.free]];
    return `the bottle's pages: ${kinds.sort((a, b)=>b[1] - a[1])
        .map(([what, bytes])=>`${what} ${mb(bytes)}`).join(', ')}; the memory is ${
        mb(places.length)} long, ${mb(places.above)} of what is no program's past its low part`;
}

/**
 * What the program was given past its RAM, how much of it lies on the disk and how fast it comes
 * back: a game that drowns in its page file is told by the pages a second.
 *
 * @param {any[] | null | undefined} layers  the report's tables, the cpu's among them
 * @param {number} seconds  the program ran
 */
export function describePaging(layers, seconds){
    const { guestMemory: memory, frames, machineMemory }
        = layers?.find(({ name })=>name === 'cpu')?.metrics ?? {};
    if (typeof memory?.given !== 'number' || typeof frames?.pagesIn !== 'number')
    {
        return 'given past the RAM: not measured';
    }
    const mb = (/** @type {number} */ bytes)=>`${(bytes / 2 ** 20).toFixed(0)} MB`;
    const past = Math.max(0, memory.given - memory.ceiling);
    const rate = seconds > 0 ? `${(frames.pagesIn / seconds).toFixed(0)} a second` : 'not timed';
    return `given ${mb(memory.given)} of a limit of ${mb(memory.limit)}: ${mb(past)} past the RAM`
        + ` of ${mb(memory.ceiling)}; ${mb(frames.onDisk * 65536)} on the disk now, ${
            frames.pagesOut} pages of 64 KB put out and ${frames.pagesIn} brought back (${rate}),`
        + ` ${memory.refused + memory.roomsRefused + (machineMemory?.refused ?? 0)} gifts refused`;
}

/**
 * How long the program's thread stood for pages of its space, by the half minute: what a load
 * costs is told apart from a hitch in play. Those with none are left out.
 *
 * @param {number[] | null | undefined} standing  `paging-times.js`
 */
export function describeStanding(standing){
    if (!standing)
    {
        return 'stood for pages: not measured';
    }
    const parts = [];
    for (let at = 0; at < standing.length; at += 9)
    {
        const said = ['room', 'read back', 'written'].map((what, kind)=>{
            const [count, ms, most] = standing.slice(at + kind * 3, at + kind * 3 + 3);
            return count > 0 ? `${what} ${count} in ${ms.toFixed(0)} ms, the longest ${
                most.toFixed(1)}` : '';
        }).filter(Boolean);
        said.length > 0 && parts.push(`from ${at / 9 * 30} s: ${said.join(', ')}`);
    }
    return `stood for pages: ${parts.join('; ') || 'never'}`;
}

/**
 * What the run's memory holds beside the cache and the programs' frames (`runPlaces`).
 *
 * @param {any} places
 */
export function describeRunPlaces(places){
    if (!places)
    {
        return 'placed in the run\'s memory: not measured';
    }
    const mb = (/** @type {number} */ bytes)=>`${(bytes / 2 ** 20).toFixed(1)} MB`;
    return `placed in the run's memory: ${mb(places.placed)}, ${mb(places.touched)} of it touched,`
        + ` in ${places.runs} places of whole pages; by name ${Object.entries(places.byName ?? {})
            .sort(([, a], [, b])=>b.bytes - a.bytes).slice(0, 16).map(([name, own])=>`${name} ${
                mb(own.bytes)} in ${own.ranges} (${mb(own.touched)})`).join(', ')
            || 'not measured'}; the longest ${places.ranges.slice(0, 8)
            .map((/** @type {any} */ one)=>`${one.name ? `${one.name} ` : ''}${mb(one.bytes)} (${
                mb(one.touched)})`).join(', ')}`;
}

/**
 * Whose the pages of the program's own memory are, by kind and the largest one by one (the win32
 * layer's `guestHeld`): what of them is the engine's is what it can give back.
 *
 * @param {any} held
 */
export function describeGuestHeld(held){
    if (!held)
    {
        return 'the program\'s memory by owner: not measured';
    }
    const mb = (/** @type {number} */ bytes)=>`${(bytes / 2 ** 20).toFixed(1)} MB`;
    const reserve = held.reserve ?? 0;
    const kinds = [...Object.entries(held.kinds), ['held for no block', held.slack - reserve],
        ...reserve > 0 ? [['freed, kept for the next blocks', reserve]] : []];
    const { cells } = held;
    const small = cells ? `; the guest heap's ${cells.slabs} slabs: ${mb(cells.live)} live, ${
        mb(cells.cached)} in its caches, ${mb(cells.free)} free, ${
        mb(cells.bytes - cells.live - cells.cached - cells.free)} no cell's, ${
        cells.sparse} slabs less than a quarter live` : '';
    const within = held.asked === undefined ? ''
        : `; the heaps' blocks were asked for as ${mb(held.asked)}${small}`;
    return `the program's memory by owner: ${mb(held.bytes)}; ${kinds.sort((a, b)=>b[1] - a[1])
        .map(([what, bytes])=>`${what} ${mb(bytes)}`).join(', ')}${within}; the largest ${held.areas
        .map((/** @type {any} */ one)=>`${one.what} at 0x${one.at.toString(16)} ${mb(one.held)
        } of ${mb(one.bytes)}`).join(', ')}`;
}

/** The longest call of the disk within a hold. @param {any} call @returns {string} */
const holdCall = call=>(call ? ` (${call.call} ${call.file} ${call.ms.toFixed(1)}, ${
    call.bytes} bytes)` : '');

/** Why the cache let a body go that its disk should have had (Cellar's `figures().goneWhy`). */
const DISK_LOSSES = ['diskFull', 'refused', 'notOpen', 'lost'];

/**
 * The run cache's disk, and the bodies gone for want of it apart from those let go in the
 * ordinary way: such a one is fetched or made again, or missed.
 *
 * @param {any} figures  the cache's `figures()`
 */
function describeCacheDisk(figures){
    const said = (/** @type {number | undefined} */ value)=>value ?? 'not measured';
    const size = (/** @type {number | undefined} */ value)=>(value === undefined ? 'not measured'
        : `${mib(value)} MiB`);
    const why = figures.goneWhy;
    const named = (/** @type {string[]} */ names)=>names.map(name=>`${name} ${why[name]}`)
        .join(', ') || 'none';
    const reasons = Object.keys(why ?? {});
    // No bound is Infinity, which a page hands over as null.
    const most = figures.diskMostBytes === Infinity || figures.diskMostBytes === null
        ? 'no bound' : size(figures.diskMostBytes);
    return `its disk ${size(figures.diskBytes)} of ${most} (full ${said(figures.diskFull)} times,`
        + ` no pack open ${said(figures.packNotOpen)}, failures ${said(figures.diskFailures)}),`
        + ` given way ${size(figures.gaveWayBytes)}; gone though the disk should have had them:`
        + ` ${why ? named(reasons.filter(name=>DISK_LOSSES.includes(name))) : 'not measured'}`
        + `; gone else: ${why ? named(reasons.filter(name=>!DISK_LOSSES.includes(name)))
            : 'not measured'}`;
}

/**
 * What the cache's segments hold beside its bodies, and the memory they lie in.
 *
 * @param {any} figures  the cache's `figures()`
 */
function describeFreeRoom(figures){
    const size = (/** @type {number | undefined} */ value)=>(value === undefined ? 'not measured'
        : `${mib(value)} MiB`);
    return `free in its segments: whole pages between bodies ${size(figures.freeInsideBytes)},`
        + ` past the last ${size(figures.freeEndBytes)}, in pages a body lies in`
        + ` ${size(figures.holeBytes)}; the run's memory is ${size(figures.memoryBytes)} long,`
        + ` ${describeGiven(figures.given)}`;
}

/**
 * How much of the run's memory was ever given out, and who held it as that last grew. The tab
 * pays for what of it was written, so for no more than this.
 *
 * @param {any} given  the cache's `figures().given`
 */
function describeGiven(given){
    if (!given)
    {
        return 'given out not measured';
    }
    const { most } = given;
    return `given out ever ${mib(given.bytes)} MiB (free of it now ${mib(given.freeBytes)});`
        + ` at ${mib(most.atBytes)} MiB: the program ${mib(most.frames)}, the cache`
        + ` ${mib(most.cache)}, the engine's places and the processes' tables`
        + ` ${mib(most.placed + most.taken)}, free ${mib(most.free)}${describeLetOut(given)}`;
}

/** Why pages held back were let out (Cellar's `LET_OUT`). */
const LET_OUT = { refused: 'nothing could go', stood: 'a wait stood',
    soon: 'pages came straight back', body: 'a body had no room' };

/**
 * What `residentMemory` holds back still, and what was let out, why and in which half minute.
 *
 * @param {any} given
 */
function describeLetOut({ heldBackBytes = 0, letOut = [] }){
    if (heldBackBytes === 0 && letOut.length === 0)
    {
        return '';
    }
    return `; held back ${mib(heldBackBytes)}, let out ${letOut.length === 0 ? 'none'
        : letOut.map((/** @type {{ cause: keyof LET_OUT, fromS: number, pages: number }} */ one)=>
            `${(one.pages / 16).toFixed(0)} from ${one.fromS} s (${LET_OUT[one.cause]})`)
            .join(', ')}`;
}

/**
 * What each space wrote to the disk and read back: written and never read was work for nothing.
 *
 * @param {any} figures  the cache's `figures()`
 */
function describeDiskWays({ spacesWritten, spacesBack }){
    if (!spacesWritten)
    {
        return 'disk by space not measured';
    }
    const went = Object.entries(spacesWritten).filter(([name, one])=>one === null
        || one.times > 0 || spacesBack?.[name]?.times > 0);
    return `disk by space: ${went.map(([name, one])=>{
        if (one === null)
        {
            return `${name} not counted`;
        }
        const back = spacesBack?.[name];
        return `${name} written ${one.times} (${mib(one.bytes)} MiB), gone unread ${one.unread}`
            + ` (${mib(one.unreadBytes)} MiB), read back ${back ? `${back.times}`
                + ` (${mib(back.bytes)} MiB)` : 'not measured'}`;
    }).join(', ') || 'nothing'}`;
}

/**
 * The run's cache in one line: its budget, the segments and bytes placed now
 * and at most, hot and cold bodies, what went to the run's folder and back.
 *
 * @param {any} figures  `app.runCache()`: the keeper's figures, or why there are none
 * @returns {string}
 */
export function describeRunCache(figures){
    if (figures === null || typeof figures !== 'object')
    {
        return `run cache: ${typeof figures === 'string' ? figures : 'not measured'}`;
    }
    return `run cache: budget ${mib(figures.budget)} MiB,`
        + ` segments ${figures.segments} (${mib(figures.segmentBytes)} MiB,`
        + ` at most ${mib(figures.segmentBytesPeak)}),`
        + ` placed ${mib(figures.placedBytes)} MiB (at most ${mib(figures.placedBytesPeak)}),`
        + ` hot ${figures.hot} (${mib(figures.hotBytes)} MiB), cold ${figures.cold}`
        + ` (${mib(figures.coldBytes)} MiB), written ${figures.written}`
        + ` (${mib(figures.writtenBytes)} MiB), cooled ${figures.cooled ?? 0},`
        + ` raised ${figures.raised ?? 0}, gone ${figures.gone},`
        + ` refused for room ${figures.refusedRoom ?? 0}, too large ${figures.refusedLarge ?? 0},`
        + ` room asked ${figures.roomAsked ?? 'not measured'},`
        + ` pages given to the run's memory ${figures.gaveForDemand ?? 'not measured'},`
        + ` homes of frames asked of it ${figures.placesAsked === undefined ? 'not measured'
            : `${figures.placesAsked} times, kept ${figures.placesStayed}; held memory weighed`
                + ` ${figures.heldWeighed} times, bodies let go of for a home`
                + ` ${figures.cooledForPlace ?? 'not measured'}`},`
        + ` ${describeHeld(figures.held)},`
        + ` its thread held at most ${figures.holdMsPeak === undefined ? 'not measured'
            : Object.entries(figures.holdMsPeak).map(([what, ms])=>`${what} ${ms.toFixed(1)}${
                holdCall(figures.holdDiskPeak?.[what])}`).join(', ') + ' ms'}`
        + (figures.holdMsTotal === undefined ? '' : `, in all ${Object.entries(figures.holdMsTotal)
            .map(([what, ms])=>`${what} ${ms.toFixed(0)}`).join(', ')} ms`)
        + (figures.openFlushes === undefined ? '' : `, at its open ${figures.openFlushes} flushes`
            + ` of what a run before left (${figures.openFlushMs.toFixed(1)} ms, at most`
            + ` ${figures.openFlushMsPeak.toFixed(1)}), ${figures.sumsChecked} bodies held against`
            + ` their sums, ${figures.sumsWrong} of them wrong`)
        + `, ${describeCacheDisk(figures)}; ${describeDiskWays(figures)}`
        + `; ${describeFreeRoom(figures)}`
        + describeSpaces(figures.spaces)
        + (figures.roundingBytesPeak === undefined ? '; at the most placed: not measured'
            : `; at the most placed (${mib(figures.placedBytesPeak)} MiB), rounding`
                + ` ${mib(figures.roundingBytesPeak)} MiB`
                // Weighed short of the peak: said at what, as their blocks do not add up to it.
                + (figures.spacesPeakAt === undefined
                    || figures.spacesPeakAt === figures.placedBytesPeak ? ''
                    : `, the spaces weighed at ${mib(figures.spacesPeakAt)} MiB`)
                + describeSpaces(figures.spacesPeak));
}

/**
 * The memory held in the cache, which nothing moves: by the first part of its names, the largest
 * first.
 *
 * @param {Record<string, { holds: number, bytes: number, placedBytes: number,
 *     mostBytes: number }> | undefined} held
 */
function describeHeld(held){
    if (held === undefined)
    {
        return 'held memory not measured';
    }
    const all = Object.entries(held).sort(([, one], [, other])=>other.mostBytes - one.mostBytes);
    return `held memory ${all.length === 0 ? 'none' : all.map(([name, one])=>`${name} ${one.holds}`
        + ` of ${mib(one.bytes)} MiB in ${mib(one.placedBytes)}, at most ${mib(one.mostBytes)}`)
        .join('; ')}`;
}

/** What rounding to blocks costs a space: a share of the blocks it holds. */
const roundingOf = (/** @type {{ hotBytes: number, placedBytes: number }} */ one)=>(
    one.placedBytes > 0
        ? `${Math.round((one.placedBytes - one.hotBytes) / one.placedBytes * 100)} %` : 'none');

/**
 * Each space of the run's cache, by the part of a name before its first '/':
 * its bodies, those in memory and the blocks they take, and what rounding to
 * blocks costs it.
 *
 * @param {Record<string, { bodies: number, bytes: number, hotBytes: number,
 *     placedBytes: number }> | undefined} spaces
 */
const describeSpaces = spaces=>{
    if (spaces === undefined)
    {
        return '; spaces not measured';
    }
    return Object.entries(spaces).map(([name, one])=>`; ${name}: ${one.bodies} bodies`
        + ` (${mib(one.bytes)} MiB), in memory ${mib(one.hotBytes)} MiB in blocks of`
        + ` ${mib(one.placedBytes)} MiB, rounding ${roundingOf(one)}`)
        .join('');
};

/**
 * Which process the report is of, with the frames every process presented:
 * the facade speaks for the process started last, the report for the one that
 * presented the most.
 *
 * @param {{ image: string, frames: number | null, worker: boolean, chosen: boolean,
 *     created?: string[] }[] | undefined} processes
 * @param {string | null} [failed]  why the processes could not be looked at, when they could not
 * @returns {string[]}
 */
export function describeProcesses(processes, failed = null){
    if (failed)
    {
        return [`processes: not measured, looking at them failed: ${failed}`];
    }
    if (!processes || processes.length === 0)
    {
        return ['processes: not measured'];
    }
    const chosen = processes.find(one=>one.chosen);
    return [chosen ? `report of ${chosen.image}, the process that presented the most frames`
        : 'report of the process the facade speaks for (the newest); no other presented more',
    ...processes.map(one=>`  ${one.chosen ? '*' : ' '} ${one.image}`
        + `${one.worker ? ' (worker)' : ''}:`
        + ` ${one.frames === null ? 'frames not measured' : `${one.frames} frames`}`
        + `${one.created?.length ? `, graphics ${one.created.join(' ')}` : ''}`)];
}

/**
 * What each process of a run made its processor do, one that is over too, and all of them: a
 * launcher and its game told apart (`app.debug.accounts`).
 *
 * @param {any} accounts @returns {string[]}
 */
export function describeAccounts(accounts){
    if (!accounts?.processes)
    {
        return [`processors by process: not measured (${accounts?.notAnswered
            ?? 'the report has none'})`];
    }
    /** @param {number | undefined} instructions @param {any} sum */
    const counts = (instructions = 0, sum)=>{
        const refused = Object.values(sum?.refused ?? {}).reduce((all, one)=>all + one, 0);
        const share = 100 * (sum?.retired ?? 0) / Math.max(1, instructions);
        return `${(instructions / 1e6).toFixed(1)} M instructions, ${
            share.toFixed(1)} % translated, ${
            sum?.regions ?? 0} regions in ${sum?.modules ?? 0} modules, refused ${refused}${
            sum?.answerWaitMs === undefined ? '' : `, ${sum.answerWaitMs.toFixed(0)} ms of waits`}`;
    };
    /** @param {any} one */
    const emitted = one=>describeEmitters(one.sum).map(line=>`    ${line}`);
    const { processes, earlier, sum } = accounts;
    return [`processors by process: ${processes.length + earlier}, in all ${
        counts(sum.instructions, sum)}`,
    ...processes.flatMap((/** @type {any} */ one)=>[`  ${one.image} (${one.id}) ${one.state}${
        one.code === undefined ? '' : ` with ${one.code}`}: ${
        one.why ?? counts(one.instructions, one.sum)}`,
    ...(one.executors ?? []).filter((/** @type {any} */ each)=>each.why)
        .map((/** @type {any} */ each)=>`    executor ${each.index}: ${each.why}`),
    ...emitted(one)]),
    ...earlier > 0 ? [`  and ${earlier} that ended before these, in the sum alone`] : []];
}

/**
 * The run's buffers of a megabyte or more by owner (`AppOptions.watchBuffers`):
 * a line of their sum, then one for each, the largest first. None where the
 * run did not list them.
 *
 * @param {any} buffers  `report().buffers`
 * @returns {string[]}
 */
export function describeBuffers(buffers){
    if (!buffers)
    {
        return [];
    }
    if (buffers.status !== 'ready')
    {
        return [`buffers: ${buffers.status} (${buffers.metrics?.reason ?? 'no reason given'})`];
    }
    const { listed, bytes, unnamedBytes, platform = [] } = buffers.metrics;
    // One line an owner and site, its buffers counted: a watch of small buffers lists
    // thousands, made by a few lines.
    /** @type {Map<string, { bytes: number, count: number, line: string }>} */
    const bySite = new Map();
    for (const one of listed)
    {
        const line = `${one.realm}  ${one.layer}: ${one.purpose}${one.kind ? ` [${one.kind}]` : ''}`
            + `${one.shared ? ' shared' : ''}${one.site ? `  at ${one.site}` : ''}`;
        const kept = bySite.get(line) ?? { bytes: 0, count: 0, line };
        kept.bytes += one.bytes;
        kept.count++;
        bySite.set(line, kept);
    }
    return [`buffers listed: ${listed.length}, ${mib(bytes)} MiB, unnamed ${mib(unnamedBytes)} MiB`,
        ...platform.map((/** @type {any} */ one)=>`  the platform made ${one.realm} ${one.made},`
            + ` ${mib(one.bytes)} MiB in all; the most not collected at once ${mib(one.peak)} MiB,`
            + ` now ${mib(one.held)} MiB`),
        ...[...bySite.values()].sort((a, b)=>b.bytes - a.bytes).slice(0, 60)
            .map(one=>`  ${mib(one.bytes).padStart(8)} MiB ${String(one.count).padStart(6)} x`
                + `  ${one.line}`)];
}

/**
 * Values asked on each measured side of a link. The total includes synchronous
 * calls. The promise subset alone measures the rate of promise creation.
 * @param {any} result
 */
export function describeLinks(result){
    const lines = [];
    /** @param {string} name @param {any} counts */
    const describe = (name, counts)=>{
        if (!counts || !Number.isFinite(counts.calls))
        {
            return;
        }
        const promises = counts.promiseCalls;
        const rate = result.presents > 0 && Number.isFinite(promises)
            ? (promises / result.presents).toFixed(2) : 'not measured';
        lines.push(`${name}: ${counts.calls} value calls, ${promises ?? 'not measured'} with`
            + ` promises, ${rate} per presented frame`);
    };
    for (const layer of result.layers ?? [])
    {
        if (layer.name === 'link' || layer.name === 'page-link')
        {
            describe(layer.name, layer.metrics);
        }
    }
    describe('graphics link', result.graphics?.linkToWorker);
    for (const one of result.executors?.remotes ?? [])
    {
        describe(`to executor ${one.index}`, one.said);
        if (one.spent?.waits)
        {
            describe(`from executor ${one.index}`, one.spent.waits);
        }
        else
        {
            lines.push(`from executor ${one.index}: ${one.answer ?? 'not measured'}`);
        }
    }
    return lines.length ? lines : ['link calls: not measured'];
}

/**
 * The frames whose entry disagrees with Cellar's account of them (`frames.audit`).
 * @param {{ checked: number, wrong: number, first: any[] }} audit
 */
export function describeFrameAudit(audit){
    const named = audit.first.map((/** @type {any} */ one)=>`frame 0x${one.frame.toString(16)}`
        + ` kind ${one.kind} bits 0x${one.bits.toString(16)} at ${one.place < 0 ? 'null'
            : `0x${(one.place >>> 0).toString(16)}`} page ${one.page} owned by ${one.owner}`);
    return `frame audit: ${audit.wrong} of ${audit.checked} entries disagree with their frame`
        + (named.length ? `: ${named.join('; ')}` : '');
}

/**
 * How a flat process stands to its one run: why its code left it and how its frames lay then,
 * and how they lie now. The waits are of the homes the run's cache had to be moved out of.
 * @param {{ runHomes: any, runLeft: any }} cork
 */
export function describeRun({ runHomes, runLeft }){
    const homes = (/** @type {any} */ at)=>`${at.strays} frames off homes of their own,`
        + ` ${at.kept} of them for what others have there${at.kept === 0 ? ''
            : ` in ${at.pieces} pieces: ${at.largest.map((/** @type {any} */ one)=>
                `${one.length} at 0x${(one.frame * 0x10000).toString(16)}`).join(', ')}`};`
        + ` ${at.wentHome}`
        + ` gone home before; homes waited for ${at.homeWaits} times,`
        + ` ${(at.homeWaitUs / 1000).toFixed(1)} ms in all,`
        + ` ${(at.homeWaitMostUs / 1000).toFixed(1)} at most`;
    return (runLeft ? `its run left after ${runLeft.after} instructions: ${runLeft.why}`
        + ` (then ${homes(runLeft)}); ` : 'its run kept; ') + `now ${homes(runHomes)}`;
}

/**
 * The run's cache's bodies on the homes of a program's frames (Cellar's `Keeper.onHomes`), the
 * largest first: where each lies as the program has it, how long, and what keeps it there.
 * @param {any} cache  `app.runCache()`
 */
export function describeOnHomes(cache){
    const bodies = cache?.onHomes;
    if (!Array.isArray(bodies))
    {
        return 'cache on the program\'s homes: not measured';
    }
    return `cache on the program's homes: ${bodies.length === 0 ? 'nothing'
        : bodies.map(({ name, at, length, by, readers })=>`${name} ${(length / 1024).toFixed(0)} KB`
            + ` at 0x${at.toString(16)} ${by}${by === 'read' ? ` by ${readers}` : ''}`)
            .join(', ')}`;
}

/**
 * The frames away from their homes now and who holds those (Cellar's `away`), the most first:
 * null for a process with no homes, undefined from a build that did not count. Those past the
 * last home have none to be away from, and are told apart.
 *
 * @param {any} layers  a run's layer diagnostics
 */
export function describeAway(layers){
    const metrics = (layers ?? []).find((/** @type {any} */ layer)=>layer.name === 'cpu')?.metrics;
    const away = metrics?.frames === null ? null : metrics?.frames?.away;
    if (!away)
    {
        return `homes: ${away === null ? 'the process has none' : 'not measured'}`;
    }
    const { frames, cache, taken, free, names } = away;
    const { '': unnamed = 0, ...named } = names;
    const held = Object.entries({ ...named, frames, cache, 'placed with no name': unnamed, taken })
        .filter(([, pages])=>pages > 0).sort(([, a], [, b])=>b - a);
    const all = held.reduce((sum, [, pages])=>sum + pages, free);
    const runs = metrics.cork?.frameRuns;
    const past = runs?.home === undefined ? 'those past the last home not measured'
        : `${Math.max(0, runs.mapped - runs.home - all)} past the last home`;
    return `homes: ${all} frames away`
        + (held.length ? `, theirs held by ${held.map(one=>one.join(' ')).join(', ')}` : '')
        + (free > 0 ? `; ${free} free` : '') + `; ${past}`;
}

/**
 * A run can cross kinds. Backing counts include pages since evicted.
 * @param {any} runs @param {any} [backing]
 */
export function describeFrames(runs, backing){
    const largest = runs.largest.map((/** @type {any} */ one)=>
        `${one.frames} at 0x${one.delta.toString(16)}`).join(', ');
    const kinds = runs.kinds ? Object.entries(runs.kinds)
        .map(([name, counts])=>`${name} ${counts.join('/')}`).join(', ') : 'not measured';
    const history = backing?.zeroFaults === undefined ? 'backing not measured'
        : `backed since open: map ${(backing.mapped - backing.zeroFaults) >>> 0},`
            + ` ZERO ${backing.zeroFaults}, fill ${backing.filled}, disk ${backing.pagesIn},`
            + ` lend ${backing.lent}; placement: alternate ${backing.alternatePages},`
            + ` single takes ${backing.fallbackPages}, spaces ${backing.pages.spaces};`
            // A frame's fault answered `real` found it closed, not backed, or brought back
            // by another thread first; one of these is behind an access violation.
            + ` faults: real ${backing.realFaults}, later ${backing.later}, brought back`
            + ` ${backing.pagesIn + backing.touched + backing.cancelled}, timed out`
            + ` ${backing.waitTimedOut}, failed ${backing.restoreFailed + backing.fillFailed};`
            // Put out and read back by one thread within a second: many, and the process has not
            // the pages its steps need beside the others.
            + ` straight back ${backing.cameStraightBack ?? 'not counted'},`
            + ` ${backing.cameBackMost ?? 'not counted'} in a second at the most`;
    const callers = backing?.callers
        ? Object.entries(/** @type {Record<string, number[]>} */ (backing.callers))
            .map(([name, counts])=>`${name} ${counts.join('/')}`).join(', ') || 'none'
        : 'not measured';
    const all = runs.mapped + runs.away;
    const homes = runs.home === undefined ? 'none has a home, code reads the frame table'
        : `at home ${all === 0 ? 'none' : `${(100 * runs.home / all).toFixed(1)} %`} of ${all}`;
    return `frames: ${homes}; ${runs.mapped} mapped (${runs.away} paged out) in`
        + ` ${runs.runs} runs of one delta,`
        + ` ${runs.deltas} distinct deltas; the largest ${largest || 'none'};`
        + ` frames/runs by kind: ${kinds}; ${history}; host map/unmap by caller: ${callers}`;
}

/** @param {string[]} argv */
export function parseWriteWatches(argv){
    const ranges = [];
    for (const [at, flag] of argv.entries())
    {
        if (flag !== '--watch-writes')
        {
            continue;
        }
        const text = argv[at + 1] ?? '';
        const [address, length] = text.split(':').map(Number);
        if (!/^(?:0x[\da-f]+|\d+):(?:0x[\da-f]+|\d+)$/i.test(text)
            || !Number.isSafeInteger(address) || !Number.isSafeInteger(length) || !length)
        {
            throw new Error('--watch-writes expects address:length, e.g. 0xc20f84:12');
        }
        ranges.push({ address, length });
    }
    return ranges;
}

/** @param {any} watch */
export function describeWriteWatch(watch){
    if (!watch?.ranges?.length)
    {
        return ['write watch: not measured'];
    }
    /** @param {number} address */
    const hex = address=>'0x' + address.toString(16);
    /** @param {number} count */
    const writes = count=>count + (count === 1 ? ' write' : ' writes');
    /** @param {any} r */
    const describe = r=>{
        const where = r.writer === 'host' ? r.path : `eip ${hex(r.eip)}`;
        const teb = r.thread === null ? 'unset' : hex(r.thread);
        const kind = r.partial ? 'partial store within' : 'store';
        return `  #${r.sequence} ${r.writer} ${where} executor ${r.executor} teb ${teb}`
            + ` ${kind} ${hex(r.address)}:${r.length} ${r.before ?? 'not measured'}`
            + ` -> ${r.after ?? 'not measured'}`;
    };
    const lines = [];
    for (const { address, length, count, first, last } of watch.ranges)
    {
        lines.push(`write watch ${hex(address)}:${length} - ${writes(count)}`);
        lines.push(...first.map(describe));
        const gap = count - first.length - last.length;
        if (gap > 0)
        {
            lines.push(`  ${writes(gap)} omitted`);
        }
        lines.push(...last.slice(Math.max(0, -gap)).map(describe));
    }
    return lines;
}

/** A timed-out page may only have answered the last frame request.
 * @param {string | undefined} live */
export function liveWriteWatch(live){
    let watch;
    try
    {
        watch = live && JSON.parse(live)?.cork?.writeWatch;
    }
    catch {
        return describeWriteWatch(undefined);
    }
    return describeWriteWatch(watch);
}

/**
 * What gives a run more room, where a loss or an error says that its disk is full
 * (`DISK_FULL`): what a program writes is held in the run's cache where no disk takes it, and
 * the cache lies in the machine's memory, itself in its RAM. Null for any other.
 *
 * @param {{ code?: string } | null | undefined} said
 * @param {{ memory: number, machine: number }} given  `--memory` and `--machine`, in MB; 0 where
 *     not given
 */
export function describeNoRoom(said, { memory, machine }){
    if (said?.code !== 'DISK_FULL')
    {
        return null;
    }
    // The run holds no more than the smaller of the two: more of the other changes nothing.
    const ram = memory || 1024;
    return `NO ROOM for what the program writes: give the run more with ${
        machine > 0 && machine < ram
            ? `--machine MB, all its processes and its cache together (now ${machine})`
            : `--memory MB, the RAM they all lie in (now ${ram})`}`;
}

/**
 * How much of the memory each process held it used in each time (`app.debug.memoryUse`), and where
 * the most of what it did not lies.
 *
 * @param {import('../../modules/core/src/process/memory-use.js').MemoryUse | null} use
 */
export function describeMemoryUse(use){
    if (use === null)
    {
        return 'memory used: not measured: no answer before the run ended';
    }
    const mb = (/** @type {number} */ bytes)=>Math.round(bytes / 2 ** 20);
    return [...use.spaces.map(one=>('why' in one
        ? `memory used, space ${one.space}: not measured: ${one.why}`
        : [`memory used, space ${one.space}, of ${mb(one.held)} MB held:`,
            ...one.uses.map(({ seconds, used, unused, out, pinned })=>`  in ${seconds} s ${
                mb(used)} MB used, ${mb(unused)} not, ${mb(out)} gone to the disk, ${
                mb(pinned)} held by the engine, whose use nothing shows`),
            `  not used lie, MB at: ${one.unusedAt.slice(0, 12).map(({ address, bytes })=>
                `${mb(bytes)} at ${address.toString(16)}`).join(', ')}`].join('\n'))),
    `memory used: of the cache (${mb(use.cache)} MB) and the run's places (${
        mb(use.placed)}) not measured: no table leads there`].join('\n');
}

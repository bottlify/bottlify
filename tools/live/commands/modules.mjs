/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The translated code of a game being played, for each executor of each process: how many wasm
 * modules it made, let go of and holds, half minute by half minute since it began; and over the
 * next N seconds the regions it was in most, the nanoseconds an instruction of each, and when its
 * module came. An engine whose room for machine code is full (JavaScriptCore) runs what came after
 * in its interpreter for good: a region several times slower than the rest, and no older.
 *
 *   node tools/live/live.mjs modules [seconds=10]
 *
 * The first look has the slices timed for a while, the second reads them; the program is not
 * stopped. In a browser this does not attach to (Safari), the page itself answers the same: twice,
 * some seconds apart, `await __bottlify__.app.debug.diagnosticsOf(id)`, and of its `cpu` metrics
 * `cork` and each of `executors` have `moduleFlow`, `codeRoom` and `regionPace`. The room is set by
 * the address: `&cork={"codeRoom":301989888}` in bytes of machine code, 1e15 for none.
 */

import { describeCodeRoom, describeModuleFlow, describeRegionPace, describeRounds,
    describeTinyFloats, describeX87 }
    from '../../lib/run-report.mjs';

/** Every process's executors as each answered last: `ageMs` ago, null for its own thread's. */
export const READ = `(async()=>{
    const app = window.__bottlify__.app;
    const listed = [...new Map(((await app.debug?.processes?.()) ?? [])
        .map(one=>[one.id, one])).values()];
    const out = [];
    for (const one of listed.length > 0 ? listed : [null])
    {
        const d = await (one ? app.debug.diagnosticsOf(one.id) : app.debug.tables());
        const cpu = (Array.isArray(d) ? d.find(x=>x.name === 'cpu') : d?.cpu)?.metrics;
        const of = cork=>(cork ? { moduleFlow: cork.moduleFlow, regionPace: cork.regionPace,
            codeRoom: cork.codeRoom, rounds: cork.rounds, moduleLives: cork.moduleLives,
            heldBytes: cork.heldBytes,
            regionsGone: cork.regionsGone } : null);
        out.push({ id: one?.id ?? 'run', image: one?.image ?? '', executors: [
            { index: 0, ageMs: null, cork: of(cpu?.cork) },
            ...(cpu?.executors ?? []).map(e=>({ index: e.index, ageMs: e.answeredMsAgo ?? null,
                cork: of(e.cork), answer: e.answer }))] });
    }
    return JSON.stringify(out);
})()`;

/** @param {any[]} processes  as `READ` answers @returns {string[]} */
export const linesOf = processes=>processes.flatMap(({ id, image, executors })=>[
    `process ${id} ${image}`.trimEnd(),
    ...executors.flatMap((/** @type {any} */ { index, ageMs, cork, answer })=>(cork === null
        ? [`  e${index}: not measured${answer ? `: ${answer}` : ''}`]
        : [`  e${index}${ageMs === null ? '' : `, as it was ${(ageMs / 1000).toFixed(1)} s ago`}:`,
            `    ${describeModuleFlow(cork)}`,
            `    ${describeCodeRoom(cork)}`, `    ${describeRounds(cork)}`,
            `    ${describeTinyFloats(cork)}`,
            `    ${describeX87(cork)}`,
            ...describeRegionPace(cork).map(line=>`    ${line}`)]))]);

/** @param {string[]} args */
export async function run([seconds = '10']){
    const { connect } = await import('../../lib/connect.mjs');
    const { evaluate } = await connect();
    const read = async()=>JSON.parse(await evaluate(READ));
    const wait = (/** @type {number} */ ms)=>new Promise(done=>setTimeout(done, ms));
    await read();
    await wait(Number(seconds) * 1000);
    // An executor answers between slices: the first of these asks, the second has the answer.
    await read();
    await wait(1000);
    console.log(linesOf(await read()).join('\n'));
}

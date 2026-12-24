/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How much of what one executor of a process translated another holds too, and what makes the
 * rest differ (`tools/lib/region-pairs.mjs`): the live regions of the process's first executor
 * against each other one's. Of a program run here on two executors, or of a report another run
 * left, made with cork's `regionRows`:
 *
 *     node tools/translator/two-writers.mjs PROGRAM.exe [ARGUMENT...] [--cork JSON] [--save FILE]
 *     node tools/translator/two-writers.mjs REPORT.json [--pair FIRST,LATER]
 *
 * A region's wasm is its share of its module's bytes, by its guest code: no size of a function's
 * own is kept. What is counted is what is live as the report is asked, a program's as it ends,
 * not all that was ever made. The threads must keep to an executor each
 * (`programs/two-threads.c` holds them there), or both run the same code by moving.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { KINDS, compareRows, cutsOf } from '../lib/region-pairs.mjs';
import { isMain } from '../lib/common.mjs';
import { describeHeldTwice } from '../lib/run-report.mjs';

/** @typedef {import('../lib/region-pairs.mjs').Row} Row */

/** The longest before a report its executors' rows may be from: a run asks near its end. */
const LONGEST_AGO_MS = 15_000;

/** What each kind is, for the reader. @type {Record<string, string>} */
const SAID = { shared: 'the same, one module', cut: 'the same, cut out of a module',
    twin: 'the same, made by each',
    entry: 'the same entry, written otherwise', inside: 'starts inside one of the first\'s',
    around: 'holds the start of one', meets: 'meets one in the middle',
    alone: 'code the first does not hold' };

/**
 * The rows of each executor in a report, by its index: a cpu layer's metrics, or whatever holds
 * them deeper (a game's report). One closed by then holds nothing: its last rows are left out.
 *
 * @param {any} report @returns {Map<number, Row[]>}
 */
export function rowsOf(report){
    /** @type {Map<number, Row[]>} */
    const found = new Map();
    /** @param {any} at */
    const look = at=>{
        if (at === null || typeof at !== 'object')
        {
            return;
        }
        if (at.cork?.regionRows && at.closed !== true)
        {
            found.set(at.index ?? 0, at.cork.regionRows);
        }
        Object.values(at).forEach(look);
    };
    look(report);
    return found;
}

/** The live executors' figures in a report. @param {any} report @returns {any[]} */
const corksOf = report=>(Array.isArray(report) ? report
    : [{ cork: report.cork }, ...report.executors ?? []])
    .filter((/** @type {any} */ one)=>one.cork && one.closed !== true).map(({ cork })=>cork);

/**
 * The executors whose rows are not of the report's own time, each with why: one that said how
 * long before it gave them, and one that did not say. The process's own answers as it is asked.
 *
 * @param {any} report @returns {string[]}
 */
export const outOfDate = report=>(Array.isArray(report) ? report : report.executors ?? [])
    .filter((/** @type {any} */ one)=>one.index !== 0 && one.closed !== true && one.cork?.regionRows
        && !(typeof one.answeredMsAgo === 'number' && one.answeredMsAgo <= LONGEST_AGO_MS))
    .map((/** @type {any} */ one)=>`${one.index} (${typeof one.answeredMsAgo === 'number'
        ? `${(one.answeredMsAgo / 1000).toFixed(0)} s` : 'no word of when'})`);

/** @param {number} first @param {number} later @param {Row[]} one @param {Row[]} other */
export function tell(first, later, one, other){
    const { total, kinds, why, copied } = compareRows(one, other);
    const kb = (/** @type {number} */ bytes)=>(bytes / 1024).toFixed(0).padStart(7);
    const share = (/** @type {number} */ part)=>
        `${(100 * part / Math.max(1, total.later.wasm)).toFixed(1).padStart(5)} %`;
    /** @param {string} name @param {import('../lib/region-pairs.mjs').Sum} sum */
    const line = (name, { regions, guest, wasm, common })=>
        `  ${name.padEnd(36)}${String(regions).padStart(7)}${kb(guest)}${kb(common)}${
            kb(wasm)}  ${share(wasm)}`;
    return [
        `executor ${first}: ${total.first.regions} regions,${kb(total.first.guest)} KB of guest`
            + ` code,${kb(total.first.wasm)} KB of wasm; executor ${later}, beside it:`,
        `  ${''.padEnd(36)}regions  guest  common   wasm KB, of its wasm`,
        ...KINDS.filter(kind=>kinds[kind].regions > 0).flatMap(kind=>[line(SAID[kind],
            kinds[kind]), ...kind !== 'entry' ? [] : Object.entries(why)
            .sort((a, b)=>b[1].wasm - a[1].wasm).map(([name, sum])=>line(`  ${name}`, sum))]),
        line('all', total.later),
        `  for guest code executor ${first} holds:${kb(copied)} KB, ${share(copied).trim()}`,
    ].join('\n');
}

/** What each executor holds cut out of stored modules. @param {Map<number, Row[]>} rows */
export function tellCuts(rows){
    const kb = (/** @type {number} */ bytes)=>`${(bytes / 1024).toFixed(0)} KB`;
    return ['cut out of stored modules into modules of their own:', ...cutsOf(rows).flatMap(
        ({ index, own, all, live, twice, modules, whole })=>[
            `  executor ${index}: ${kb(all.wasm)} of its ${kb(own.wasm)}, ${all.regions} regions`,
            ...all.regions === 0 ? [] : [
                `    of modules another executor runs whole: ${kb(live.wasm)}, ${
                    live.regions} regions; the modules: ${modules}, ${kb(whole)} there`,
                `    of modules it runs whole itself: ${kb(twice.wasm)}, ${
                    twice.regions} regions`]])]
        .join('\n');
}

/**
 * The cpu layer's metrics of a program run to its end on two executors.
 *
 * @param {string} program @param {string[]} words @param {Record<string, unknown>} cork
 */
async function run(program, words, cork){
    const { createApp } = await import('../../modules/core/src/app.js');
    const app = await createApp({ memorySize: 2 ** 30, executable: readFileSync(program),
        commandLine: [basename(program), ...words].join(' '), exitNotice: false,
        cpu: { cores: 2 }, cork: { config: { regionRows: true, ...cork } } });
    const metrics = ()=>/** @type {any} */ (app.debug.tables().find((/** @type {any} */ layer)=>
        layer.name === 'cpu'))?.metrics;
    /** The last look at which every executor had answered. @type {any} */
    let seen = null;
    // An executor answers a report between its slices, so it is asked while the program runs:
    // one whose thread is over is closed, its last answer kept.
    const looks = setInterval(()=>{
        const now = metrics();
        seen = rowsOf(now).size > 1 ? now : seen;
    }, 250);
    const code = await app.run({ timeoutMs: 3.6e6, maxTurns: Number.MAX_SAFE_INTEGER });
    clearInterval(looks);
    if (code !== 0)
    {
        throw new Error(`${program} ended with ${code}`);
    }
    if (seen === null)
    {
        throw new Error('not measured: the second executor answered no report');
    }
    return seen;
}

if (isMain(import.meta.url))
{
    const { values, positionals: [file, ...words] } = parseArgs({ allowPositionals: true,
        options: { cork: { type: 'string', default: '{}' }, pair: { type: 'string' },
            save: { type: 'string' } } });
    if (file === undefined)
    {
        console.error('usage: node tools/translator/two-writers.mjs PROGRAM.exe [ARGUMENT...]'
            + ' [--cork JSON] [--save FILE] | REPORT.json [--pair FIRST,LATER]');
        process.exit(2);
    }
    const report = file.endsWith('.json') ? JSON.parse(readFileSync(file, 'utf8'))
        : await run(file, words, JSON.parse(values.cork));
    if (values.save !== undefined)
    {
        writeFileSync(values.save, JSON.stringify(report));
    }
    const rows = rowsOf(report);
    const all = [...rows.keys()].sort((a, b)=>a - b);
    // Of a report that kept an old answer the later's code would look like the first's alone.
    const old = outOfDate(report);
    if (old.length > 0)
    {
        throw new Error('not measured: rows from long before the report, of executors '
            + old.join(', '));
    }
    const pairs = values.pair ? [values.pair.split(',').map(Number)]
        : all.slice(1).map(later=>[all[0], later]);
    if (pairs.length === 0 || pairs.some(pair=>!pair.every(index=>rows.has(index))))
    {
        throw new Error(`not measured: rows of executors ${all.join(', ') || 'none'}; made with`
            + ' cork\'s regionRows?');
    }
    pairs.forEach(([first, later])=>console.log(tell(first, later,
        /** @type {Row[]} */ (rows.get(first)), /** @type {Row[]} */ (rows.get(later)))));
    console.log(tellCuts(rows));
    console.log(describeHeldTwice(corksOf(report)));
    process.exit(0);
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the live wasm of a run is made of, by the bytes of each function of its modules: of a
 * program run here, or of a game's report and the translations it left
 * (`game.mjs --cork-config '{"regionRows":true}' --export-translations SEED`):
 *
 *     node tools/translator/live-wasm.mjs PROGRAM.exe [ARGUMENT...] [--cork JSON] [--cores N]
 *     node tools/translator/live-wasm.mjs REPORT.json SEED
 *
 * The first lines are the process's modules, each once, by what still runs. The next part what
 * the executors hold, a module they share at each of them; those after it each look at the live
 * regions' functions another way, and overlap. A module not among the translations is said, and
 * in no line.
 */

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { fileNameOf, unpackSeed } from '../../modules/core/src/layers/cpu/internal/translation-store.js';
import { unpackRegion } from '../../modules/cork/src/runtime/cache.js';
import { unframe } from '../../modules/cork/src/runtime/record-frame.js';
import { Bytes, CODE, EXPORTS, FUNCTION, IMPORTS, exportsAt, importedAt, isRegion, sectionsOf }
    from '../../modules/cork/src/runtime/module-bytes.js';
import { isMain } from '../lib/common.mjs';
import { KINDS, bytesByKind, runsOf } from '../lib/wasm-code.mjs';
import { rowsOf } from './two-writers.mjs';

/** @typedef {import('../lib/region-pairs.mjs').Row} Row */
/** @typedef {{ code: number, regions: Map<string, { own: Uint8Array, copies: Uint8Array[] }>,
 *     shared: Uint8Array[] }} Parts  `code`: all bodies; `regions`: each region's function and what
 *     it alone calls, by export */

/** How many instructions a sequence is looked for by, and the most wasm looked through. */
const LENGTHS = [12, 24, 48], LOOKED = 6 << 20;
/** The bytes that stand for a sequence taken out: a call, and three operands for it. */
const CALL = 9;

/** A module's functions, told apart as a batch is written (`cut-module.js`).
 * @param {Uint8Array} wasm @returns {Parts} */
export function partsOf(wasm){
    const sections = sectionsOf(wasm);
    const at = (/** @type {number} */ id)=>sections.find(one=>one.id === id);
    const imports = at(IMPORTS);
    const imported = imports === undefined ? 0 : importedAt(wasm, imports.from);
    const bytes = new Bytes(wasm, /** @type {{ from: number }} */ (at(CODE)).from);
    const bodies = Array.from({ length: bytes.number() }, ()=>{
        const length = bytes.number();
        bytes.at += length;
        return wasm.subarray(bytes.at - length, bytes.at);
    });
    const named = exportsAt(wasm, /** @type {{ from: number }} */ (at(EXPORTS)).from)
        .filter(one=>one.kind === FUNCTION && isRegion(one.name))
        .sort((a, b)=>a.index - b.index);
    return { code: bodies.reduce((sum, body)=>sum + body.length, 0),
        shared: bodies.slice(0, (named[0]?.index ?? imported + bodies.length) - imported),
        regions: new Map(named.map(({ name, index }, i)=>[name, { own: bodies[index - imported],
            copies: bodies.slice(index - imported + 1,
                (named[i + 1]?.index ?? imported + bodies.length) - imported) }])) };
}

/** @param {{ own: Uint8Array, copies: Uint8Array[] }} region */
const sizeOf = ({ own, copies })=>copies.reduce((sum, body)=>sum + body.length, own.length);

/**
 * @param {Map<number, Row[]>} rows  each executor's
 * @param {Map<number, number>} held  the wasm each holds, its modules whole
 * @param {(key: string) => Uint8Array | null} moduleOf
 */
export function account(rows, held, moduleOf){
    /** @type {Map<string, Parts | null>} */
    const parts = new Map();
    /** @type {Map<string, number>} */
    const sizes = new Map();
    /** @param {string} key */
    const partsBy = key=>{
        if (!parts.has(key))
        {
            const wasm = moduleOf(key);
            parts.set(key, wasm === null ? null : partsOf(wasm));
            sizes.set(key, wasm?.length ?? 0);
        }
        return parts.get(key) ?? null;
    };
    const sum = { all: 0, own: 0, copies: 0, dead: 0, shared: 0, frame: 0, cutFrame: 0, missing: 0,
        guest: 0, regions: 0 };
    const again = { module: 0, region: 0, inside: 0, entry: 0 };
    /** @type {Record<string, number>} */
    const ages = {};
    /** @type {Record<string, number>} */
    const kinds = Object.fromEntries(KINDS.map(kind=>[kind, 0]));
    /** @type {{ own: Uint8Array, copies: Uint8Array[] }[]} */
    const functions = [];
    /** By module and by region, whether an executor before this one has it. */
    const modulesSeen = new Set(), regionsSeen = new Set();
    for (const [index, own] of rows)
    {
        sum.all += held.get(index) ?? 0;
        /** @type {Map<string, Set<string>>} */
        const live = new Map();
        /** @type {{ row: Row, bytes: number, guest: number }[]} */
        const sized = [];
        let counted = 0;
        for (const row of own)
        {
            const key = row.module ?? row.cutFrom;
            const region = key === null || row.name === null ? undefined
                : partsBy(key)?.regions.get(row.name);
            if (region === undefined)
            {
                continue;
            }
            const bytes = sizeOf(region);
            const guest = row.spans.reduce((all, at, i)=>all + (i % 2 === 0 ? -at : at), 0);
            sized.push({ row, bytes, guest });
            functions.push(region);
            sum.own += region.own.length;
            sum.copies += bytes - region.own.length;
            sum.guest += guest;
            sum.regions++;
            ages[row.age ?? 'not told'] = (ages[row.age ?? 'not told'] ?? 0) + bytes;
            for (const body of [region.own, ...region.copies])
            {
                Object.entries(bytesByKind(body)).forEach(([kind, size])=>{
                    kinds[kind] += size;
                });
            }
            if (row.module !== null)
            {
                live.set(row.module, (live.get(row.module) ?? new Set()).add(row.name ?? ''));
            }
            else
            {
                counted += bytes;
                sum.cutFrame -= bytes;
            }
        }
        // Whole modules: what no live region of this executor is, and what is no function.
        let whole = 0;
        for (const [key, names] of live)
        {
            const module = /** @type {Parts} */ (partsBy(key));
            const size = sizes.get(key) ?? 0;
            whole += size;
            sum.frame += size - module.code;
            sum.shared += module.shared.reduce((all, body)=>all + body.length, 0);
            module.regions.forEach((region, name)=>{
                sum.dead += names.has(name) ? 0 : sizeOf(region);
            });
            again.module += modulesSeen.has(key) ? size : 0;
        }
        // Every byte of a module cut out for some regions that is not theirs.
        const rest = (held.get(index) ?? 0) - whole;
        sum.cutFrame += counted > 0 ? rest : 0;
        sum.missing += counted > 0 ? 0 : rest;
        // Largest first, so what a small region holds again is told of the small one.
        sized.sort((a, b)=>b.bytes - a.bytes);
        /** @type {Set<number>} */
        const blocks = new Set();
        const entries = new Set();
        for (const { row, bytes, guest } of sized)
        {
            const form = `${row.hash}/${row.top}/${row.form}/${JSON.stringify([row.targets,
                row.stops])}`;
            again.region += regionsSeen.has(form) && !modulesSeen.has(row.module) ? bytes : 0;
            let common = 0;
            for (let i = 0; i < row.spans.length; i += 2)
            {
                common += blocks.has(row.spans[i]) ? row.spans[i + 1] - row.spans[i] : 0;
                blocks.add(row.spans[i]);
            }
            const twice = bytes * common / Math.max(1, guest);
            again.inside += twice;
            again.entry += entries.has(row.entry) ? twice : 0;
            entries.add(row.entry);
        }
        live.forEach((_, key)=>modulesSeen.add(key));
        own.forEach(row=>regionsSeen.add(`${row.hash}/${row.top}/${row.form}/${JSON.stringify(
            [row.targets, row.stops])}`));
    }
    return { sum, again, ages, kinds, sequences: sequencesOf(functions) };
}

/** The shares of a module's code gone or cold from which it would be gathered anew. */
const GATHERED = [0.25, 0.5, 0.75, 0.9];
/** A window's age from which a region is cold: a minute, at `enteredMs`'s 20 s. */
const COLD = 3;

/**
 * The modules of a process, each once whichever executors run it: a function is live, or hot,
 * where it is on any of them. A module goes whole, so what is cold beside something hot stays.
 * @param {Map<number, Row[]>} rows @param {(key: string) => Uint8Array | null} moduleOf
 */
export function ofProcess(rows, moduleOf){
    /** @type {Map<string, Map<string, boolean>>} */
    const live = new Map();
    for (const { module, cutFrom, name, age } of [...rows.values()].flat())
    {
        const key = module ?? cutFrom;
        if (key !== null && name !== null)
        {
            const regions = live.get(key) ?? new Map();
            live.set(key, regions.set(name, regions.get(name) === true || Number(age) < COLD));
        }
    }
    const sum = { all: 0, hot: 0, beside: 0, cold: 0, dead: 0, rest: 0, modules: 0 };
    /** By `GATHERED`: the modules, the bytes that would go and those made again. */
    const gathered = GATHERED.map(share=>({ share, modules: 0, freed: 0, made: 0 }));
    for (const [key, regions] of live)
    {
        const wasm = moduleOf(key);
        if (wasm === null)
        {
            continue;
        }
        let hot = 0, cold = 0, dead = 0;
        for (const [name, region] of partsOf(wasm).regions)
        {
            const bytes = sizeOf(region);
            hot += regions.get(name) === true ? bytes : 0;
            cold += regions.get(name) === false ? bytes : 0;
            dead += regions.has(name) ? 0 : bytes;
        }
        sum.modules++;
        sum.all += wasm.length;
        sum.hot += hot;
        sum[hot > 0 ? 'beside' : 'cold'] += cold;
        sum.dead += dead;
        sum.rest += wasm.length - hot - cold - dead;
        for (const one of gathered)
        {
            if (hot > 0 && cold + dead >= one.share * (hot + cold + dead))
            {
                one.modules++;
                one.freed += cold + dead;
                one.made += hot;
            }
        }
    }
    return { sum, gathered };
}

/** @param {ReturnType<typeof ofProcess>} found */
export function tellProcess({ sum, gathered }){
    const mib = (/** @type {number} */ bytes)=>(bytes / 2 ** 20).toFixed(2);
    const line = (/** @type {string} */ name, /** @type {number} */ bytes)=>`  ${name.padEnd(58)}${
        mib(bytes).padStart(8)}${(100 * bytes / Math.max(1, sum.all)).toFixed(1).padStart(7)} %`;
    return [`the process's modules, each once: ${sum.modules}, ${mib(sum.all)} MiB`,
        line('regions entered in the last three windows', sum.hot),
        line('regions not entered in them, in a module with one that was', sum.beside),
        line('regions not entered in them, in a module with none', sum.cold),
        line('functions no executor has a region of any more', sum.dead),
        line('functions regions share, names, types, imports', sum.rest),
        'modules gathered anew of their entered regions alone, by the share of the rest:',
        ...gathered.map(({ share, modules, freed, made })=>`  from ${100 * share} %: ${
            modules} modules, ${mib(freed)} MiB gone, ${mib(made)} made`)].join('\n');
}

/**
 * What taking repeated runs of instructions out into functions could save at the most: a run
 * counts where the same instructions, their locals and constants apart, stand elsewhere too.
 * @param {{ own: Uint8Array, copies: Uint8Array[] }[]} functions
 */
function sequencesOf(functions){
    /** Every so many of them, so the looked through are of all the run. */
    const all = functions.reduce((sum, one)=>sum + sizeOf(one), 0);
    const step = Math.max(1, Math.ceil(all / LOOKED));
    const bodies = [...new Set(functions.filter((_, i)=>i % step === 0)
        .flatMap(({ own, copies })=>[own, ...copies]))];
    const looked = bodies.reduce((sum, body)=>sum + body.length, 0);
    return { looked, saved: LENGTHS.map(length=>{
        /** @type {Map<number, number>} */
        const met = new Map();
        const found = bodies.map(body=>runsOf(body, length).runs);
        found.forEach(runs=>runs.forEach(({ key })=>met.set(key, (met.get(key) ?? 0) + 1)));
        const taken = new Set();
        let saved = 0;
        for (const runs of found)
        {
            let next = 0;
            for (const { key, first, bytes } of runs)
            {
                if (first < next || /** @type {number} */ (met.get(key)) < 4 || bytes <= CALL)
                {
                    continue;
                }
                // The one that stays is the function's body.
                saved += taken.has(key) ? bytes - CALL : -CALL;
                taken.add(key);
                next = first + length;
            }
        }
        return { length, saved, functions: taken.size };
    }) };
}

/** @param {ReturnType<typeof account>} found */
export function tell({ sum, again, ages, kinds, sequences }){
    const { all } = sum;
    const live = sum.own + sum.copies;
    /** @param {string} name @param {number} bytes @param {number} [of] */
    const line = (name, bytes, of = all)=>`  ${name.padEnd(58)}${(bytes / 2 ** 20).toFixed(2)
        .padStart(8)}${(100 * bytes / Math.max(1, of)).toFixed(1).padStart(7)} %`;
    const old = ['3', '4', '5', '6', 'older', 'never'].reduce((bytes, age)=>
        bytes + (ages[age] ?? 0), 0);
    return [`live wasm: ${(all / 2 ** 20).toFixed(2)} MiB, ${sum.regions} regions of ${
        (sum.guest / 1024).toFixed(0)} KB of guest code, ${(live / Math.max(1, sum.guest))
        .toFixed(1)} wasm bytes a guest byte`,
    'the whole, parted:',
    line('the live regions\' functions', sum.own),
    line('their functions of copies', sum.copies),
    line('functions no live region of the executor has any more', sum.dead),
    line('functions a module\'s regions share', sum.shared),
    line('modules but their functions: names, types, imports', sum.frame),
    line('the same of modules cut out for a few regions', sum.cutFrame),
    line('not measured: modules not among the translations', sum.missing),
    'the same bytes seen otherwise, each line by itself:',
    line('modules an executor before holds too', again.module),
    line('regions it holds too, in another module', again.region),
    line('guest code another region of the executor holds, its share', again.inside),
    line('  of it, regions of one entry', again.entry),
    line('regions not entered in the last three windows', old),
    ...Object.entries(ages).sort(([a], [b])=>a.localeCompare(b)).map(([age, bytes])=>
        line(`  last entered ${/^\d$/.test(age) ? `${age} windows ago` : age}`, bytes)),
    'the functions by kind of instruction, of their own bytes:',
    ...Object.entries(kinds).sort((a, b)=>b[1] - a[1]).map(([kind, bytes])=>
        line(kind, bytes, live)),
    `sequences met four times and more, taken out into functions, at the most (of ${
        (sequences.looked / 2 ** 20).toFixed(2)} MiB looked through):`,
    ...sequences.saved.map(({ length, saved, functions })=>line(`of ${length} instructions, ${
        functions} functions`, saved, sequences.looked))].join('\n');
}

/** The wasm each executor of a report holds, by its index (cork's `heldDigests`).
 * @param {any} report @returns {Map<number, number>} */
export function heldOf(report){
    const found = new Map();
    /** @param {any} at */
    const look = at=>{
        if (at === null || typeof at !== 'object')
        {
            return;
        }
        if (at.cork?.heldDigests && at.closed !== true)
        {
            found.set(at.index ?? 0, at.cork.heldDigests.modules.reduce(
                (/** @type {number} */ sum, /** @type {[string, number]} */ [, bytes])=>
                    sum + bytes, 0));
        }
        Object.values(at).forEach(look);
    };
    look(report);
    return found;
}

/** @param {Uint8Array} seed @returns {(key: string) => Uint8Array | null} */
export function modulesIn(seed){
    const records = unpackSeed(seed);
    if (records === null)
    {
        throw new Error('not measured: the translations are of another version of the store');
    }
    const byName = new Map(records);
    return key=>{
        const framed = byName.get(fileNameOf(key));
        const record = framed === undefined ? null : unframe(framed);
        const { module } = (record && unpackRegion(record)) ?? {};
        return module === undefined || module.length === 0 ? null : module.slice();
    };
}

/**
 * A program run to its end, looked at as it runs.
 * @param {string} program @param {string[]} words @param {Record<string, unknown>} cork
 * @param {number} cores
 */
export async function run(program, words, cork, cores){
    const { createApp } = await import('../../modules/core/src/app.js');
    const { memoryTranslationStore } = await import('../../modules/cork/src/runtime/cache.js');
    const store = memoryTranslationStore();
    const app = await createApp({ memorySize: 2 ** 30, executable: readFileSync(program),
        commandLine: [basename(program), ...words].join(' '), exitNotice: false,
        cpu: { cores }, cork: { config: { store, regionRows: true, ...cork } } });
    /** @type {any} */
    let seen = null;
    const looks = setInterval(()=>{
        const now = app.debug.tables().find((/** @type {any} */ layer)=>layer.name === 'cpu')?.metrics;
        seen = rowsOf(now).size >= cores ? now : seen;
    }, 250);
    const code = await app.run({ timeoutMs: 3.6e6, maxTurns: Number.MAX_SAFE_INTEGER });
    clearInterval(looks);
    if (code !== 0 || seen === null)
    {
        throw new Error(`not measured: ${program} ended with ${code}, ${
            seen === null ? 'no report of every executor' : 'looked at'}`);
    }
    /** @type {Map<string, Uint8Array | null>} */
    const modules = new Map();
    for (const { module, cutFrom } of [...rowsOf(seen).values()].flat())
    {
        const key = module ?? cutFrom;
        if (key !== null && !modules.has(key))
        {
            const record = await store.get(key);
            modules.set(key, record ? unpackRegion(record)?.module ?? null : null);
        }
    }
    return { report: seen, modules, moduleOf: (/** @type {string} */ key)=>modules.get(key) ?? null };
}

if (isMain(import.meta.url))
{
    const { values, positionals: [file, ...words] } = parseArgs({ allowPositionals: true,
        options: { cork: { type: 'string', default: '{}' },
            cores: { type: 'string', default: '1' } } });
    if (file === undefined || file.endsWith('.json') && words.length !== 1)
    {
        console.error('usage: node tools/translator/live-wasm.mjs PROGRAM.exe [ARGUMENT...]'
            + ' [--cork JSON] [--cores N] | REPORT.json SEED');
        process.exit(2);
    }
    const { report, moduleOf } = file.endsWith('.json')
        ? { report: JSON.parse(readFileSync(file, 'utf8')),
            moduleOf: modulesIn(new Uint8Array(readFileSync(words[0]))) }
        : await run(file, words, JSON.parse(values.cork), Number(values.cores));
    const rows = rowsOf(report);
    if (rows.size === 0)
    {
        throw new Error('not measured: no executor\'s rows; made with cork\'s regionRows?');
    }
    console.log(tellProcess(ofProcess(rows, moduleOf)));
    console.log(tell(account(rows, heldOf(report), moduleOf)));
    process.exit(0);
}

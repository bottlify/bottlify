/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The figures of a running engine by name (`app.debug.figures`): any part of the layers'
 * diagnostics of every process standing, and what the run keeps, as plain JSON.
 */

import { NOT_MEASURED } from '../memory-zones.js';
import { journalPlaces } from '../host/journal-places.js';

/** What the run keeps rather than a process, by the name the app has it under. */
const RUN_FIGURES = ['runCache', 'storeModules', 'translationPool'];
/** Those that read every body or every byte the run holds: made only where asked by name. */
const LONG_LOOKS = ['runCacheHeldFor', 'runPlaces'];

/** A list longer than this is a table or a log: a name is not looked for inside it. */
const LONGEST_LIST = 64;

/** Between two looks at a process, and how many there are at most for its tables to come. */
const LOOK_MS = 100;
const LOOKS = 10;
/** The part of a process's time to answer its executors have: past it their figures are old. */
const EXECUTORS_SHARE = 0.8;
/** What a process has to answer: one that never comes to its link holds nobody else's answer. */
const ANSWER_MS = 5000;

/** Whether names may be looked for in a value. @param {any} value */
const holdsNames = value=>value !== null && typeof value === 'object' && !ArrayBuffer.isView(value)
    && !(Array.isArray(value) && value.length > LONGEST_LIST);

/** A value as JSON holds it; some layers hand a table as its JSON text. @param {any} value */
function plain(value){
    if (typeof value === 'string' && /^[[{]/.test(value))
    {
        try
        {
            return JSON.parse(value);
        }
        catch {
            return value;
        }
    }
    const text = JSON.stringify(value, (_key, held)=>{
        if (typeof held === 'bigint' || (typeof held === 'number' && !Number.isFinite(held)))
        {
            return String(held);
        }
        return ArrayBuffer.isView(held) ? Array.from(/** @type {any} */ (held))
            : held instanceof Map ? Object.fromEntries(held)
                : held instanceof Set ? [...held] : held;
    });
    return text === undefined ? NOT_MEASURED : JSON.parse(text);
}

/**
 * Every place of `tree` a name is found at, by its whole path: `spent.traps` is found at
 * `cpu.executors.0.spent.traps`. Nothing is looked for inside a place found.
 *
 * @param {Record<string, any>} tree @param {string} name
 * @returns {Record<string, any>}
 */
export function placesOf(tree, name){
    /** @type {Record<string, any>} */
    const found = {};
    /** @type {Set<object>} the objects around the one looked in */
    const around = new Set();
    /** @param {any} value @param {string} path */
    const look = (value, path)=>{
        if (around.has(value))
        {
            return;
        }
        around.add(value);
        for (const [key, held] of Object.entries(value))
        {
            const at = path ? `${path}.${key}` : key;
            if (at === name || at.endsWith(`.${name}`))
            {
                found[at] = plain(held);
            }
            else if (holdsNames(held))
            {
                look(held, at);
            }
        }
        around.delete(value);
    };
    look(tree, '');
    return found;
}

/**
 * How many executors in a process's tables have not answered within the last `ms`, the time
 * waited for them. Not those a report is out from: each look asks the ones that answered again,
 * and with several of them one is always out. A report refused is an answer.
 *
 * @param {any[] | null} tables @param {number} ms
 */
export function executorsOut(tables, ms){
    const rows = tables?.find(table=>table.name === 'cpu')?.metrics?.executors ?? [];
    return rows.filter((/** @type {any} */ row)=>(row.answeredMsAgo === undefined
        || (row.unanswered && !row.waiting) ? row.waiting === true
        : row.answeredMsAgo > ms)).length;
}

/**
 * A process's tables as they are now. A look answers with what a worker or an executor said to
 * the look before, and asks them again: so there are two at least, and more until all answered.
 * An executor answers as its slice ends, on a busy machine after seconds: it is waited for by
 * time, and one that did not answer in it is told of, its figures being from before.
 *
 * @param {() => any} look @param {number} answerMs
 * @returns {Promise<{ tables: any[], old: number }>} and how many executors' figures are old
 */
async function tablesNow(look, answerMs){
    const began = performance.now();
    let tables = await look();
    for (let at = 1; ; at++)
    {
        const waited = performance.now() - began;
        const old = executorsOut(tables, waited);
        const come = tables?.some((/** @type {any} */ table)=>table.name === 'cpu');
        if (at > 1 && (come ? old === 0 || waited > answerMs * EXECUTORS_SHARE : at >= LOOKS))
        {
            return { tables: tables ?? [], old };
        }
        await new Promise(done=>setTimeout(done, LOOK_MS));
        tables = await look();
    }
}

/**
 * Each layer's counters as they lie in the run's memory, read without asking the process.
 *
 * @param {unknown} places  what the process published (`journalPlaces`)
 * @param {WebAssembly.Memory | SharedArrayBuffer} memory  the run's
 * @returns {Promise<Record<string, any>>}
 */
export async function countersAt(places, memory){
    // Loaded for a process that does not answer, never at a start.
    const { createLogReader } = await import('../layers/log/internal/reader.js');
    const at = /** @type {import('../layers/log/internal/reader.js').LogMemory} */ (
        journalPlaces(places, memory));
    const reader = createLogReader({ memory: at });
    return Object.fromEntries(Object.keys(at.tables ?? {})
        .map(layer=>[layer, reader.counters(layer)]));
}

/** @template T @param {Promise<T>} work @param {number} ms @returns {Promise<T>} */
async function within(work, ms){
    /** @type {any} */
    let timer;
    try
    {
        return await Promise.race([work, new Promise((_, reject)=>{
            timer = setTimeout(()=>reject(new Error(`no answer in ${ms / 1000} s`)), ms);
        })]);
    }
    finally
    {
        clearTimeout(timer);
    }
}

/**
 * The figures asked for; with no name, the names there are, each layer's own. A name found nowhere
 * is in `missing`; `oldExecutors` counts those whose figures are from before the question; a
 * process that did not answer says why, its counters read where they lie (`from`).
 *
 * @param {string | string[]} names  one, several, or several in one text with commas
 * @param {any} app  what has `debug.processes`, `debug.diagnosticsOf`, `debug.countersOf` and
 *     the run's figures
 * @param {number} [answerMs]
 */
export async function figuresOf(names, app, answerMs = ANSWER_MS){
    const asked = (Array.isArray(names) ? names : String(names ?? '').split(','))
        .map(name=>name.trim()).filter(Boolean);
    /** @param {Record<string, any>} tree */
    const read = tree=>(asked.length > 0
        ? Object.assign({}, ...asked.map(name=>placesOf(tree, name)))
        : Object.fromEntries(Object.entries(tree).map(([name, held])=>
            [name, holdsNames(held) ? Object.keys(held) : typeof held])));
    const looked = [...RUN_FIGURES, ...LONG_LOOKS.filter(name=>
        asked.some(one=>one.split('.')[0] === name))];
    const run = read(Object.fromEntries(looked.map(name=>
        [name, app[name]?.() ?? NOT_MEASURED])));
    if (asked.length === 0)
    {
        LONG_LOOKS.forEach(name=>{
            run[name] = 'asked by name alone';
        });
    }
    const listed = new Map(app.debug.processes().map((/** @type {any} */ one)=>[one.id, one]));
    const processes = await Promise.all([...listed.values()].map(async({ id, image })=>{
        try
        {
            const { tables, old } = await within(
                tablesNow(()=>app.debug.diagnosticsOf(id), answerMs), answerMs);
            return { id, image, from: 'process', ...old > 0 ? { oldExecutors: old } : {},
                figures: read(Object.fromEntries(tables.map(
                    (/** @type {any} */ table)=>[table.name, table.metrics ?? {}]))) };
        }
        catch (e){
            const failed = String(e instanceof Error ? e.message : e);
            // It can go as they are read, its memory another's then.
            const counters = await Promise.resolve(app.debug.countersOf?.(id)).catch(()=>null);
            return counters ? { id, image, from: 'counters', figures: read(counters), failed }
                : { id, image, figures: {}, failed };
        }
    }));
    const places = [run, ...processes.map(one=>one.figures)].flatMap(Object.keys);
    return { run, processes, missing: asked.filter(name=>
        !places.some(at=>at === name || at.endsWith(`.${name}`))) };
}

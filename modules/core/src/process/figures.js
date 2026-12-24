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

/** What the run keeps rather than a process, by the name the app has it under. */
const RUN_FIGURES = ['runCache', 'storeModules', 'translationPool'];

/** A list longer than this is a table or a log: a name is not looked for inside it. */
const LONGEST_LIST = 64;

/** Between two looks at a process, and how many there are at most. */
const LOOK_MS = 100;
const LOOKS = 10;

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
 *
 * @param {() => any} look
 * @returns {Promise<any[]>}
 */
async function tablesNow(look){
    const began = performance.now();
    let tables = await look();
    for (let at = 1; at < LOOKS && (at === 1 || !tables?.some((/** @type {any} */ table)=>
        table.name === 'cpu')
        || executorsOut(tables, performance.now() - began) > 0); at++)
    {
        await new Promise(done=>setTimeout(done, LOOK_MS));
        tables = await look();
    }
    return tables ?? [];
}

/**
 * The figures asked for. With no name, the names there are: each layer's own. A name found
 * nowhere is in `missing`, never left out in silence; a process that did not answer says why.
 *
 * @param {string | string[]} names  one, several, or several in one text with commas
 * @param {any} app  what has `debug.processes`, `debug.diagnosticsOf` and the run's figures
 */
export async function figuresOf(names, app){
    const asked = (Array.isArray(names) ? names : String(names ?? '').split(','))
        .map(name=>name.trim()).filter(Boolean);
    /** @param {Record<string, any>} tree */
    const read = tree=>(asked.length > 0
        ? Object.assign({}, ...asked.map(name=>placesOf(tree, name)))
        : Object.fromEntries(Object.entries(tree).map(([name, held])=>
            [name, holdsNames(held) ? Object.keys(held) : typeof held])));
    const run = read(Object.fromEntries(RUN_FIGURES.map(name=>
        [name, app[name]?.() ?? NOT_MEASURED])));
    const listed = new Map(app.debug.processes().map((/** @type {any} */ one)=>[one.id, one]));
    const processes = await Promise.all([...listed.values()].map(async({ id, image })=>{
        try
        {
            const tables = await tablesNow(()=>app.debug.diagnosticsOf(id));
            return { id, image, figures: read(Object.fromEntries(tables.map(
                (/** @type {any} */ table)=>[table.name, table.metrics ?? {}]))) };
        }
        catch (e){
            return { id, image, figures: {},
                failed: String(e instanceof Error ? e.message : e) };
        }
    }));
    const places = [run, ...processes.map(one=>one.figures)].flatMap(Object.keys);
    return { run, processes, missing: asked.filter(name=>
        !places.some(at=>at === name || at.endsWith(`.${name}`))) };
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { NoRoom, createTableMemory, openTable, tableBytes } from '@bottlify/cellar';

/** What a figure says when nothing measured it: never a zero. */
export const NOT_MEASURED = 'not measured';

/**
 * The registry of what the layers publish as numbers.
 *
 * A layer asks for its tables once, when it is created, and from then on
 * writes into them where the figure changes; nothing is asked of the engine
 * thread to read them. What a reader needs to find its way around -- which
 * buffer holds which table, what its columns are called -- is a description
 * made once, after every layer has registered, and handed over with the
 * buffers.
 *
 * Some figures are not kept by anyone: the translator's counters live in its
 * runtime, a thread's state is a field on the thread. Those are sampled
 * into their table once a frame, by a sampler the layer registers here and
 * the profiler runs when the frame closes -- one moment on the engine thread,
 * a few dozen stores, instead of a walk on every request.
 *
 * A cell is an integer (Cellar's table). A figure with a fraction is stored
 * in millionths, as its column's name says: a time in nanoseconds (`...Ns`,
 * milliseconds times 1e6), a share or an amount in parts per million
 * (`...Ppm`). The reader turns them back (`reader.js`, `readable`).
 *
 * The tables lie in the run's memory, one after another in one place of the
 * registry's, grown in place by each table (`run.grow`): a place per table would
 * spend the run's few runs of pages on a few hundred bytes each, and a place
 * made large ahead would hold room no table asked for. Where the place cannot
 * grow (`NoRoom` `'after'`), the table starts the next place, and the tables
 * after it grow that one. `dispose` gives them all back with the process; a
 * table read after it reads memory that is someone else's.
 *
 * Two kinds of figure are published beside the tables. A Cellar account that
 * already lies in the run's memory (`account`) is named, not copied: a reader
 * opens it in place. And what a layer holds outside every account, by zone and
 * pool (`held`, `memory-zones.js`), is a table of two rows - the bytes, and
 * whether each pool was measured - so a pool nothing measured reads so, never
 * as nothing.
 */

/**
 * @typedef {Object} MetricsRegistry
 * @property {(layer: string, names: string[]) => import('@bottlify/cellar').Table} counters
 * @property {(layer: string, name: string) => import('@bottlify/cellar').Table | null} find
 * @property {(layer: string, name: string,
 *     spec: { rows: number, columns: string[], counting?: string[] })
 *     => import('@bottlify/cellar').Table} table
 * @property {(sampler: () => void) => () => void} onFrame
 * @property {() => void} sample
 * @property {(layer: string, name: string, made: import('@bottlify/cellar').Table) => void} adopt
 * @property {(layer: string, name: string, memory: import('@bottlify/cellar').AccountMemory)
 *     => void} account
 * @property {(layer: string, zone: string, pools: string[]) => HeldPools} held
 * @property {() => Record<string, Record<string, import('@bottlify/cellar').TableMemory>>} describe
 * @property {() => Record<string, Record<string, import('@bottlify/cellar').AccountMemory>>}
 *     accounts
 * @property {() => void} dispose
 */

/**
 * A layer's pools of one zone, each set where what it holds changes: bytes, or
 * `NOT_MEASURED`, which every pool says until it is first set.
 *
 * @typedef {{ set: (pool: string, bytes: number | string) => void }} HeldPools
 */

/**
 * The zones that are kinds of the run's accounts: the account, by the name the
 * cpu layer publishes it under, and the kind. Every other zone is held outside
 * them, each layer's pools in its `held` table.
 */
export const ACCOUNTED_ZONES = Object.freeze({ guest: ['machine', 'guest'],
    translation: ['tab', 'translation'] });

/** The table a layer's pools of `zone` lie in. @param {string} zone */
export const heldTable = zone=>`held.${zone}`;

/**
 * @param {{ memory: WebAssembly.Memory | SharedArrayBuffer, place: (bytes: number) => number,
 *     grow: (at: number, bytes: number) => number,
 *     give: (at: number) => void }} run  where the tables lie
 * @param {(detail: string) => void} [refused]  told once a cell, a figure its table refused
 *     (past 2^53, not a number): the cell keeps what it had and the writer goes on, as a
 *     figure written never fails what the program asked
 * @returns {MetricsRegistry}
 */
export function createMetrics(run, refused = ()=>{}){
    if (!run)
    {
        throw new Error('log: the metrics tables lie in the run\'s memory, and none was given'
            + ' (`run`)');
    }
    /** @type {Map<string, Map<string, import('@bottlify/cellar').Table>>} */
    const layers = new Map();
    /** @type {Map<string, Map<string, import('@bottlify/cellar').AccountMemory>>} */
    const accounts = new Map();
    /** @type {(() => void)[]} */
    const samplers = [];
    /** @type {number[]} the places the tables lie in, given back by `dispose` */
    const places = [];
    /** The place the next table grows, -1 before the first; and its bytes taken. */
    let last = -1;
    let used = 0;

    /** @param {number} bytes @returns {number} where a table of that many bytes lies */
    const carve = bytes=>{
        if (last >= 0)
        {
            try
            {
                run.grow(last, used + bytes);
                const at = last + used;
                used += bytes;
                return at;
            }
            catch (e){
                if (!(e instanceof NoRoom && e.reason === 'after'))
                {
                    throw e;
                }
            }
        }
        last = run.place(bytes);
        places.push(last);
        used = bytes;
        return last;
    };

    /** @param {string} layer @param {string} name */
    const tablesOf = (layer, name)=>{
        let tables = layers.get(layer);
        if (!tables)
        {
            tables = new Map();
            layers.set(layer, tables);
        }
        if (tables.has(name))
        {
            throw new Error(`log: ${layer} already publishes a table named "${name}"`);
        }
        return tables;
    };

    /** @type {MetricsRegistry['table']} */
    const table = (layer, name, { rows, columns, counting })=>{
        const tables = tablesOf(layer, name);
        const shape = { rows, columns, counting };
        const made = refusing(openTable(createTableMemory({ ...shape, memory: run.memory,
            at: carve(tableBytes(shape)) })), `${layer} ${name}`, refused);
        tables.set(name, made);
        return made;
    };

    return {
        table,

        /**
         * A table that lies elsewhere in the run and outlives this registry -
         * the run's profiler's - published under its name as the registry's own are.
         */
        adopt(layer, name, made){
            tablesOf(layer, name).set(name, made);
        },

        /**
         * A table already registered, or null. For the few figures one
         * layer's row feeds another's -- a frame's row carries a copy of the
         * cpu layer's counters -- resolved once rather than looked up as they
         * are read.
         *
         * @param {string} layer @param {string} name
         */
        find: (layer, name)=>layers.get(layer)?.get(name) ?? null,

        /**
         * A table of one row of named counters, for the figures a layer keeps
         * as it runs.
         *
         * @param {string} layer @param {string[]} names
         * @param {string[]} [counting]  those that only grow, added to and never set: a set
         *     goes by a BigInt, an object each
         */
        counters(layer, names, counting = []){
            const made = table(layer, 'counters', { rows: 1, columns: names, counting });
            made.use(1);
            return made;
        },

        account(layer, name, memory){
            let named = accounts.get(layer);
            if (!named)
            {
                named = new Map();
                accounts.set(layer, named);
            }
            if (named.has(name))
            {
                throw new Error(`log: ${layer} already publishes an account named "${name}"`);
            }
            named.set(name, memory);
        },

        held(layer, zone, pools){
            const made = table(layer, heldTable(zone), { rows: 2, columns: pools });
            made.use(2);
            return {
                set(pool, bytes){
                    const column = pools.indexOf(pool);
                    if (column < 0)
                    {
                        throw new Error(`log: ${layer} published no pool "${pool}" of its ${zone}`);
                    }
                    const measured = typeof bytes === 'number';
                    made.set(0, column, measured ? bytes : 0);
                    made.set(1, column, measured ? 1 : 0);
                },
            };
        },

        onFrame(sampler){
            samplers.push(sampler);
            return ()=>{
                const at = samplers.indexOf(sampler);
                if (at >= 0)
                {
                    samplers.splice(at, 1);
                }
            };
        },

        sample(){
            for (const sampler of samplers)
            {
                sampler();
            }
        },

        describe(){
            /** @type {Record<string, Record<string, import('@bottlify/cellar').TableMemory>>} */
            const out = {};
            for (const [layer, tables] of layers)
            {
                out[layer] = {};
                for (const [name, made] of tables)
                {
                    out[layer][name] = made.memory;
                }
            }
            return out;
        },

        accounts(){
            /** @type {Record<string, Record<string, import('@bottlify/cellar').AccountMemory>>} */
            const out = {};
            for (const [layer, named] of accounts)
            {
                out[layer] = Object.fromEntries(named);
            }
            return out;
        },

        dispose(){
            for (const at of places)
            {
                run.give(at);
            }
            places.length = 0;
            last = -1;
            used = 0;
            layers.clear();
            accounts.clear();
            samplers.length = 0;
        },
    };
}

/**
 * A table whose `set` and `add` take a figure the table cannot hold (Cellar's
 * RangeError) as said, once a cell, and the cell left as it was.
 *
 * @param {import('@bottlify/cellar').Table} made @param {string} named
 * @param {(detail: string) => void} refused
 * @returns {import('@bottlify/cellar').Table}
 */
function refusing(made, named, refused){
    /** The cells refused, said once each. @type {Set<number>} */
    const said = new Set();
    /** @param {unknown} e @param {number} at @param {number} column @param {number} value */
    const refuse = (e, at, column, value)=>{
        if (!(e instanceof RangeError))
        {
            throw e;
        }
        const cell = at * made.width + column;
        if (!said.has(cell))
        {
            said.add(cell);
            refused(`${named}: ${made.columns[column]} (row ${at}) refused ${value}, a figure`
                + ' the table cannot hold: the cell keeps what it had');
        }
    };
    const safe = Object.create(made);
    /** @param {number} at @param {number} column @param {number} value */
    safe.set = (at, column, value)=>{
        try
        {
            made.set(at, column, value);
        }
        catch (e){
            refuse(e, at, column, value);
        }
    };
    /** @param {number} at @param {number} column @param {number} amount */
    safe.add = (at, column, amount)=>{
        try
        {
            made.add(at, column, amount);
        }
        catch (e){
            refuse(e, at, column, amount);
        }
    };
    return safe;
}

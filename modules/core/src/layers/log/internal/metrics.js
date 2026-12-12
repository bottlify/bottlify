/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { NoRoom, createTableMemory, openTable, tableBytes } from '@bottlify/cellar';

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
 * in millionths, as its column's name says: a time in nanoseconds (`…Ns`,
 * milliseconds times 1e6), a share or an amount in parts per million
 * (`…Ppm`). The reader turns them back (`reader.js`, `readable`).
 *
 * The tables lie in the run's memory, one after another in one place of the
 * registry's, grown in place by each table (`run.grow`): a place per table would
 * spend the run's few runs of pages on a few hundred bytes each, and a place
 * made large ahead would hold room no table asked for. Where the place cannot
 * grow (`NoRoom` `'after'`), the table starts the next place, and the tables
 * after it grow that one. `dispose` gives them all back with the process; a
 * table read after it reads memory that is someone else's.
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
 * @property {() => Record<string, Record<string, import('@bottlify/cellar').TableMemory>>} describe
 * @property {() => void} dispose
 */

/**
 * @param {{ memory: WebAssembly.Memory | SharedArrayBuffer, place: (bytes: number) => number,
 *     grow: (at: number, bytes: number) => number,
 *     give: (at: number) => void }} run  where the tables lie
 * @returns {MetricsRegistry}
 */
export function createMetrics(run){
    if (!run)
    {
        throw new Error('log: the metrics tables lie in the run\'s memory, and none was given'
            + ' (`run`)');
    }
    /** @type {Map<string, Map<string, import('@bottlify/cellar').Table>>} */
    const layers = new Map();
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
        const made = openTable(createTableMemory({ ...shape, memory: run.memory,
            at: carve(tableBytes(shape)) }));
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
         */
        counters(layer, names){
            const made = table(layer, 'counters', { rows: 1, columns: names });
            made.use(1);
            return made;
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

        dispose(){
            for (const at of places)
            {
                run.give(at);
            }
            places.length = 0;
            last = -1;
            used = 0;
            layers.clear();
            samplers.length = 0;
        },
    };
}

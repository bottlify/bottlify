/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a run holds in memory, as one report: the run's two accounts (Cellar's,
 * `createRunAccount`), which every process takes its memory from by kind - the
 * machine's (the guests', the run's cache's segments and its keeper's records)
 * and the tab's (the engine's own parts, the translator's modules) - and, by
 * name, what the layers hold that neither counts.
 *
 * Each layer says what it holds in its diagnostics as `bytesHeld`, by zone and
 * pool -- `{ heaps: { blockCache: 1048576, mirror: 'not measured' } }`. A zone
 * that is an account's kind (`guest`, `translation`) lists its pools beside the
 * account's sum, which already holds them; every other zone of the tab
 * (`heaps`) is memory no account counts, each pool named in `notAccounted`, as
 * is a table that says nothing of what it holds. A zone of no tab's -- what a
 * device holds in the GPU's process, the page file's disk -- is reported
 * beside them, not summed.
 *
 * This is the report a person asks for. What a run reads while it goes - the
 * same zones, nothing asked of the engine - is published in the run's memory
 * (`log.metrics`: the accounts in place, every other zone's pools in `held`)
 * and read by the log's reader (`zones`).
 */

import { ACCOUNTED_ZONES, NOT_MEASURED } from './layers/log/internal/metric-names.js';

export { NOT_MEASURED };

/** The zones of the tab no account counts. */
const UNACCOUNTED_ZONES = Object.freeze(['heaps']);

/**
 * @typedef {Record<string, Record<string, number | string>>} BytesHeld
 *     By zone, each pool's bytes, or `NOT_MEASURED`.
 */

/** An account's figures as the report gives them. @param {any} figures */
const accountOf = figures=>({ limit: figures.limit, used: figures.used,
    usedPeak: figures.usedPeak, refused: figures.refused, roomAsked: figures.roomAsked,
    roomMade: figures.roomMade, kinds: Object.fromEntries(Object.entries(figures.kinds ?? {})
        .map(([kind, one])=>[kind, /** @type {any} */ (one).bytes])) });

/**
 * The run's memory over its diagnostics tables: both accounts as the cpu
 * layer reads them (`machineMemory`, `tabMemory`, the same words whichever
 * process's table holds them, counted once), each accounted zone's pools
 * beside its kind's sum, the bytes no account counts by `<table>.<pool>`, and
 * the total of all. `account` is the machine's, its `limit` the machine's
 * memory; `tab` the tab's. Over: the machine past its limit, or the tab with
 * what no account counts (the tab's too) past its own.
 *
 * @param {{ name: string, metrics?: any }[]} tables
 * @returns {{ name: string, version: string, status: string, metrics: any }}
 */
export function zonesTable(tables){
    const cpu = tables.find(table=>table.name === 'cpu' && table.metrics?.machineMemory)
        ?.metrics;
    /** @type {Record<string, any>} */
    const accounts = { machine: cpu?.machineMemory ?? null, tab: cpu?.tabMemory ?? null };
    /** @type {Record<string, { account: string, kind: string, accounted: number | string,
     *     pools: Record<string, number>, notMeasured: string[] }>} */
    const zones = {};
    for (const [zone, [account, kind]] of Object.entries(ACCOUNTED_ZONES))
    {
        zones[zone] = { account, kind,
            accounted: accounts[account]?.kinds?.[kind]?.bytes ?? NOT_MEASURED, pools: {},
            notMeasured: [] };
    }
    /** @type {Record<string, number | string>} */
    const notAccounted = {};
    /** @type {Record<string, Record<string, number | string>>} */
    const outside = {};
    for (const table of tables)
    {
        if (table.name === 'zones')
        {
            continue;
        }
        const held = table.metrics?.bytesHeld;
        if (held === null || typeof held !== 'object')
        {
            notAccounted[table.name] = NOT_MEASURED;
            continue;
        }
        for (const [zone, pools] of Object.entries(held))
        {
            for (const [pool, bytes] of Object.entries(pools ?? {}))
            {
                const key = `${table.name}.${pool}`;
                const into = zones[zone];
                if (into !== undefined)
                {
                    if (typeof bytes === 'number')
                    {
                        into.pools[key] = bytes;
                    }
                    else
                    {
                        into.notMeasured.push(key);
                    }
                }
                else if (UNACCOUNTED_ZONES.includes(zone))
                {
                    notAccounted[key] = bytes;
                }
                else
                {
                    (outside[zone] ??= {})[key] = bytes;
                }
            }
        }
    }
    const unaccountedBytes = Object.values(notAccounted)
        .reduce((/** @type {number} */ sum, bytes)=>sum + (typeof bytes === 'number' ? bytes : 0), 0);
    const { machine, tab } = accounts;
    // Without both accounts nothing measured the most of it: no total, not a small one.
    const total = machine === null || tab === null ? NOT_MEASURED
        : machine.used + tab.used + unaccountedBytes;
    const limit = machine?.limit ?? null;
    const tabLimit = tab?.limit ?? null;
    const over = (limit !== null && machine.used > limit)
        || (tabLimit !== null && tab.used + unaccountedBytes > tabLimit);
    return {
        name: 'zones',
        version: '0.3.0',
        status: over ? 'over' : 'ready',
        metrics: {
            limit, tabLimit, total,
            account: machine === null ? NOT_MEASURED : accountOf(machine),
            tab: tab === null ? NOT_MEASURED : accountOf(tab),
            zones, notAccounted, outside,
        },
    };
}

/**
 * A run's tables with the zones' sums over them last, in place of any the
 * tables carried: a process's own sums, read on the page, are made again over
 * the page's tables and the process's together.
 *
 * @template {{ name: string, metrics?: any }} T
 * @param {T[]} tables
 * @returns {(T | ReturnType<typeof zonesTable>)[]}
 */
export function withZones(tables){
    const rest = tables.filter(table=>table.name !== 'zones');
    return [...rest, zonesTable(rest)];
}

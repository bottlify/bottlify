/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the engine says it holds, as one flat line of a run: bytes by kind, from its own
 * diagnostics. A figure a build does not have is left out, never 0.
 */

/** @param {unknown} value */
const isNumber = value=>typeof value === 'number' && Number.isFinite(value);

/**
 * @param {any[]} diagnostics  every layer's, as `app.diagnostics()` answers
 * @param {number | null} length  bytes of the run's shared memory, as long as it is now
 * @returns {Record<string, number>}
 */
export function ledgerOf(diagnostics, length){
    const layer = (/** @type {string} */ name)=>
        diagnostics.find(one=>one.name === name)?.metrics ?? {};
    const { account, tab } = layer('zones');
    const { cork } = layer('cpu');
    const worker = layer('graphics').worker ?? {};
    /** @type {Record<string, unknown>} */
    const all = { committed: length, modules: cork?.modules, moduleBytes: cork?.moduleBytes,
        buffers: worker.deviceBytes?.buffers.bytes, textures: worker.deviceBytes?.textures.bytes,
        handles: layer('kernel').handles?.open, regions: cork?.regions,
        // Translations found in the store rather than made: none with the store off.
        fromStore: cork?.cacheHits };
    for (const [name, { used, kinds = {} } = {}] of /** @type {[string, any][]} */ (
        [['machine', account ?? undefined], ['tab', tab ?? undefined]]))
    {
        all[name] = used;
        for (const [kind, bytes] of Object.entries(kinds))
        {
            all[`${name} ${kind}`] = bytes;
        }
    }
    // By what holds them, staging among it: only a build with its diagnostics says.
    for (const [holder, weight] of Object.entries(worker.gpuMemory?.holders ?? {}))
    {
        all[`card ${holder}`] = /** @type {any} */ (weight).bytes;
    }
    return /** @type {Record<string, number>} */ (Object.fromEntries(Object.entries(all)
        .filter(([, value])=>isNumber(value))));
}

/**
 * The files read since the last answer, with their bytes: of the forty most read of the run, which
 * is what the engine names.
 * @param {any[]} diagnostics
 * @param {Map<string, number>} before  the last answer's, made this one's
 * @returns {Record<string, number>}
 */
export function readSince(diagnostics, before){
    const files = diagnostics.find(one=>one.name === 'filesystem');
    const { byPath = {} } = files?.metrics.handles ?? {};
    /** @type {Record<string, number>} */
    const read = {};
    for (const [path, counts] of Object.entries(byPath))
    {
        const bytes = Number(/(\d+) bytes/.exec(counts)?.[1] ?? 0);
        const more = bytes - (before.get(path) ?? 0);
        before.set(path, bytes);
        if (more > 0)
        {
            read[path] = more;
        }
    }
    return read;
}

/**
 * The textures by what the program asked and what the card was given, a line each; none of a
 * build whose ledger does not say (it has to keep its diagnostics).
 * @param {any[]} diagnostics @returns {string[] | undefined}
 */
export const formatsOf = diagnostics=>diagnostics.find(one=>one.name === 'graphics')?.metrics
    .worker?.gpuMemory?.textureFormats;

/**
 * What each emitter took (cork's `emitRust`), over the runtimes of the process: a runtime tells
 * its own workers'. None where the setting is off or a build has none.
 * @param {any[]} diagnostics
 */
export function emittersOf(diagnostics){
    const cpu = diagnostics.find(one=>one.name === 'cpu')?.metrics;
    /** @type {any} */
    let all;
    for (const told of [cpu?.cork, ...(cpu?.executors ?? []).map((/** @type {any} */ one)=>one.cork)]
        .flatMap(cork=>cork?.emitters ?? []))
    {
        all ??= { taken: {}, left: {}, why: {}, layers: {} };
        for (const part of Object.keys(all))
        {
            for (const [name, count] of Object.entries(told[part] ?? {}))
            {
                all[part][name] = (all[part][name] ?? 0) + count;
            }
        }
    }
    return all;
}

/** The bytes of a ledger taken together: the run's memory, its modules, the card's objects.
 * @param {Record<string, number>} ledger */
export const sumOf = ledger=>(ledger.committed ?? 0) + (ledger.moduleBytes ?? 0)
    + (ledger.buffers ?? 0) + (ledger.textures ?? 0);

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
        handles: layer('kernel').handles?.open };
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

/** The bytes of a ledger taken together: the run's memory, its modules, the card's objects.
 * @param {Record<string, number>} ledger */
export const sumOf = ledger=>(ledger.committed ?? 0) + (ledger.moduleBytes ?? 0)
    + (ledger.buffers ?? 0) + (ledger.textures ?? 0);

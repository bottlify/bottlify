/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the trial emitter in Rust and the JavaScript one each emitted (`emitRust`), as the workers
 * tell it with their batches and a runtime adds it up.
 */

/** The bytes a worker's emitter lies in: 320 KB its own, and its tables, 1 MB for the largest
 * region of the corpus and 166 KB for half of them. One past it is the JavaScript's. */
export const RUST_BYTES = 2 << 20;

const none = ()=>({ regions: 0, bytes: 0, ms: 0 });
/** By emitter its regions, their code's bytes and the time; by why, and by the layers a region
 * lacks, how many the Rust left. */
export const noEmitters = ()=>({ taken: none(), left: none(),
    why: /** @type {Record<string, number>} */ ({}),
    layers: /** @type {Record<string, number>} */ ({}) });

/** @typedef {{ regions: number, bytes: number, ms: number }} Count */

/** What a worker tells with a batch.
 * @typedef {{ taken: Count, left: Count, why: [string, number][],
 *     layers: [string, number][] }} EmittersTold */
/** @param {ReturnType<typeof noEmitters>} into @param {EmittersTold} told */
export function addEmitters(into, told){
    for (const side of /** @type {const} */ (['taken', 'left']))
    {
        into[side].regions += told[side].regions;
        into[side].bytes += told[side].bytes;
        into[side].ms += told[side].ms;
    }
    for (const by of /** @type {const} */ (['why', 'layers']))
    {
        for (const [name, times] of told[by])
        {
            into[by][name] = (into[by][name] ?? 0) + times;
        }
    }
}

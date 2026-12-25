/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the trial emitter in Rust and the JavaScript one each emitted (`emitRust`), as the workers
 * tell it with their batches and a runtime adds it up.
 */

/** The bytes a worker's emitter lies in: 200 KB its own, the rest its tables, of which only what
 * the largest region met has needed is ever written. At 1 MB, 100 to 150 regions of Doom 3 were
 * left to the interpreter; at 4, none (2026-12-25). A region past it is the JavaScript's, or the
 * interpreter's where the worker has no other emitter. */
export const RUST_BYTES = 4 << 20;

/** Where a worker's emitter lies and how it is asked (`rustEmitter`).
 * @typedef {{ at: number, bytes: number, counts: boolean, layers: boolean,
 *     guest: boolean }} RustPlace */

/** Why the Rust leaves a region whose tables are past the room it has (`WHY` of `emit-rust.js`). */
export const ROOM = 'room';

const none = ()=>({ regions: 0, bytes: 0, ms: 0 });
/** By emitter its regions, their code's bytes and the time, and the same of the forming in Rust;
 * by why, and by the layers a region lacks, how many the Rust left. */
export const noEmitters = ()=>({ taken: none(), left: none(), formed: none(),
    why: /** @type {Record<string, number>} */ ({}),
    layers: /** @type {Record<string, number>} */ ({}) });

/** @typedef {{ regions: number, bytes: number, ms: number }} Count */

/** What a worker tells with a batch.
 * @typedef {{ taken: Count, left: Count, formed: Count, why: [string, number][],
 *     layers: [string, number][] }} EmittersTold */
/** @param {ReturnType<typeof noEmitters>} into @param {EmittersTold} told */
export function addEmitters(into, told){
    for (const side of /** @type {const} */ (['taken', 'left', 'formed']))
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

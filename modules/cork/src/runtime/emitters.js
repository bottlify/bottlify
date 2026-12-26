/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the trial emitter in Rust and the JavaScript one each emitted (`emitRust`), as the workers
 * tell it with their batches and a runtime adds it up.
 */

/** The bytes a worker's emitter lies in, and the most its tables are lent at once. They are the
 * program's memory, so more is lent only to a batch that lacks it, until its end
 * (`lent-ranges.js`): 230 KB are the emitter's own, its tables take up to 544 KB for a region of
 * the corpus and 8.4 MB for one of 16,200 instructions, about as many as fit a region. */
export const RUST_BYTES = 1 << 20, RUST_MOST = 16 << 20;

/** Where a worker's emitter lies, and whether in a memory64, whose build it is then.
 * @typedef {{ at: number, bytes: number, wide: boolean }} RustRoom */
/** That and how it is asked (`rustEmitter`).
 * @typedef {RustRoom & { counts: boolean, layers: boolean, guest: boolean }} RustPlace */

/** Why the Rust leaves a region whose tables are past the room it has (`WHY` of `emit-rust.js`). */
export const ROOM = 'room';
/** Why a region it emitted is left: the stretch its batch's module lies in is too short for it. The
 * next batch has one as long (`batch-rooms.js`). */
export const NO_STRETCH = 'the stretch its batch\'s module lies in is too short';
/** Whether what a region or its whole batch was left for passes, once the run has room.
 * @param {string} why */
export const lacksRoom = why=>why === NO_STRETCH || why.endsWith(ROOM);

const none = ()=>({ regions: 0, bytes: 0, ms: 0 });
/** By emitter its regions, their code's bytes and the time (with the runtime's `timings`, else 0),
 * and the same of the forming in Rust;
 * by why, and by the layers a region lacks, how many the Rust left. `grown`: how often a
 * batch was lent a range more; `again`: regions asked for once more, as there was none for them. */
export const noEmitters = ()=>({ taken: none(), left: none(), formed: none(), grown: 0, again: 0,
    why: /** @type {Record<string, number>} */ ({}),
    layers: /** @type {Record<string, number>} */ ({}) });

/** @typedef {{ regions: number, bytes: number, ms: number }} Count */

/** What a worker tells with a batch.
 * @typedef {{ counts: ArrayLike<number>, why?: [string, number][],
 *     layers?: [string, number][] }} EmittersTold  counts: a `Count`'s three numbers for each of
 *     `SIDES`; the rest where there is any */
export const SIDES = /** @type {const} */ (['taken', 'left', 'formed']);
/** @param {Record<string, number>} into @param {[string, number][]} told */
function addNamed(into, told){
    for (const [name, times] of told)
    {
        into[name] = (into[name] ?? 0) + times;
    }
}
/** @param {ReturnType<typeof noEmitters>} into @param {EmittersTold} told */
export function addEmitters(into, told){
    const { counts, why, layers } = told;
    for (let side = 0; side < SIDES.length; side++)
    {
        const count = into[SIDES[side]];
        count.regions += counts[3 * side];
        count.bytes += counts[3 * side + 1];
        count.ms += counts[3 * side + 2];
    }
    why && addNamed(into.why, why);
    layers && addNamed(into.layers, layers);
}

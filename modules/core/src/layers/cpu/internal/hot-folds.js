/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the interpreters' hot counts would be in fewer slots, for a run under observation
 * (`madeLog`). A slot is the address's low bits, so a table of half the slots is this one's two
 * halves laid over each other: which starts would share a count is read off the table as it is.
 */

/** A frame of the run's memory, as the table's room is taken. */
const FRAME = 0x10000;

/**
 * Of each size down to an eighth: the slots, those a start was counted in - of an address that
 * never ran, as many a slot are taken for one that did -, the starts sharing one with another
 * that here has its own, and the slots at the threshold though none of their starts is.
 *
 * @typedef {{ slots: number, used: number, shared: number, early: number }} Fold
 */
/**
 * @param {Uint8Array} counts  a power of two @param {number} threshold  `hotThreshold`
 * @returns {{ frames: number, framesUsed: number, folds: Fold[] }}  frames: of 64 KiB
 */
export function hotFolds(counts, threshold){
    let framesUsed = 0;
    for (let at = 0; at < counts.length; at += FRAME)
    {
        framesUsed += Number(counts.subarray(at, at + FRAME).some(one=>one !== 0));
    }
    const folds = [1, 2, 4, 8].map(over=>{
        const fold = { slots: counts.length / over, used: 0, shared: 0, early: 0 };
        for (let slot = 0; slot < fold.slots; slot++)
        {
            let starts = 0, sum = 0, most = 0;
            for (let at = slot; at < counts.length; at += fold.slots)
            {
                starts += Number(counts[at] !== 0);
                sum += counts[at];
                most = Math.max(most, counts[at]);
            }
            fold.used += Number(starts > 0);
            fold.shared += starts > 1 ? starts : 0;
            fold.early += Number(sum >= threshold && most < threshold);
        }
        return fold;
    });
    return { frames: Math.ceil(counts.length / FRAME), framesUsed, folds };
}

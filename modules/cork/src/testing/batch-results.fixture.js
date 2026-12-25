/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { REFUSALS, RELAXED_READS, UNSUPPORTED, addCounted, relaxedX87Reads, rowAt, rowMessage,
    rowOk } from '../runtime/batch-rows.js';
import { emitBatch } from '../runtime/emit-built.js';
import { CLOSED, CUT, ENTRY_TOP, EXPORT, INSTRUCTIONS, LABELS, PRIVATE, exportNameOf, numbersOf,
    pairsOf } from '../runtime/record-words.js';

/**
 * @typedef {Object} BatchRegion  A row's region as an object.
 * @property {string} exportName   its function's export in the module
 * @property {ArrayLike<number>} labels  each block's start and its label, one after another
 * @property {ArrayLike<number>} [privateLabels]  likewise a copy's label and its guest address
 * @property {number[]} cut
 * @property {number[]} closed  the starts of the blocks inside its loops that have no entry
 *     (a structured region formed without copies)
 * @property {number} entryTop
 * @property {number} instructions
 * @property {[string, number][]} unsupported
 * @property {[string, number][]} refusals
 * @property {[string, number][]} relaxedReads  by opcode, the reads of a flag an instruction
 *     before them left undefined, outside `precise`
 * @property {number} x87RelaxedReads  x87 status-word reads that may see what a module that is
 *     not `precise` does not keep
 */

/** @param {import('../runtime/batch-rows.js').BatchRows} rows @param {number} row
 * @returns {{ ok: true, region: BatchRegion } | { ok: false, message: string }} */
export function resultOf(rows, row){
    if (!rowOk(rows, row))
    {
        return { ok: false, message: rowMessage(rows, row) };
    }
    const { words } = rows;
    const at = rowAt(rows, row);
    const counted = [UNSUPPORTED, REFUSALS, RELAXED_READS].map(kind=>{
        /** @type {Record<string, number>} */
        const by = {};
        addCounted(rows, row, kind, by);
        return Object.entries(by);
    });
    return { ok: true, region: { exportName: exportNameOf(words[at + EXPORT] - 1),
        labels: [...pairsOf(words, at, LABELS)],
        ...words[at + PRIVATE] === 0 ? {} : { privateLabels: [...pairsOf(words, at, PRIVATE)] },
        cut: numbersOf(words, at, CUT), closed: numbersOf(words, at, CLOSED),
        entryTop: words[at + ENTRY_TOP], instructions: words[at + INSTRUCTIONS],
        unsupported: counted[0], refusals: counted[1],
        relaxedReads: counted[2], x87RelaxedReads: relaxedX87Reads(rows, row) } };
}

/** Every row as `resultOf` says it. @param {{ rows: import('../runtime/batch-rows.js').BatchRows }} batch */
export const resultsOf = ({ rows })=>Array.from({ length: rows.count },
    (_, row)=>resultOf(rows, row));

/**
 * A region alone in its module, and what the emitter gave of it.
 * @typedef {BatchRegion & { module: Uint8Array, emitMs: number, encodeMs: number }} BuiltRegion
 *     emitMs, encodeMs: milliseconds the emitter and `toBytes` took
 */

/**
 * One region alone in its module, exported as `r0`.
 *
 * @param {import('../region.js').Region} region
 * @param {number} entryTop
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {{ simd: boolean, tailCalls: boolean, defaultNaNNegative?: boolean,
 *     armHost?: boolean }} features
 * @param {{ hash?: boolean, trapPort?: number,
 *     leaveOut?: Set<string> | string[] }} [options]
 * @returns {BuiltRegion}
 */
export function emitBuilt(region, entryTop, layout, features, options = {}){
    const batch = emitBatch([{ region, entryTop }], layout, features, options);
    const result = resultOf(batch.rows, 0);
    if (!result.ok)
    {
        throw new Error(result.message);
    }
    const { emitMs, encodeMs } = batch;
    return { module: batch.module, ...result.region, emitMs, encodeMs };
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ByteRange } from './byte-range.js';
import { MADE_BYTES } from './port.js';

/** @typedef {Pick<import('./port.js').Port, 'writeInto' | 'setBytes'> & {
 *     run?: import('./byte-range.js').ByteRun }} Destination */
/** @typedef {Parameters<import('./port.js').WriteInto>[2]} Produce */

/** @param {number} length @param {number} unit */
function bandSize(length, unit){
    if (!Number.isSafeInteger(unit) || unit <= 0 || !Number.isSafeInteger(length)
        || length < 0 || length % unit !== 0)
    {
        throw new RangeError('Expected a whole number of records');
    }
    return Math.max(unit, MADE_BYTES - MADE_BYTES % unit);
}

/**
 * Write whole records into the checked writable pieces. The producer must
 * neither re-enter guest memory nor retain the piece. Only the single record
 * crossing a physical boundary needs a placement, reused across boundaries.
 * @param {Destination} guest @param {number} address @param {number} length
 * @param {Produce} produce @param {number} [unit]
 */
export function writeRecords(guest, address, length, produce, unit = 1){
    const band = bandSize(length, unit);
    /** @type {ByteRange | undefined} */
    let split;
    let base = 0;
    /** @type {Produce} */
    const fill = (part, offset)=>{
        const within = offset % unit;
        let at = 0;
        if (within)
        {
            at = Math.min(part.length, unit - within);
            const bytes = /** @type {ByteRange} */ (split).bytes;
            part.set(bytes.subarray(within, within + at));
        }
        const end = part.length - (part.length - at) % unit;
        if (end > at)
        {
            produce(at === 0 && end === part.length ? part : part.subarray(at, end),
                base + offset + at);
        }
        if (end < part.length)
        {
            split ??= new ByteRange(guest.run);
            split.reserve(unit);
            produce(split.bytes, base + offset + end);
            part.set(split.bytes.subarray(0, part.length - end), end);
        }
    };
    try
    {
        for (; base < length; base += band)
        {
            guest.writeInto(address + base, Math.min(band, length - base), fill);
        }
    }
    finally
    {
        split?.dispose();
    }
}

/**
 * An overlapping transform or a producer which reads the guest must finish
 * its reads before opening the writable window. Hold one band in the run.
 * @param {Destination} guest @param {number} address @param {number} length
 * @param {Produce} produce @param {number} [unit]
 */
export function stageRecords(guest, address, length, produce, unit = 1){
    const band = Math.min(length, bandSize(length, unit));
    if (!length)
    {
        return;
    }
    const range = new ByteRange(guest.run);
    try
    {
        range.reserve(band);
        for (let offset = 0; offset < length; offset += band)
        {
            const part = range.bytes.subarray(0, Math.min(band, length - offset));
            produce(part, offset);
            guest.setBytes(address + offset, part);
        }
    }
    finally
    {
        range.dispose();
    }
}

/**
 * Edit existing records without rebuilding a band. Read and write piece
 * boundaries agree on a memory port. Only a record crossing one of those
 * boundaries needs a round trip through run storage.
 * @param {Destination & Pick<import('./port.js').Port, 'foldBytes' | 'snapshot'>} guest
 * @param {number} address @param {number} length @param {Produce} edit @param {number} unit
 */
export function editRecords(guest, address, length, edit, unit){
    const band = bandSize(length, unit);
    let base = 0;
    /** @param {number} end @param {number} offset @param {Uint8Array} part */
    const boundary = (end, offset, part)=>Math.min(end,
        (offset + part.length) % unit ? offset + part.length : band);
    /** @type {Produce} */
    const apply = (bytes, offset)=>edit(bytes, base + offset);
    /** @type {ByteRange | undefined} */
    let split;
    try
    {
        while (base < length)
        {
            const size = Math.min(band, length - base);
            const end = guest.foldBytes(address + base, size, boundary, size);
            const whole = end - end % unit;
            if (whole)
            {
                guest.writeInto(address + base, whole, apply, true);
                base += whole;
            }
            if (whole < size)
            {
                split ??= new ByteRange(guest.run);
                split.reserve(unit);
                guest.snapshot(address + base, unit, split.bytes);
                edit(split.bytes, base);
                guest.setBytes(address + base, split.bytes);
                base += unit;
            }
        }
    }
    finally
    {
        split?.dispose();
    }
}

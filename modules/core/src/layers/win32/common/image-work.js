/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { roomDenied } from '../../../system/byte-range.js';
import { verifyGuestRange } from '../../../system/port.js';
import { ImageBytes } from '../../media/internal/encoded-image.js';

/** @typedef {import('../../../system/byte-range.js').ByteRun} ByteRun */
/** @typedef {ImageBytes} Work */

/**
 * A loaded PE resource has an address, never a borrowed host view. The
 * consumer must read it before yielding or give a deferred loader its own
 * guest allocation. External resource providers may supply owned bytes.
 * @typedef {{ address: number, size: number }} ResourceRange
 * @typedef {ResourceRange | Uint8Array | null | Promise<Uint8Array | null>} Resource
 * @typedef {(module: number, name: string | number, type: number) => Resource} ResourceReader
 */

/** @param {ByteRun | undefined} run @param {(work: Work) => number} use */
export function imageWork(run, use){
    const work = new ImageBytes(run);
    try
    {
        return use(work);
    }
    finally
    {
        work.release();
    }
}

/** @param {ByteRun | undefined} run @param {(work: Work) => Promise<number>} use */
export async function asyncImageWork(run, use){
    const work = new ImageBytes(run);
    try
    {
        return await use(work);
    }
    finally
    {
        work.release();
    }
}

/**
 * A decoder requiring one contiguous file borrows it for the synchronous
 * decode or uses one allocation of its work in Cellar. A staged source
 * already has that work's lifetime, including any levels inside it.
 *
 * @param {import('../../../system/port.js').Port} guest @param {number} at
 * @param {number} length @param {Work} work
 */
export function imageInput(guest, at, length, work){
    const direct = guest.contiguous(at, length);
    if (direct)
    {
        return { bytes: direct, borrowed: true };
    }
    verifyGuestRange(guest, at, length);
    let bytes;
    try
    {
        bytes = work.allocate(length);
    }
    catch (e){
        if (roomDenied(e))
        {
            return null;
        }
        throw e;
    }
    guest.snapshot(at, length, bytes);
    return { bytes, borrowed: false };
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { NoRoom } from '@bottlify/cellar';

/** Room a read waits on, which has nowhere else to go (Cellar's urgent room). */
export const URGENT = Object.freeze({ urgent: true });

/**
 * Bytes a read waits on, put in the run's cache as room that must be had
 * (`put`, asked with `URGENT`). Where the cache cannot hold them they are
 * lost: thrown, naming `what` and Cellar's reason, so the read waiting on them
 * fails saying so - never held beside the cache.
 *
 * @param {() => boolean} put @param {string} what  what was not kept
 */
export function keptForRead(put, what){
    let kept;
    try
    {
        kept = put();
    }
    catch (e){
        throw notKept(e, what);
    }
    if (!kept)
    {
        throw notKept(null, what);
    }
}

/**
 * The failure of a read whose bytes (`what`) the run's cache did not keep in
 * room that must be had: its refusal (`NoRoom`), what it says of who holds the room, or, with
 * none (null), their room taken back before they were written. Any other
 * error is answered as it is.
 *
 * @param {unknown} refusal @param {string} what
 * @returns {unknown}
 */
export function notKept(refusal, what){
    if (refusal === null)
    {
        return new Error(`${what} not kept for the read waiting on it: its room was taken back`
            + ' before it was written');
    }
    return refusal instanceof NoRoom ? new Error(`${what} not kept for the read waiting on it:`
        + ` the run's cache has no room (${refusal.message})`, { cause: refusal }) : refusal;
}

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
    try
    {
        if (put())
        {
            return;
        }
    }
    catch (e){
        if (!(e instanceof NoRoom))
        {
            throw e;
        }
        throw new Error(`${what} not kept for the read waiting on it: the run's cache has no`
            + ` room (${e.reason})`, { cause: e });
    }
    throw new Error(`${what} not kept for the read waiting on it: its room was taken back`
        + ' before it was written');
}

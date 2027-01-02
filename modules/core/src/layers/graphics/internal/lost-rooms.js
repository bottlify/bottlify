/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Calls lost where a device plays what another recorded: the run's cache had no room for what one
 * needed, or the device failed in it. The program has gone on by then, so nobody can be refused:
 * the one call, or the one record of a ring's run, is not made, those after it are, and the player
 * tells it once as a loss. A device that draws on the program's own thread is refused, or fails,
 * as before.
 */

import { roomDenied } from '../../../system/byte-range.js';

const LOST = { playing: 0, calls: 0, first: '' };

/** Whether the run's cache or its memory refused room, by whichever of its errors. @param {any} e */
export const refusedRoom = e=>e?.name === 'NoRoom' || roomDenied(e);

/** A played call begins, which `lostCalls` ends. */
export const playedCall = ()=>{
    LOST.playing++;
};

/** What is no one call's: the two sides number objects apart from here on, and every call after
 * it would be made on another's. */
export class Astray extends Error {}

/**
 * The call or record that threw `e` is lost; thrown on where nobody plays, or none after it could be
 * trusted (`Astray`).
 *
 * @param {any} e
 */
export const loseCall = e=>{
    if (LOST.playing === 0 || e instanceof Astray)
    {
        throw e;
    }
    LOST.calls++;
    // Only this side has the stack of one that failed.
    LOST.first ||= String(refusedRoom(e) ? e.message : e?.stack ?? e);
};

/** A played call is over: what was lost in it, once the outermost is, and null for nothing. */
export const lostCalls = ()=>{
    if (--LOST.playing > 0 || LOST.calls === 0)
    {
        return null;
    }
    const { calls, first } = LOST;
    LOST.calls = 0;
    LOST.first = '';
    return `${calls === 1 ? 'a call' : `${calls} calls`} not made: ${first}`;
};

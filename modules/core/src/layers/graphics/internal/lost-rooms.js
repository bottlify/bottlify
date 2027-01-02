/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Calls lost because the run's cache had no room for what they needed, or the renderer refused
 * them, where a device plays what another recorded. The program has gone on by then, so nobody can
 * be refused: the one call, or the one record of a ring's run, is not made, those after it are, and
 * the player tells it once as a loss. A device that draws on the program's own thread is refused
 * as before.
 */

import { roomDenied } from '../../../system/byte-range.js';

const LOST = { playing: 0, calls: 0, first: '' };

/** Whether the run's cache or its memory refused room, by whichever of its errors. @param {any} e */
export const refusedRoom = e=>e?.name === 'NoRoom' || roomDenied(e);

/** One call its renderer cannot carry out, whose state is as before it. */
export class CallRefused extends Error
{
    /** @param {string} why @param {number} answer  what the program is told, where it waits */
    constructor(why, answer){
        super(why);
        this.name = 'CallRefused';
        this.answer = answer;
    }
}
/** Whether a call that threw `e` is lost alone. @param {any} e */
export const losesCall = e=>e instanceof CallRefused || refusedRoom(e);

/** A played call begins, which `lostCalls` ends. */
export const playedCall = ()=>{
    LOST.playing++;
};

/**
 * The call or record that threw `e` is lost; thrown on where it is no refusal, or
 * nobody plays.
 *
 * @param {any} e
 */
export const loseToRoom = e=>{
    if (LOST.playing === 0 || !losesCall(e))
    {
        throw e;
    }
    LOST.calls++;
    LOST.first ||= String(e.message);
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

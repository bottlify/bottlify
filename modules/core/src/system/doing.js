/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the process's own executor is at, said as it changes from one to another: the event loop
 * past its turns, a thread's own code (its id), a host call of that thread (its trap's number),
 * another executor's ask (that one's index), making code, choosing who runs, asleep, a bundle's
 * bytes checked and placed as they come. What the loop does beside these is told as the loop.
 */
export const Doing = Object.freeze({ LOOP: 0, GUEST: 1, CALL: 2, ANSWER: 3, FORM: 4, CHOOSE: 5,
    SLEEP: 6, BUNDLE: 7 });
const DOING_BITS = 3;
/** @param {number} kind @param {number} [of] */
export const doingWord = (kind, of = 0)=>kind | of << DOING_BITS;
/** @param {number} word @returns {{ kind: number, of: number }} */
export const doingOf = word=>({ kind: word & (1 << DOING_BITS) - 1, of: word >> DOING_BITS });

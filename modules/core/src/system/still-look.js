/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How a thread that ran its turn out is looked at for whether it only waits for another's write
 * (`roadmap/decisions.md` A392), on every executor alike.
 */

/** Instructions looked at: a loop round a word is a few, and each costs some 3 us, 6 at 64 bits. */
export const STILL_LOOK = 24;
/** The most turns one that computed at the last looks goes unlooked at. */
const STILL_REST = 32;

/** Turns until the next look at one that had gone `rest` unlooked at and computed again: twice as
 * many each time. @param {number} rest */
export const restAfter = rest=>Math.min(STILL_REST, Math.max(1, rest * 2));

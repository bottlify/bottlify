/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Garbage made on purpose, from a file of its own: what `allocation-by-file.fixture.js` has to
 * see booked here. Small enough for the compiler to take it into its caller, where it may.
 *
 * @param {{ made: number[] | null }} into @param {number} value
 */
export function makeOne(into, value){
    into.made = [value, value + 1, value + 2, value + 3];
}

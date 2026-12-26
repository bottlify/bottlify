/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A NaN hunt's record (`layout.nanFirst`), by offset: each event's first
 * instruction and its count, then what an event keeps beside them -- a NaN
 * made: its two operands as f64 and the asking instruction (`addInvalidHelper`);
 * a load or a store: the address in memory; a stack fault: the region, the
 * top it was entered at, and the empty mask and the top it found -- and the
 * order the first events came in.
 */
export const NanRecord = Object.freeze({
    MADE: 0, MADE_A: 8, MADE_C: 16, ASKER: 24, FAULT: 28, RESULT: 36, LOAD: 44, STORE: 56,
    ORDER: 68, FAULT_REGION: 92, FAULT_ENTRY_TOP: 96, FAULT_EMPTY: 100, FAULT_TOP: 104, SIZE: 108,
    /** Past an event's instruction: how often it came, and a load's or a store's address. */
    COUNT: 4, ADDRESS: 8,
    /** By event, where its place in the order is kept. */
    orderOf: /** @type {Record<number, number>} */ ({ 0: 72, 28: 76, 36: 80, 44: 84, 56: 88 }),
});

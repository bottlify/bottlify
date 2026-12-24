/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The entry hash's slots as translated code works them out: the first of an address (`slotOf`)
 * and the one after another (`nextSlot`), the formulas of `runtime/entries.js` emitted.
 */

import { I32 } from './flags.js';
import { HASH_BLOCK, HASH_FACTOR, HASH_NEAR, HASH_WITHIN, hashSlotsOf } from '../runtime/layout.js';

/** @typedef {import('../wasm/encoder.js').Body} Body */

/**
 * The first slot of an address, on the stack.
 *
 * @param {Body} b @param {number} address  a local
 * @param {{ hashShift?: number }} layout
 */
export const firstSlot = (b, address, layout)=>b.localGet(address).i32const(HASH_BLOCK)
    .op(I32.shrU).i32const(HASH_FACTOR | 0).op(I32.mul).i32const(layout.hashShift ?? 16)
    .op(I32.shrU).i32const(~HASH_WITHIN).op(I32.and)
    .localGet(address).i32const(HASH_FACTOR | 0).op(I32.mul).i32const(22).op(I32.shrU)
    .op(I32.or);

/**
 * The slot looked at after the one in `slot`, into it, and the look counted in `looks`, which
 * is 0 as the first slot is left.
 *
 * @param {Body} b @param {number} slot @param {number} looks  locals
 * @param {{ hashShift?: number }} layout
 */
export const stepSlot = (b, slot, looks, layout)=>b.localGet(slot)
    .i32const(1).i32const(HASH_WITHIN + 2)
    .localGet(looks).i32const(1).op(I32.add).localTee(looks).i32const(HASH_NEAR).op(I32.ltU)
    .select().op(I32.add).i32const(hashSlotsOf(layout) - 1).op(I32.and).localSet(slot);

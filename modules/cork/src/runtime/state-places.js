/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * state-places - what translated code finds in an executor's state page by an offset of its
 * own, which no field of the layout says. They are part of every layout's identity with the
 * tables' (`layoutId`): code made for others is never taken.
 */

import { NanRecord } from './nan-record.js';

/**
 * Where a module with `callReturn` keeps the return addresses its wasm calls
 * wait at, in the executor's state page from its start (`layout.regs`), past
 * the interrupt word: a depth, then a stack of addresses. There every load and
 * store of a call and its `ret` holds its address in the instruction; in the
 * tables, a megabyte past guest RAM, arm64 built each in a register first:
 * 4 % of what Crysis's rendering code ran. Past the state block,
 * so a thread's context does not carry it: no wasm call waits when one is
 * switched.
 */
export const CallStack = Object.freeze({
    DEPTH: 2560,
    // What a returning call left of the budget, for its caller to go on with.
    BUDGET: 2564,
    // How many calls fewer than `LIMIT` this thread's native stack holds, written by
    // its runtime (`callDepth`): read, not compiled in, so a translation is the same
    // on every executor whatever stack its thread has.
    SHORT: 2568,
    // What a region tells the module's guest call beside the parameters it hands on: where the
    // call returns, and its own address where it is sampled. Two parameters more moved all that
    // lie on the stack at every call and every way on from it.
    NEXT: 2572,
    SITE: 2576,
    // In a run that counts, whether a region's `ret` was counted as it left (`countReturn`).
    COUNTED: 2580,
    // The work charged to turns past the instructions they retired (`chargeWork`), all told
    // and wrapping: what its host reads of it is how much it went up by.
    WORK: 2584,
    // One more than `LIMIT` of them: over all that wait, where the host enters more code
    // meanwhile, lies an address no code is at.
    STACK: 2592,
    // A deeper call leaves for the host, which enters its callee with the stack empty: the
    // wasm stack stays bounded, at the most the stack holds, less `SHORT`.
    LIMIT: 256,
});

const OFFSETS = Object.freeze({ kind: 0, res: 4, op1: 8, op2: 12, cin: 16 });
const WIDE_OFFSETS = Object.freeze({ kind: 0, res: 8, op1: 16, op2: 24, cin: 4 });

/**
 * Where a state block keeps the record's fields, by width: the 32-bit one's
 * five dwords in `FlagLocals` order (kind, result, operands, carry in); long
 * mode's kind and carry in as dwords, then the result and the operands as
 * quadwords, each at its own alignment.
 *
 * @param {{ bits?: 32 | 64 }} layout
 */
export const recordOffsets = layout=>(layout.bits === 64 ? WIDE_OFFSETS : OFFSETS);

/**
 * The indirect calls' profile (`layout.callProfile`): whether it is asked for, how many calls were
 * counted, and the pairs of the calls kept, of eight bytes each.
 */
export const CallProfile = Object.freeze({ ASKED: 0, COUNT: 4, SITE: 8, TARGET: 12 });

/**
 * Where in the state page a block's mark is stored (`blockMark`): short of `nanFirst` and in no
 * field, past the 32-bit state block, in the 64-bit one's unused tail.
 */
export const BLOCK_MARK_AT = 1020;

/**
 * Where in the state page a number goes to a function of `Math` and its answer comes back
 * (`addSlotted`): short of `runTop`, the page's last word. No region reads it, so it is in no
 * identity.
 */
export const MATH_SLOT_AT = 4080;

/** What translated code finds there, for the identity. */
export const STATE_PLACES = Object.freeze({ callStack: CallStack, callProfile: CallProfile,
    BLOCK_MARK_AT, record: OFFSETS,
    wideRecord: WIDE_OFFSETS, nanRecord: NanRecord });

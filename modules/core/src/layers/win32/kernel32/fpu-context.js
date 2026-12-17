/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The floating-point groups of a 32-bit CONTEXT: CONTEXT_FLOATING_POINT's
 * FLOATING_SAVE_AREA and CONTEXT_EXTENDED_REGISTERS' 512 bytes, laid into the
 * record from the processor's images of a thread's x87 and SSE state and
 * taken out of it again (the images are the cpu layer's, `fpu-image.js`).
 *
 * Every path a context travels goes through here - GetThreadContext,
 * SetThreadContext, the record an exception's handler is handed and continues
 * from, NtContinue - because a runtime that suspends a thread to collect its
 * garbage (.NET's) takes the context whole and puts it back whole, and a
 * thread stopped between a call that left its result in ST(0) and the
 * instruction that takes it went on with somebody else's registers wherever
 * one path left the groups out.
 */

import { withGuestBytes } from '../common/guest.js';

/** ContextFlags' floating-point groups (winnt.h). */
export const CONTEXT_FLOATING_POINT = 0x10008;
export const CONTEXT_EXTENDED_REGISTERS = 0x10020;
/** Where the groups are in the record, and how long. */
const FLOAT_SAVE_AT = 0x1c;
const FLOAT_SAVE_BYTES = 112;
const EXTENDED_AT = 0xcc;
const EXTENDED_BYTES = 512;

/**
 * @typedef {{ floatSave?: Uint8Array, extended?: Uint8Array }} FloatImages
 */

/**
 * The processor's side, as win32 is handed it.
 *
 * @typedef {Object} FloatState
 * @property {(context?: any) => Required<FloatImages> | null} images
 *           The images of a stopped thread's context, or of the running
 *           thread with none given; null where there is no state to read.
 * @property {(context: any, images: FloatImages) => boolean} restore
 *           Puts images back into a stopped thread's context, or into the
 *           running thread with null; false where there is nothing to take them.
 */

/**
 * Lays the groups `flags` names into the record at `at`.
 *
 * @param {FloatImages | null} images
 * @param {import('../../../system/port.js').Port} guest @param {number} at @param {number} flags
 */
export function writeFloatGroups(images, guest, at, flags){
    if ((flags & CONTEXT_FLOATING_POINT) === CONTEXT_FLOATING_POINT && images?.floatSave)
    {
        guest.setBytes(at + FLOAT_SAVE_AT, images.floatSave.subarray(0, FLOAT_SAVE_BYTES));
    }
    if ((flags & CONTEXT_EXTENDED_REGISTERS) === CONTEXT_EXTENDED_REGISTERS && images?.extended)
    {
        guest.setBytes(at + EXTENDED_AT, images.extended);
    }
}

/**
 * Prefer extended registers to FLOATING_SAVE_AREA. Reuse the dispatch
 * image until resume, even if a handler replaced its contents.
 * @param {import('../../../system/port.js').Port} guest
 * @param {number} at @param {number} flags @param {FloatImages | null} [images]
 * @returns {FloatImages | null}
 */
export function floatGroupsOf(guest, at, flags, images){
    if ((flags & CONTEXT_EXTENDED_REGISTERS) === CONTEXT_EXTENDED_REGISTERS)
    {
        const extended = images?.extended ?? new Uint8Array(EXTENDED_BYTES);
        guest.snapshot(at + EXTENDED_AT, EXTENDED_BYTES, extended);
        return { extended };
    }
    if ((flags & CONTEXT_FLOATING_POINT) === CONTEXT_FLOATING_POINT)
    {
        const floatSave = images?.floatSave ?? new Uint8Array(FLOAT_SAVE_BYTES);
        guest.snapshot(at + FLOAT_SAVE_AT, FLOAT_SAVE_BYTES, floatSave);
        return { floatSave };
    }
    return null;
}

/**
 * Restore synchronously from the selected group. Only a disjoint image needs
 * a temporary placement for the processor's contiguous register interface.
 * @param {import('../common/guest.js').Guest} guest
 * @param {number} at @param {number} flags
 * @param {FloatState | null | undefined} state @param {any} context
 */
export function restoreFloatGroups(guest, at, flags, state, context){
    if ((flags & CONTEXT_EXTENDED_REGISTERS) === CONTEXT_EXTENDED_REGISTERS)
    {
        return !!state && withGuestBytes(guest, at + EXTENDED_AT, EXTENDED_BYTES,
            extended=>state.restore(context, { extended }));
    }
    if ((flags & CONTEXT_FLOATING_POINT) === CONTEXT_FLOATING_POINT)
    {
        return !!state && withGuestBytes(guest, at + FLOAT_SAVE_AT, FLOAT_SAVE_BYTES,
            floatSave=>state.restore(context, { floatSave }));
    }
    return true;
}

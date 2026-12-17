/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * VARIANT as oaidl.h declares it, and PROPVARIANT as propidlbase.h does: the
 * type and three reserved words, then the value - a scalar (`value`, eight
 * bytes), a pointer, a counted vector (a BLOB, a CA*) whose elements' pointer
 * follows its count, or a record's two pointers, the largest of them. One
 * declaration for every library that reads or answers one.
 */

import { verifyGuestRange } from '../../../system/port.js';
import { struct, union } from '../../../system/layout.js';

export const VARIANT = struct([['vt', 'u16'], [null, 'u16', 3],
    [null, union([['value', 'u64'], [['cElems', 'u32'], ['pElems', 'ptr']],
        [['pvRecord', 'ptr'], ['pRecInfo', 'ptr']]])]]);

/**
 * Write the whole variant from scalar bits already read, including the second
 * pointer slot used only by records in a wide process. Validate before
 * releasing a previous value or touching a prefix of the result.
 *
 * @param {import('../../../system/port.js').Port} guest @param {number} at
 * @param {number} vt @param {number | bigint} bits @param {(at: number) => void} [clear]
 */
export function setScalarVariant(guest, at, vt, bits, clear){
    const layout = VARIANT.at(guest.pointerSize);
    verifyGuestRange(guest, at, layout.SIZE, 'write');
    clear?.(at);
    guest.set64(at, vt & 0xffff);
    guest.set64(at + layout.value, bits);
    if (layout.SIZE > layout.value + 8)
    {
        guest.fill(at + layout.value + 8, 0, layout.SIZE - layout.value - 8);
    }
}

/** EXCEPINFO as oaidl.h declares it: its three BSTRs and two pointers at the process's width. */
export const EXCEPINFO = struct([['wCode', 'u16'], ['wReserved', 'u16'], ['bstrSource', 'ptr'],
    ['bstrDescription', 'ptr'], ['bstrHelpFile', 'ptr'], ['dwHelpContext', 'u32'],
    ['pvReserved', 'ptr'], ['pfnDeferredFillIn', 'ptr'], ['scode', 'i32']]);

/** DISPPARAMS as oaidl.h declares it: the arguments' VARIANTs, last first, and the named ones. */
export const DISPPARAMS = struct([['rgvarg', 'ptr'], ['rgdispidNamedArgs', 'ptr'],
    ['cArgs', 'u32'], ['cNamedArgs', 'u32']]);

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

import { struct, union } from '../../../system/layout.js';

export const VARIANT = struct([['vt', 'u16'], [null, 'u16', 3],
    [null, union([['value', 'u64'], [['cElems', 'u32'], ['pElems', 'ptr']],
        [['pvRecord', 'ptr'], ['pRecInfo', 'ptr']]])]]);

/** EXCEPINFO as oaidl.h declares it: its three BSTRs and two pointers at the process's width. */
export const EXCEPINFO = struct([['wCode', 'u16'], ['wReserved', 'u16'], ['bstrSource', 'ptr'],
    ['bstrDescription', 'ptr'], ['bstrHelpFile', 'ptr'], ['dwHelpContext', 'u32'],
    ['pvReserved', 'ptr'], ['pfnDeferredFillIn', 'ptr'], ['scode', 'i32']]);

/** DISPPARAMS as oaidl.h declares it: the arguments' VARIANTs, last first, and the named ones. */
export const DISPPARAMS = struct([['rgvarg', 'ptr'], ['rgdispidNamedArgs', 'ptr'],
    ['cArgs', 'u32'], ['cNamedArgs', 'u32']]);

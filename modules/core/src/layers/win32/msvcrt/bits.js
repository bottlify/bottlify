/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * bits.js - the C runtime's small functions of a number's bits, a byte and a run of
 * bytes, all guest code (`inguest-bits.js`), under every name they are exported by.
 */

import { signed } from '../../../system/signature.js';
import { guestEntry } from './guest-code.js';
import * as inGuest from './inguest-bits.js';
import { COMPILED } from './inguest-bits.calls.js';

/** The ones msvcrt.dll has, and those the runtimes of Visual C++'s own brought. */
const FIRST = /** @type {const} */ (['_rotl', '_rotr', '_memccpy', '_strset', '_strnset',
    '_wcsset', '_wcsnset', '__isascii', '__toascii', '__iscsym', '__iscsymf']);
const FIRST_64 = /** @type {const} */ (['_rotl64', '_rotr64', '_abs64']);
const LATER = /** @type {const} */ (['_byteswap_ushort', '_byteswap_ulong']);

/**
 * @typedef {{ guest: import('../common/guest.js').Guest,
 *     setRegisters?: (values: Record<string, number>) => void }} BitHost
 */

/** @param {readonly (keyof typeof COMPILED)[]} names @param {BitHost} host */
const entries = (names, host)=>Object.fromEntries(names.map(name=>
    [name, guestEntry(inGuest[name], COMPILED[name], host)]));

/** msvcrt.dll's, which every later runtime has too. @param {BitHost} host */
export function createBitFunctions(host){
    /** @type {Record<string, any>} */
    const table = { ...entries(FIRST, host), ...entries(FIRST_64, host) };
    table._lrotl = signed('unsigned long _lrotl(unsigned long value, int shift)', table._rotl);
    table._lrotr = signed('unsigned long _lrotr(unsigned long value, int shift)', table._rotr);
    return table;
}

/** What Visual C++'s own runtimes have beside those. @param {BitHost} host */
export const createByteSwaps = host=>entries([...LATER, '_byteswap_uint64'], host);

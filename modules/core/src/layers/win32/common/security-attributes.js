/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * SECURITY_ATTRIBUTES as a process of either width lays it out: nLength, a
 * DWORD; lpSecurityDescriptor, a pointer; bInheritHandle, a BOOL. At 64 bits
 * the pointer is eight bytes and aligned to eight, so the descriptor is at 8
 * and the flag at 16, where at 32 bits they are at 4 and 8. Read at the
 * 32-bit offsets, a 64-bit process's flag was the descriptor's low dword -
 * zero when it names none - and no handle it made was inherited by its
 * children.
 */

import { read, struct } from '../../../system/layout.js';

export const SECURITY_ATTRIBUTES = struct([['nLength', 'u32'], ['lpSecurityDescriptor', 'ptr'],
    ['bInheritHandle', 'u32']]);

/**
 * @typedef {Object} SecurityAttributes
 * @property {number} descriptor  lpSecurityDescriptor, 0 for none.
 * @property {boolean} inherit    bInheritHandle.
 */

/**
 * The structure at `at`, read whole; null where `at` is null.
 *
 * @param {import('../../../system/port.js').Port} port
 * @param {number} at  The address, whole.
 * @param {number} [pointerSize]  4 or 8; 4 by default.
 * @returns {SecurityAttributes | null}
 */
export function readSecurityAttributes(port, at, pointerSize = 4){
    if (at === 0)
    {
        return null;
    }
    const A = SECURITY_ATTRIBUTES.at(pointerSize);
    return { descriptor: Number(read(port, at, A, 'lpSecurityDescriptor')),
        inherit: port.u32(at + A.bInheritHandle) !== 0 };
}

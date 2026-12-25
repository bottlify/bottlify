/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An address as the engine holds it: one below 4 GiB unsigned, whatever sign a
 * dword gave it, and one past 4 GiB - a 64-bit program's image at its own base
 * there - as it is, where `>>> 0` would leave its low dword, another address. One that is so
 * already is handed on itself: made again, an address past 1 GiB is an object each time.
 *
 * @param {number} address
 */
export const wholeAddress = address=>(address > 0 ? address : address >>> 0);

/**
 * The low dword of a pointer-sized integer the bridge hands whole, unsigned: a handle or a
 * cookie of ours in it, which is a dword whatever the program left above.
 *
 * @param {number | bigint} value
 */
export const lowDword = value=>(typeof value === 'bigint' ? Number(BigInt.asUintN(32, value))
    : value >>> 0);

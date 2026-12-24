/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The bytes a store of the engine's own takes of a bottle of `ram` bytes for its whole life: a
 * power of two, a sixty-fourth of it at most, `most` in a large one. A page the engine holds is
 * one the program has not, written or not, so what is a trifle of 1 GiB is not one of 256 MiB.
 *
 * @param {number} ram @param {number} most  a power of two @param {number} [least]  one too
 */
export const ramShare = (ram, most, least = 2 << 20)=>
    Math.max(least, Math.min(most, 2 ** Math.floor(Math.log2(ram / 64))));

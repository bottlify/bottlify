/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** flag-bits - the arithmetic flags and the direction flag by their bits in EFLAGS. */

// The six arithmetic flags, DF, and the reads a condition code makes.
export const CF = 1;
export const PF = 1 << 2;
export const AF = 1 << 4;
export const ZF = 1 << 6;
export const SF = 1 << 7;
export const DF = 1 << 10;
export const OF = 1 << 11;
export const ARITH_FLAGS = CF | PF | AF | ZF | SF | OF;

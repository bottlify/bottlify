/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The libraries Windows has for 32-bit programs alone: a 64-bit one finds none in system32.
 * Direct3D 8 was dropped for 64-bit programs (learn.microsoft.com, "64-bit programming for
 * game developers", its deprecated APIs), and every d3d8.dll Windows 10 and 11 ship is x86.
 *
 * @type {ReadonlySet<string>}  by lower-case file name
 */
export const LIBRARIES_32 = new Set(['d3d8.dll']);

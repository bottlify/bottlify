/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How much of a range of the program's memory a played device was handed (`remote/in-place.js`).
 * What it was not may be out on the disk, or there and written since the call it plays.
 */
export const HANDED = Object.freeze({ NONE: 0, PART: 1, ALL: 2 });

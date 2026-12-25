/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

const MIB = 1 << 20;
/** What a bottle of 1 GiB and more sets aside for each. */
export const RESERVED_MOST = 16 * MIB;
const LEAST = 4 * MIB;
/** One part in this many of the bottle's RAM. */
const SHARE = 64;

/**
 * The bytes a part of the engine sets aside in the run's memory for its life, a power of two: the
 * graphics' stash (`placeLending`), the sound's arena (`outputMemory`). Pages placed are the
 * bottle's whether they are written or not, so it is a share of it. Neither refuses what is more:
 * a copy waits for its reader, a sound plays through the queue.
 *
 * @param {{ hot: number }} run
 */
export const reservedOf = ({ hot })=>Math.min(RESERVED_MOST,
    Math.max(LEAST, 2 ** Math.floor(Math.log2(hot / SHARE))));

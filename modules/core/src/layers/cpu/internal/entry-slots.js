/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The slots a bottle of 1 GiB and more has: the fullest of three games had 89,137 entries. */
const MOST = 1 << 19;
const LEAST = 1 << 18;
/** One slot of 12 bytes for as many bytes of the bottle's RAM. */
const RAM_A_SLOT = 2048;

/**
 * The slots of the hash of entries into translated code, a power of two by the bottle's RAM.
 * Every executor of every process has a hash, 6 MiB of it at the most. It cannot grow:
 * translated code has its slots' places in it. Entries past three quarters of the slots are
 * reached through the host, slowly, and the journal says so once (`onHashFull`).
 *
 * @param {{ hot: number }} run
 */
export const entrySlotsOf = ({ hot })=>Math.min(MOST,
    Math.max(LEAST, 2 ** Math.floor(Math.log2(hot / RAM_A_SLOT))));

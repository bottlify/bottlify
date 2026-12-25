/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The slots a bottle of 1 GiB and more has, cork's own number, and those of a smaller one. */
const WHOLE = 1 << 20;
const HALF = 1 << 19;

/**
 * The slots of the hash of entries into translated code, by the bottle's RAM. Every executor of
 * every process has a hash, 12 bytes a slot, whatever it runs: 12 MiB each was a tenth of a
 * bottle of 256 MiB for a process with one more executor. It cannot grow: translated code has
 * its slots' places in it. Entries past three quarters of the slots are reached through the
 * host, slowly, and a run's report says so (`describeEntryHash`).
 *
 * @param {{ hot: number }} run
 */
export const entrySlotsOf = ({ hot })=>(hot < 2 ** 30 ? HALF : WHOLE);

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interpreter in Rust (`emit-rust/run.rs`) in the place of `interp-builds.js`, for the suites
 * its gate runs over it (`interp-rust.itest.js`): outside the product until it runs all that the
 * one in C does (`roadmap/cork-rust.md`).
 */

// Long mode's is one, over a space past 4 GiB or not.
const long = ()=>import('../interp-run64.bytes.js');

export const BUILDS = {
    '32': ()=>import('../interp-run.bytes.js'), '64': long, space: long,
    '32m64': ()=>import('../interp-run-m64.bytes.js'),
    spaceM64: ()=>import('../interp-run64-m64.bytes.js'),
};

/** Instructions it keeps read, and the most a record takes. */
const RECORDS = 1 << 14;
const RECORD_BYTES = 48;
const DATA_BYTES = 32 << 10;
const STACK_BYTES = 16 << 10;

export const OWN_BYTES = RECORDS * RECORD_BYTES + DATA_BYTES + STACK_BYTES + 64;

/** @param {number} own */
export const placesOf = own=>{
    const data = Math.ceil(own / 64) * 64;
    const stack = data + DATA_BYTES + STACK_BYTES;
    return { data, stack, records: stack, count: RECORDS };
};

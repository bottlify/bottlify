/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interpreter's modules, and where an instance of one keeps what is its own: apart from
 * `interp-wasm.js`, which hands any of them the machine, so that the gate runs the same tier over
 * the one in C (`testing/c-builds.js`).
 */

// Long mode's is one, over a space past 4 GiB or not.
const long = ()=>import('./interp-run64.bytes.js');

/** The builds, by name, each in a file of its own: a process runs one of them. */
export const BUILDS = {
    '32': ()=>import('./interp-run.bytes.js'), '64': long, space: long,
    // A memory64's (wasm64): its places i64.
    '32m64': ()=>import('./interp-run-m64.bytes.js'),
    spaceM64: ()=>import('./interp-run64-m64.bytes.js'),
};

/** The instructions an instance keeps read, a power of two of them: always, and where it is lent
 * room for more (`useRecords`), as what it interprets does not fit. And the most one takes. */
const RECORDS = 1 << 14;
export const MANY_RECORDS = 1 << 16;
/** And where it has room for the most always (`manyRead`): what a slow game interprets in a frame. */
export const MOST_RECORDS = 1 << 18;
const RECORD_BYTES = 48;
/** And of where in them an address's is: a word for each of twice as many addresses. */
const PLACE_BYTES = 8;
/** Its data and its stack: a build fails past the first. */
const DATA_BYTES = 32 << 10;
const STACK_BYTES = 16 << 10;

/** @param {number} count */
const recordsBytes = count=>(count + 2) * RECORD_BYTES + count * PLACE_BYTES;
export const MANY_RECORDS_BYTES = recordsBytes(MANY_RECORDS);
/** Its bytes, past the rest of the tier's. */
export const MOST_RECORDS_BYTES = recordsBytes(MOST_RECORDS) + 64;

/** Bytes an instance keeps in the tier's area, past the counts. */
export const OWN_BYTES = recordsBytes(RECORDS) + DATA_BYTES + STACK_BYTES + 64;

/**
 * Where an instance's data begins and its stack ends; where it keeps the instructions it has read,
 * and how many, for a module that does.
 *
 * @param {number} own  its `OWN_BYTES`
 * @returns {{ data: number, stack: number, records?: number, count?: number }}
 */
export const placesOf = own=>{
    const data = Math.ceil(own / 64) * 64;
    const stack = data + DATA_BYTES + STACK_BYTES;
    return { data, stack, records: stack, count: RECORDS };
};

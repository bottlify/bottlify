/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Sample where a slice ended, once per slice. Nearby instructions share
 * one bucket so the table stays small even in a long run.
 */

/** Buckets are 2**this many bytes: 64. */
const BUCKET_SHIFT = 6;

/** Distinct buckets kept before a new one is refused and counted instead. */
export const BUCKET_CAP = 16384;

/** The process adds each credit where the log keeper reads it. */
export const SAMPLE_TABLE = { rows: BUCKET_CAP, columns: ['address', 'instructions'],
    counting: ['instructions'] };

/**
 * @typedef {{ samples: number, eip: number, noted: number,
 *     next: Bucket | null, row: number }} Bucket
 */

/** @param {import('@bottlify/cellar').Table} published  A fresh cpu.samples table. */
export function createSampleTable(published){
    published.use(0);
    return {
        published,
        /** @type {Map<number, Bucket>} */
        buckets: new Map(),
        // A feed visits just the hot buckets linked here, in order of arrival.
        /** @type {Bucket | null} */
        first: null,
        /** @type {Bucket | null} */
        last: null,
        slices: 0,
        overflow: 0,
    };
}

/**
 * Credit a slice to the bucket containing its last EIP. A queued bucket
 * either points to its successor or is itself the tail.
 *
 * @param {ReturnType<typeof createSampleTable>} table
 * @param {number} eip
 * @param {number} instructions
 * @param {number} [hot]  the instructions past which a bucket is due
 */
export function creditSample(table, eip, instructions, hot = Infinity){
    table.slices++;
    const key = (eip >>> 0) >>> BUCKET_SHIFT;
    let bucket = table.buckets.get(key);
    const counts = table.published;
    if (!bucket)
    {
        if (table.buckets.size >= BUCKET_CAP)
        {
            table.overflow++;
            return;
        }
        bucket = { samples: 0, eip: 0, noted: -1, next: null, row: table.buckets.size };
        table.buckets.set(key, bucket);
        counts.set(bucket.row, 0, key * (1 << BUCKET_SHIFT));
    }
    bucket.eip = eip >>> 0;
    counts.add(bucket.row, 1, instructions);
    if (++bucket.samples === 1)
    {
        counts.use(table.buckets.size);
    }
    // A whole slice usually crosses the threshold on its own. Only a
    // shorter one at a new address needs the accumulated count.
    if (!bucket.next && bucket !== table.last && bucket.noted !== bucket.eip
        && (instructions >= hot || (hot < Infinity && counts.get(bucket.row, 1) >= hot)))
    {
        if (table.last)
        {
            table.last.next = bucket;
        }
        else
        {
            table.first = bucket;
        }
        table.last = bucket;
    }
}

/**
 * Take one hot address, or -1 when none remain. A queued bucket may
 * have come back to the address the translator already knows.
 *
 * @param {ReturnType<typeof createSampleTable>} table
 */
export function takeDue(table){
    while (table.first)
    {
        const bucket = table.first;
        table.first = bucket.next;
        bucket.next = null;
        if (!table.first)
        {
            table.last = null;
        }
        if (bucket.noted !== bucket.eip)
        {
            bucket.noted = bucket.eip;
            return bucket.eip;
        }
    }
    return -1;
}

/**
 * Report by address so two readings can be compared when ranks change.
 * @param {ReturnType<typeof createSampleTable>} table
 * @param {number} [count]
 */
export function topSamples(table, count = 64){
    return Array.from(table.buckets.values(), bucket=>({
        address: (bucket.eip >>> BUCKET_SHIFT) * (1 << BUCKET_SHIFT),
        instructions: table.published.get(bucket.row, 1),
        samples: bucket.samples,
    })).sort((left, right)=>right.instructions - left.instructions).slice(0, count);
}

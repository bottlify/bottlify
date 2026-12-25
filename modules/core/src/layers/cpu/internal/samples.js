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

/** @typedef {{ samples: number, row: number }} Bucket */

/** @param {import('@bottlify/cellar').Table} published  A fresh cpu.samples table. */
export function createSampleTable(published){
    published.use(0);
    return {
        published,
        /** @type {Map<number, Bucket>} */
        buckets: new Map(),
        slices: 0,
        overflow: 0,
    };
}

/**
 * Credit a slice to the bucket containing its last EIP. For the report alone: a slice's budget
 * ends anywhere, in the middle of a block too, so where it did is no start of a region.
 *
 * @param {ReturnType<typeof createSampleTable>} table
 * @param {number} eip
 * @param {number} instructions
 */
export function creditSample(table, eip, instructions){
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
        bucket = { samples: 0, row: table.buckets.size };
        table.buckets.set(key, bucket);
        counts.set(bucket.row, 0, key * (1 << BUCKET_SHIFT));
    }
    counts.add(bucket.row, 1, instructions);
    if (++bucket.samples === 1)
    {
        counts.use(table.buckets.size);
    }
}

/**
 * Report by address so two readings can be compared when ranks change.
 * @param {ReturnType<typeof createSampleTable>} table
 * @param {number} [count]
 */
export function topSamples(table, count = 64){
    return Array.from(table.buckets, ([key, bucket])=>({
        address: key * (1 << BUCKET_SHIFT),
        instructions: table.published.get(bucket.row, 1),
        samples: bucket.samples,
    })).sort((left, right)=>right.instructions - left.instructions).slice(0, count);
}

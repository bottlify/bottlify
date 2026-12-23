/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { createTableMemory, openTable } from '@bottlify/cellar';
import { BUCKET_CAP, SAMPLE_TABLE, createSampleTable, creditSample, takeDue, topSamples }
    from './samples.js';

const sampleTable = ()=>createSampleTable(openTable(createTableMemory(SAMPLE_TABLE)));

test('the translator and the diagnostics use the count in the published row', ()=>{
    const table = sampleTable();
    creditSample(table, 0x401000, 30, 2000);
    table.published.add(0, 1, 2 ** 32);
    creditSample(table, 0x401004, 70, 2000);
    assert.equal(takeDue(table), 0x401004);
    assert.equal(topSamples(table)[0].instructions, 2 ** 32 + 100);
});

test('the translator takes hot addresses from the buckets without copying them', async()=>{
    const table = sampleTable();
    let offset = 0;
    const made = await bytesPerCall(()=>{
        offset ^= 1;
        creditSample(table, 0x1000 + offset, 32, 1);
        takeDue(table);
    });
    assert.equal(table.buckets.get(0x1000 >>> 6)?.noted, 0x1000 + offset);
    assert.ok(made < 24, `${made} bytes a hot address`);
});

test('a slice at a known EIP credits that EIP\'s bucket', ()=>{
    const table = sampleTable();
    creditSample(table, 0x10a220, 1000);
    creditSample(table, 0x10a220, 500);

    assert.equal(table.slices, 2);
    const [bucket] = topSamples(table, 1);
    assert.equal(bucket.address, 0x10a220 & ~0x3f, 'rounded down to the 64-byte bucket');
    assert.equal(bucket.instructions, 1500);
    assert.equal(bucket.samples, 2);
});

test('two addresses in the same 64-byte span fold into one bucket', ()=>{
    const table = sampleTable();
    creditSample(table, 0x10a220, 100);
    creditSample(table, 0x10a221, 200); // one byte further, same bucket

    assert.equal(table.buckets.size, 1);
    const [bucket] = topSamples(table, 1);
    assert.equal(bucket.instructions, 300);
});

test('addresses in different 64-byte spans stay in separate buckets', ()=>{
    const table = sampleTable();
    creditSample(table, 0x10a220, 100);
    creditSample(table, 0x10a260, 200); // 64 bytes further, a new bucket

    assert.equal(table.buckets.size, 2);
});

test('topSamples ranks the heaviest buckets first, by their own address', ()=>{
    const table = sampleTable();
    creditSample(table, 0x1000, 50);
    creditSample(table, 0x2000, 500);
    creditSample(table, 0x3000, 200);

    const top = topSamples(table, 2);
    assert.equal(top.length, 2);
    assert.equal(top[0].address, 0x2000);
    assert.equal(top[1].address, 0x3000);
});

test('ten thousand slices at their own address leave the table\'s own size bounded', ()=>{
    const table = sampleTable();
    for (let i = 0; i < 10_000; i++)
    {
        creditSample(table, i * 64, 1);
    }

    assert.equal(table.slices, 10_000);
    assert.equal(table.buckets.size, 10_000,
        'under the cap, every distinct address gets its own bucket');
    assert.ok(table.buckets.size <= BUCKET_CAP,
        `the table grew to ${table.buckets.size} buckets, past its own cap of ${BUCKET_CAP}`);
    assert.equal(table.overflow, 0, 'ten thousand distinct addresses do not reach the cap');
});

test('past the cap, a new address is counted as overflow rather than grown into', ()=>{
    const table = sampleTable();
    // Twice the cap's worth of distinct addresses.
    for (let i = 0; i < BUCKET_CAP * 2; i++)
    {
        creditSample(table, i * 64, 1);
    }

    assert.equal(table.slices, BUCKET_CAP * 2);
    assert.equal(table.buckets.size, BUCKET_CAP, 'the table stops growing exactly at its cap');
    assert.equal(table.overflow, BUCKET_CAP,
        'everything past the cap is counted, not silently dropped');
});

test('a table with nothing credited answers no buckets', ()=>{
    const table = sampleTable();
    assert.deepEqual(topSamples(table), []);
    assert.equal(table.slices, 0);
    assert.equal(table.overflow, 0);
});

test('a bucket keeps the exact EIP it was last credited at, for a translator to start from', ()=>{
    const table = sampleTable();
    creditSample(table, 0x10a220, 100);
    creditSample(table, 0x10a225, 200);
    const [bucket] = table.buckets.values();
    assert.equal(bucket.eip, 0x10a225);
    assert.equal(bucket.noted, -1, 'nothing noted yet');
});

test('a bucket past the hot threshold is due once, at the address its last slice ended on',
    ()=>{
        const table = sampleTable();
        creditSample(table, 0x4000, 1500, 2000);
        assert.equal(takeDue(table), -1, 'under the threshold');
        creditSample(table, 0x4004, 600, 2000);
        creditSample(table, 0x4008, 600, 2000);
        assert.equal(takeDue(table), 0x4008, 'once, at the last address');
        creditSample(table, 0x4008, 600, 2000);
        assert.equal(takeDue(table), -1, 'the same address again is nothing new');
        creditSample(table, 0x400c, 600, 2000);
        assert.equal(takeDue(table), 0x400c, 'a new address is due again');
    });

test('a feed looks only at the buckets due, not at every bucket in the table', ()=>{
    const table = sampleTable();
    for (let i = 0; i < 10_000; i++)
    {
        creditSample(table, i * 64, 10, 2000);
    }
    creditSample(table, 0x1000, 5000, 2000);
    assert.equal(table.first, table.last);
    assert.equal(takeDue(table), 0x1000);
    assert.equal(table.first, null);
    assert.equal(table.last, null);
});

test('a feed skips a return to a known EIP and keeps the order of the other buckets', ()=>{
    const table = sampleTable();
    creditSample(table, 0, 1, 1);
    assert.equal(takeDue(table), 0);
    creditSample(table, 1, 1, 1);
    creditSample(table, 0xffffffff, 1, 1);
    creditSample(table, 0, 1, 1);
    creditSample(table, 0x4000, 1, 1);
    creditSample(table, 0x4001, 1, 1);
    assert.equal(takeDue(table), 0xffffffff);
    creditSample(table, 0xfffffffe, 1, 1);
    assert.equal(takeDue(table), 0x4001);
    assert.equal(takeDue(table), 0xfffffffe);
    assert.equal(takeDue(table), -1);
});

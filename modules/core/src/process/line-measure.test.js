/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLineMeasure } from './line-measure.js';
import { NEAR_ROUND_TRIP_MS, READ_AHEAD_BYTES, retryingFetch, windowFor } from './bundle-mount.js';

const MB = 1 << 20;

test('four megabytes over a line of 200 Mbit, 30 ms away, are a near bundle\'s', ()=>{
    const line = createLineMeasure();
    for (let request = 0; request < 3; request++)
    {
        line.tell({ bytes: 4 * MB, firstMs: 30, wholeMs: 30 + 4 * MB / 25_000 });
    }
    assert.equal(line.roundTrip(), 30);
    assert.ok(line.roundTrip() < NEAR_ROUND_TRIP_MS);
    assert.equal(windowFor(line.roundTrip()), READ_AHEAD_BYTES);
});

test('a request\'s round trip ends at its first byte, or with it where its source tells none',
    async()=>{
        const wait = (/** @type {number} */ ms)=>new Promise(resolve=>setTimeout(resolve, ms));
        const events = { emit: ()=>{} };
        const times = (/** @type {boolean} */ told)=>retryingFetch({ events,
            fetch: async(/** @type {number} */ offset, /** @type {any[]} */ places,
                /** @type {any} */ watch)=>{
                if (told)
                {
                    watch.arrived();
                }
                await wait(60);
                watch.signal.throwIfAborted();
                if (told)
                {
                    watch.arrived();
                }
            } })(0, [new Uint8Array(8), 4]);
        const watched = await times(true);
        assert.equal(watched.bytes, 12);
        assert.ok(watched.firstMs < watched.wholeMs / 2,
            `${watched.firstMs} of ${watched.wholeMs}`);
        const silent = await times(false);
        assert.equal(silent.firstMs, silent.wholeMs);
    });

test('the round trip is the shortest of the last eight, one from before them forgotten', ()=>{
    const line = createLineMeasure();
    assert.equal(line.roundTrip(), 0, 'before any request');
    line.tell({ bytes: 1, firstMs: 5, wholeMs: 5 });
    for (let request = 0; request < 7; request++)
    {
        line.tell({ bytes: 1, firstMs: 100 + request, wholeMs: 200 });
    }
    assert.equal(line.roundTrip(), 5);
    line.tell({ bytes: 1, firstMs: 300, wholeMs: 300 });
    assert.equal(line.roundTrip(), 100);
});

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stateBytesOf } from './diagnostics.js';

const SUMMARY = JSON.stringify({ pages: [0x401], reads: [0x401, 0x402], read: [[0, 1]] });

/** A region's record with what the estimate counts, of known sizes. */
const record = (/** @type {any} */ more = {})=>({
    entry: 0x401000, slots: [3, 4], table: 0, facts: 0, entryTop: 0, hash: 'h', ...more,
});

test('a runtime\'s state is weighed by kind from its counts; the bytes it keeps are counted'
    + ' whole', ()=>{
    const plain = record();
    const kept = record({
        sources: [{ start: 0x401000, bytes: new Uint8Array(100) },
            { start: 0x402000, bytes: new Uint8Array(28) }],
        summaryText: SUMMARY,
    });
    const pageBytes = new Map([[0x401, new Uint8Array(4096)]]);
    const figures = stateBytesOf({ regions: new Set([plain, kept]), entries: 10, entryBytes: 640,
        factBytes: 160, remembered: 5, pageBytes });
    // A record 290, a number 14.
    const one = 290 + 2 * 14;
    assert.deepEqual(figures, {
        regions: 160 + 2 * one,
        sources: 2 * 260 + 128,
        summaries: 24 + SUMMARY.length,
        entries: 640 + 10 * 8,
        queue: 5 * 40,
        codePages: 260 + 4096,
        total: 160 + one * 2 + 648 + 24 + SUMMARY.length + 720 + 200 + 4356,
    });
    assert.deepEqual(stateBytesOf({ regions: [], entries: 0, entryBytes: 0, factBytes: 0,
        remembered: 0, pageBytes: new Map() }),
    { regions: 0, sources: 0, summaries: 0, entries: 0, queue: 0, codePages: 0, total: 0 },
    'nothing kept: nothing held, a measure, not a missing one');
});

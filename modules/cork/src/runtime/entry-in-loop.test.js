/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A region whose entry its loops put inside a loop, not at its head, has an entry at its
 * entry all the same: the entry is a way in from outside, as a return into a loop is.
 * Closed with the loop's other blocks, the region had no entry at all and was formed and
 * emitted for nothing (`every block cut`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { formRegion } from '../region.js';
import { emitBatch } from './emit-built.js';
import { ownLayout } from './layout.js';
import { resultsOf } from '../testing/batch-results.fixture.js';

const IMAGE = readFileSync(new URL('../../bench/micro/images/game-x87.bin', import.meta.url));
const BASE = 0x401000;

test('a region entered inside its own loop has an entry at its entry', ()=>{
    const read = (/** @type {number} */ address)=>IMAGE[address - BASE] ?? 0;
    // The game workload's function at 0x4011a0, formed with the code that had not run
    // left out (`unrunStops`) and entered at x87 top 4, as its run forms it.
    const region = formRegion(read, 0x4011a0, { stops: [0x401180, 0x4011ab] });
    const batch = emitBatch([{ region, entryTop: 4 }], ownLayout({ ramSize: 64 << 20 }),
        { simd: true, tailCalls: true, defaultNaNNegative: false },
        { hash: true, trapPort: 0xb077, resume: true, callReturn: true });
    const result = resultsOf(batch)[0];
    assert.ok(result.ok);
    const built = result.region;
    const cut = new Set(built.cut);
    assert.ok(Array.from(built.labels).some((start, i, all)=>
        i % 2 === 0 && start === 0x4011a0 && !cut.has(all[i + 1])));
});

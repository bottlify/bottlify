/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The Rust built for a memory64 (`emit-rust64.wasm`), lying past the first 4 GiB of one: each
 * batch's module and rows are those of the build for a memory of 32-bit addresses.
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { batchesOf } from '../../../tools/lib/two-emitters.mjs';
import { emitFirstBy } from './emit/region.js';
import { PLACE_BYTES } from './emit-rust.js';
import { loadRustEmitter } from './emit-rust-file.js';
import { rustEmitter } from './emit-rust-told.js';
import { emitBatch } from './runtime/emit-built.js';
import { ifRoom } from './testing/memory64.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';
import { memory64 } from './wasm/features.js';

const PAST = 2 ** 32 + 4096, GiB = 2 ** 30;

before(placeTestWorkspace);

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`past 4 GiB of a memory64 it emits what it does in a memory of 32 bits, ${bits} bits`,
        ifRoom(async t=>{
            const pages = Math.ceil((1024 + PLACE_BYTES) / 65536);
            const [narrow, wide] = [rustEmitter(new WebAssembly.Memory({ initial: pages,
                maximum: pages, shared: true }), 1024, await loadRustEmitter()),
            rustEmitter(memory64(5 * GiB, true), PAST, await loadRustEmitter(true))];
            let batches = 0;
            for (const { name, jobs, layout, features, options } of batchesOf(bits,
                { regions: 20, sequences: 60 }))
            {
                batches++;
                const [wanted, got] = [narrow, wide].map(({ emitter })=>{
                    emitFirstBy(emitter);
                    const { module, rows } = emitBatch(jobs(), layout, features, options);
                    emitFirstBy(null);
                    return { module: Buffer.from(module), rows: structuredClone(rows) };
                });
                assert.ok(got.module.equals(wanted.module), name);
                assert.deepEqual(got.rows, wanted.rows, name);
            }
            const taken = [narrow, wide].map(({ told })=>told.taken.regions);
            t.diagnostic(`${batches} batches, ${taken} regions`);
            assert.ok(taken[0] >= 500 && taken[0] === taken[1]);
            assert.deepEqual([...wide.told.why], [...narrow.told.why]);
        }));
}

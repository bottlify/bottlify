/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Core's own guest code by the Rust, its stubs' calls to the host among it: every function under
 * every option set, over the layouts, hosts and jobs, the JavaScript's byte for byte and valid.
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { guestCode } from '../../../tools/lib/guest-code.mjs';
import { batchesOf, compareEmitters } from '../../../tools/lib/two-emitters.mjs';
import { emitBatch } from './runtime/emit-built.js';
import { emitBatch as byRust, left, taken } from './testing/emit-rust.other.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';

before(placeTestWorkspace);

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`core's guest code at ${bits} bits: taken, the same and valid`, async t=>{
        const programs = [];
        for await (const program of guestCode(bits))
        {
            programs.push(program);
        }
        assert.ok(programs.length > 400, `${programs.length} functions`);
        const { regions, taken: own, differ, differences } = compareEmitters(emitBatch, byRust,
            batchesOf(bits, { programs }), { took: taken });
        t.diagnostic(`${own} of ${regions} regions; left: ${[...left()].join('; ')}`);
        assert.equal(differ, 0, differences.join('\n'));
        assert.ok(own > regions * 0.8, `${own} of ${regions}`);
    });
}

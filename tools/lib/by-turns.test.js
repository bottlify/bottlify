/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { launch, median } from './by-turns.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const exe = ()=>`${ROOT}modules/cork/bench/bin/bench-sse.exe`;
const app = { memorySize: 2 ** 30 };

test('two processes run one program by turns, and one that ends too soon is no figure',
    { timeout: 120_000 }, async()=>{
        const arm = { root: ROOT, cork: {} };
        const stretches = { settle: 1, pairs: 4 };
        const ratio = await launch(arm, arm, { exe, args: 'lz 1000', app }, stretches);
        assert.ok(ratio > 0.2 && ratio < 5, String(ratio));
        await assert.rejects(launch(arm, arm, { exe, args: 'lz 3', app }, stretches),
            /ended before its last stretch/);
    });

test('two arms that did other work are no figure', { timeout: 120_000 }, async()=>{
    // On the machine's clock an arm goes to the event loop when time says, not its own count.
    await assert.rejects(launch({ root: ROOT, cork: {} }, { root: ROOT, cork: { clock: 'host' } },
        { exe, args: 'lz 1000', app }, { settle: 1, pairs: 2 }), /did other work/);
});

test('the median of an even count lies between the middle two', ()=>{
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([4, 1, 2, 3]), 2.5);
});

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A settled run makes no garbage: every thread's allocations over the paths of
 * `tools/checks/garbage-run.mjs`, held to the list of sites still to go
 * (`tools/checks/garbage-baseline.json`). A failure names the function and its line.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { baseline, check, partOf } from '../../../tools/checks/check-garbage.mjs';

const REALTIME = process.env.BOTTLIFY_REALTIME === '1';
const ALONE = 'runs alone, where nothing else takes the processor: npm run test:realtime';

// `BOTTLIFY_GARBAGE_PART=2/4`: a part of the scenarios (`npm run test:realtime -w @bottlify/core -- --part 2/4`).
for (const [scenario, listed] of partOf(Object.entries(baseline()),
    process.env.BOTTLIFY_GARBAGE_PART))
{
    test(`a settled step of ${scenario} makes no garbage but what is listed`,
        { skip: REALTIME ? false : ALONE }, async()=>{
            assert.deepEqual((await check(scenario, listed)).found, []);
        });
}

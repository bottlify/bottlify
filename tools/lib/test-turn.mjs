/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A turn of the event loop after each test, loaded into every test file by the runner
 * (`node --import`, test-run.mjs). A file's report leaves its process at such a turn: tests that
 * await nothing, one after another, were not heard of until the last was over, and a file at
 * work for minutes was taken for one that hangs.
 */

import { isMainThread } from 'node:worker_threads';

// A worker a test makes is given the same `--import`: it runs no tests.
if (isMainThread)
{
    const { afterEach } = await import('node:test');
    // Taken now: a test may put a clock of its own in its place.
    const turn = setImmediate;
    afterEach(()=>new Promise(done=>{
        turn(done);
    }));
}

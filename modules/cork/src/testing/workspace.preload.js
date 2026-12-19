/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Loaded before every test (`--import` in the test scripts): a test that emits a
 * region on the main thread needs no run of its own. Workers are left alone, each
 * placing its own through the runtime, as in a run.
 */
import { isMainThread } from 'node:worker_threads';
import { placeTestWorkspace } from './workspace.fixture.js';

if (isMainThread)
{
    await placeTestWorkspace();
}

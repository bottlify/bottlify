/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Loaded before every test of cork and core (`--import` in their test scripts), and by the
 * tools' tests that translate (`import`): a test that emits a region on the main thread
 * needs no run of its own. Workers are left alone, each
 * placing its own through the runtime, as in a run. On every thread an invalid module is a failed
 * test (`valid-modules.js`), and shared memory is refused where a browser refuses it
 * (`browser-bytes.js`).
 */
import { isMainThread } from 'node:worker_threads';
import { refuseSharedBytes } from './browser-bytes.js';
import { watchModules } from './valid-modules.js';
import { placeTestWorkspace } from './workspace.fixture.js';

watchModules();
refuseSharedBytes();

if (isMainThread)
{
    await placeTestWorkspace();
}

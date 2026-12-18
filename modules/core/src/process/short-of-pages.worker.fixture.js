/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread that is not the keeper's, short of pages (`short-of-pages.fixture.js`): it
 * joins the run's memory, takes as the guest's threads take, and says how it ended.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { openMemory } from '@bottlify/cellar';
import { takeShort } from './short-of-pages.fixture.js';

const run = openMemory(workerData.memory);
try
{
    parentPort?.postMessage(await takeShort(run, workerData.what, workerData.frame));
}
finally
{
    run.close();
}

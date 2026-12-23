/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { testPageFile } from '../process/page-file.fixture.js';
import { roomy } from './cache/testing.fixture.js';
import { testRun } from './log/testing.fixture.js';

/**
 * What every layer of a build needs of the run it is in, for a test or a page that assembles
 * the engine with no run of its own (`assembleModules`): its memory, its cache, its page file.
 */
export const runConfig = async()=>({ filesystem: { pageFile: await testPageFile() },
    cache: { reader: roomy.reader }, log: { run: testRun } });

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { testRun } from '../../log/testing.fixture.js';
import { createWindowDirectory } from './directory.js';
import { createWindowManager, windowCells } from './manager.js';

/**
 * A run's windows, as a test that builds user32 alone hands them to it.
 *
 * @param {Omit<Parameters<typeof createWindowDirectory>[0], 'run'>} [options]
 */
export const testDirectory = options=>createWindowDirectory({ ...options, run: testRun });

/** Their manager alone. */
export const testManager = ()=>createWindowManager({ cells: windowCells(testRun) });

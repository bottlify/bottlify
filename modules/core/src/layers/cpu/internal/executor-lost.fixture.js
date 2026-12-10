/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An executor's worker that goes at its first slice asked while it sleeps, as
 * one a crash or the tab's memory takes (`executor-sleep.fixture.js`).
 */

import { breakInSleep } from './executor-sleep.fixture.js';

await breakInSleep(()=>process.exit(7));

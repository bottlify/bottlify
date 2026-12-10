/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An executor's worker that fails at its first slice asked while it sleeps
 * (`executor-sleep.fixture.js`) and stays: its serve throws, it says `failed`
 * and closes its side of the link, as any error in it does.
 */

import { breakInSleep } from './executor-sleep.fixture.js';

await breakInSleep(()=>{
    throw new Error('broken in its sleep');
});

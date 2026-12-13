/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An executor's worker that fails as it first sleeps between slices, nothing asked of it
 * (`executor-sleep.fixture.js`), and stays: its serve throws, it tells why and closes its
 * side of the link, with no slice out for the process to pump the link in.
 */

import { breakAsleep } from './executor-sleep.fixture.js';

await breakAsleep(()=>{
    throw new Error('broken asleep');
});

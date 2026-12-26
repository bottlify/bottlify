/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** translator.worker - a translator that emits by the JavaScript, the Rust asked first (`emitRust`). */

import { emitFirstBy, emitRegion } from '../emit/region.js';
import { FORMING } from './first-forming.js';
import { relinkForming } from './relink-forming.js';
import { createScanJobs } from './scan-job.js';
import { translate } from './translating.js';

await translate({ emitRegion, relinkForming, firstForming: FORMING, scanJobs: createScanJobs,
    first: emitFirstBy, load: ()=>import('../emit-rust-told.js') });

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** translator.worker - a translator that emits by the JavaScript, the Rust asked first (`emitRust`). */

import { emitFirstBy, emitRegion } from '../emit/region.js';
import { translate } from './translating.js';

await translate({ emitRegion, first: emitFirstBy, load: ()=>import('../emit-rust-regions.js') });

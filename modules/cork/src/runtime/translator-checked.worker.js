/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * translator-checked.worker - a translator by the Rust alone that makes each batch by the
 * JavaScript too and tells where the two differ (`checkEmitter`).
 */

import './last-words.js';
import { emitterCheck } from './emitter-check.js';
import { emittingByRust } from './translating-rust.js';
import { translate } from './translating.js';

await translate({ ...emittingByRust(), check: emitterCheck });

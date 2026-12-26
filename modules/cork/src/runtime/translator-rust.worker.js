/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * translator-rust.worker - a translator by the Rust alone (`emitRust: 'alone'`).
 */

import './last-words.js';
import { emittingByRust } from './translating-rust.js';
import { translate } from './translating.js';

await translate(emittingByRust());

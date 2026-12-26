/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Loaded before each test of a pass by the Rust (`tools/run/test-stages.mjs --rust`). */

import { emitByRustHere } from './cork-emitter.js';

emitByRustHere();

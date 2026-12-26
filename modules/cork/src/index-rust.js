/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * index-rust - the engine of a run that emits by the Rust alone (`emitRust: 'alone'`): its
 * translators do, and the threads that run the program load no emitter.
 */

import { engineBy } from './engine.js';

export * from './engine.js';
export { settingProblems } from './runtime/setting-shapes.js';
export const createEngine = engineBy(null);

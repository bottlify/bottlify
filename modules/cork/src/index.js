/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The engine the core's cpu layer loads (`engine.js`), whose thread can emit by the emitter in
 * JavaScript: before a translator is ready, and without one.
 */

import * as emitter from './runtime/emit-built.js';
import { engineBy } from './engine.js';

export * from './engine.js';
// The reference the interpreter in wasm is tested against, and a write trace runs on.
export { decode } from './decode/decoder.js';
export { interpret, blockState, forgetRuns } from './interp.js';
export { interpret64, blockState64 } from './interp64.js';
export { createMachine } from './machine.js';
export { settingProblems } from './runtime/setting-shapes.js';
export { regionModule } from './region-module.js';
export { replaySlice } from './testing/differential.js';
export { snapshot, restore, compare } from './testing/snapshot.js';
export const createEngine = engineBy(emitter);

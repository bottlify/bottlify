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
export { createMachine } from './machine.js';
export { regionModule } from './region-module.js';
export { replaySlice } from './testing/differential.js';
export { snapshot, restore, compare } from './testing/snapshot.js';
export const createEngine = engineBy(emitter);

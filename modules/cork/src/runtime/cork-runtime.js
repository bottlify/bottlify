/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** cork-runtime - a runtime whose own thread can emit, by the emitter in JavaScript. */

import * as emitter from './emit-built.js';
import { createRuntimeBy } from './runtime.js';

export { translatorWorkerUrl } from './runtime.js';

/** @param {Parameters<typeof createRuntimeBy>[1]} env */
export const createCorkRuntime = env=>createRuntimeBy(emitter, env);

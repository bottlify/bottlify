/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The worker the engine runs in. A page creates it as a module worker and
 * talks to it through `createRemoteApp`. The run's first program runs in it: the layers of a
 * process's machine are fetched with it, not a wait for the network later.
 */

import '../system/last-words.js';
import { haveMachine } from '../layers/index.js';
import * as machine from '../layers/machine.js';
import { createApp } from '../app.js';
import { serveEngine } from './serve.js';
import { holdEngineLife } from './engine-life.js';
import { traceOpfsRejections } from './opfs-trace.js';

holdEngineLife(/** @type {any} */ (globalThis).name);
haveMachine(machine);

if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
{
    traceOpfsRejections(globalThis);
}

serveEngine(/** @type {any} */ (globalThis), { createApp, threaded: true });

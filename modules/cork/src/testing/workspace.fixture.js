/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A translation workspace for a thread that translates outside a run - a test, a
 * tool, a benchmark - in a run's memory of its own (`emit/workspace.js`), as a
 * runtime's thread has one in its run's. The interpreter's builds come with it, every
 * one, for a host such a thread makes itself (`createCorkHost`).
 */
import { createMemory } from '@bottlify/cellar';
import { placeWorkspaceIn } from '../emit/workspace.js';
import { loadInterpreter } from '../interp-wasm.js';

/** Places this thread's workspace, where it has none, in a small run made for it. */
export async function placeTestWorkspace(){
    placeWorkspaceIn(await createMemory({ memory: { hot: 16 << 20 } }));
    await loadInterpreter();
}

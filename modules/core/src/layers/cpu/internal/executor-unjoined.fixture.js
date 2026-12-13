/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The executor worker as it is, whose join of the run fails: the run's memory it is
 * handed cannot be read, so Cellar's `joined` rejects and no link is there to say why on.
 *
 * For the gate of an executor that never joined (node's worker_threads only).
 */

Object.defineProperty(WebAssembly.Memory.prototype, 'buffer', { get(){
    throw new Error('no memory to join');
} });
await import('./executor.worker.js');

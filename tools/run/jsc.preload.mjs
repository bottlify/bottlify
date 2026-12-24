/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Bun as node is, for the tests run under it (test-jsc.mjs): without the global `Worker`, which
 * node has not. Where there is one the runtime leaves translating to a worker that a test's one
 * turn never lets load, and the test judged the interpreter alone and was green.
 */

globalThis.Worker = /** @type {any} */ (undefined);

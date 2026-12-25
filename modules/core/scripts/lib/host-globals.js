/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a shipped bundle takes from the host's global object, once: the build puts it in place of
 * every use (esbuild's `inject`). JavaScriptCore keeps no cache for this name of a worker's global
 * object and walks it at each use, and the clock is read by it at every slice. The sources run as
 * they are (the tests, the harness) look it up each time.
 */

export const { performance } = globalThis;

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The translator's thread of a run under Safari's name: a preload is the first thread's alone.
 * Which translator is the engine's to choose, by the run's settings: named in `SAFARI_TRANSLATOR`,
 * as Node gives a worker no parameters of its address.
 */

import './safari-name.preload.mjs';

await import(/** @type {string} */ (process.env.SAFARI_TRANSLATOR));

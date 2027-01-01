/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The code of a page a comparison serves: one build of them all, which
 * `tools/checks/check-compare-pages.mjs` holds to go through. */

import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

/** @param {URL} page */
export const bundlePage = page=>build({ bundle: true, format: 'esm', platform: 'browser',
    write: false, logLevel: 'silent',
    // Asked for by a module's loader where there is no fetch of a file: in node alone.
    external: ['node:fs/promises'], entryPoints: [fileURLToPath(page)] });

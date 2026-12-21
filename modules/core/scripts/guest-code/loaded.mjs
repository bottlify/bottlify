/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Imported for its effect by a test that places guest code with no process
 * made: every `*.calls.js` table loaded at both widths, as `loadGuestCode`
 * loads the one a process runs.
 */

import { readdirSync } from 'node:fs';
import { loadGuestCode } from '../../src/system/guest-code.js';

const SRC = new URL('../../src/', import.meta.url);
await Promise.all(readdirSync(SRC, { recursive: true }).map(String)
    .filter(path=>path.endsWith('.calls.js'))
    .map(path=>import(new URL(path.replaceAll('\\', '/'), SRC).href)));
await Promise.all([loadGuestCode(32), loadGuestCode(64)]);

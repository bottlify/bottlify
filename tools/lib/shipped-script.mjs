/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A source of ours as a shipped bundle has it, for a harness that runs the sources: the
 * diagnostic instruments folded away and each list taken apart by its numbers, as
 * `modules/core/scripts/build.mjs` does. A count of what the sources make is otherwise the
 * instruments' and the handlers' for a good part, which no player pays for.
 */

import { listsByNumber } from '../../modules/core/scripts/lists-by-number.mjs';

/** @param {string} pathname @param {string} code */
export const shippedScript = (pathname, code)=>listsByNumber(
    code.replaceAll('import.meta.BOTTLIFY_DIAGNOSTICS', 'false'), pathname);

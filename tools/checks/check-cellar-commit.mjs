/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails where the tree does not stand with the Cellar it needs (`tools/lib/cellar-commit.mjs`):
 * another commit linked, a linked tree changed, npm's version without the commit, or one that
 * cannot be told, which is not measured and no pass. Tests over another Cellar say nothing
 * of this tree.
 *
 *     node tools/checks/check-cellar-commit.mjs
 */

import { REPO_ROOT, isMain } from '../lib/common.mjs';
import { cellarStanding } from '../lib/cellar-commit.mjs';

if (isMain(import.meta.url))
{
    const { state, line } = cellarStanding({ root: REPO_ROOT });
    console.log(state === 'not measured' ? `not measured: ${line}` : line);
    process.exitCode = state === 'right' ? 0 : 1;
}

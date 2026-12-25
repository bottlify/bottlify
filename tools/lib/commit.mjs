/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** The commit a tree is at, for what is written down from it.
 * @param {string} [at]  the tree, this one by default */
export function commitHere(at = fileURLToPath(new URL('../..', import.meta.url))){
    try
    {
        return execFileSync('git', ['-C', at, 'rev-parse', '--short=9', 'HEAD'],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    }
    catch {
        return 'not recorded';
    }
}

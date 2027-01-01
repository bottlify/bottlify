/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails where a number of Cellar's layouts written down in a module of ours in Rust
 * (`build-rust-bytes.mjs`'s) is not Cellar's own any more (`lib/cellar-numbers.mjs`). The build of
 * such a module refuses it too; this finds it where nobody built: a new Cellar under old bytes.
 *
 *     node tools/checks/check-cellar-numbers.mjs
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PARTS } from '../../modules/core/scripts/build-rust-bytes.mjs';
import { cellarFile, cellarNumbers } from '../lib/cellar-numbers.mjs';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

if (isMain(import.meta.url))
{
    const sources = [...new Set(Object.values(PARTS).map(({ source })=>source))];
    let held = 0;
    const problems = sources.flatMap(source=>{
        const found = cellarNumbers(readFileSync(join(REPO_ROOT, 'modules/core/src', source),
            'utf8'), cellarFile);
        held += found.counted;
        return found.problems.map(problem=>`modules/core/src/${source}: ${problem}`);
    });
    held === 0 && problems.push('no number of Cellar\'s is held to it: nothing was checked');
    problems.forEach(problem=>console.error(`check-cellar-numbers: ${problem}`));
    problems.length === 0 && console.log(`check-cellar-numbers: ${held} numbers in ${
        sources.length} sources are Cellar's`);
    process.exitCode = problems.length === 0 ? 0 : 1;
}

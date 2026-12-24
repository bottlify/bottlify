/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relative, resolve } from 'node:path';
import { closure, moduleAt } from '../checks/loaded-source.mjs';
import { REPO_ROOT } from '../lib/common.mjs';

/** What the gates' and the stand's pages load, a dynamic import of theirs among them. */
const LOADED = ['tools/gates/drawing-device.mjs', 'tools/bench/arm.js', 'tools/bench/stand.js',
    'tools/bench/stand.worker.js', 'modules/core/test/page/boot.js',
    'modules/core/test/page/boot.worker.js'];

for (const entry of LOADED)
{
    // `node:assert` in a fixture kept the whole stand from loading, which no test of Node's shows.
    test(`${entry} loads nothing only Node has`, ()=>{
        const path = resolve(REPO_ROOT, entry);
        const loaded = closure([path, ...moduleAt(path).lazy]);
        assert.deepEqual(loaded.filter(one=>one.builtins.length > 0)
            .map(one=>`${relative(REPO_ROOT, one.path)}: ${one.builtins.join(', ')}`), []);
    });
}

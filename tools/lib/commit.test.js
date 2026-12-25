/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitHere } from './commit.mjs';

test('a tree with no commit says so, never another tree\'s', t=>{
    const folder = mkdtempSync(join(tmpdir(), 'commit-'));
    t.after(()=>rmSync(folder, { recursive: true, force: true }));
    assert.equal(commitHere(folder), 'not recorded');
    assert.match(commitHere(), /^([0-9a-f]{9,}|not recorded)$/);
});

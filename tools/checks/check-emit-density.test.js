/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SLACK, verdict } from './check-emit-density.mjs';

test('a density past the slack fails both ways, one inside it does not', ()=>{
    assert.equal(verdict('32', 30 * (1 + SLACK / 2), 30), null);
    assert.equal(verdict('32', 30 * (1 - SLACK / 2), 30), null);
    assert.match(verdict('32', 30 * (1 + 2 * SLACK), 30) ?? '', /32-bit.*\+0\.40 %.*grew/);
    assert.match(verdict('64', 30 * (1 - 2 * SLACK), 30) ?? '', /-0\.40 %.*--write/);
    assert.match(verdict('64', 30, undefined) ?? '', /no kept density/);
});

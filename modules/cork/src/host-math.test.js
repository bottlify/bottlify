/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('fpatan keeps the sign of a zero over a host whose atan2 loses it, on every tier', ()=>{
    const { status, stdout, stderr } = spawnSync(process.execPath,
        [fileURLToPath(new URL('./testing/host-math.fixture.js', import.meta.url))],
        { encoding: 'utf8' });
    assert.equal(status, 0, stderr);
    assert.equal(stdout, 'every tier\n');
});

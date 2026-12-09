/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sweepLeftProfiles } from './browser.mjs';

test('a launch removes the profiles killed runs left, not one just made or another file', ()=>{
    const home = mkdtempSync(join(tmpdir(), 'sweep-'));
    const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
    Object.assign(process.env, { TEMP: home, TMP: home, TMPDIR: home });
    try
    {
        const left = join(home, 'bottlify-browser-left');
        const fresh = join(home, 'bottlify-browser-fresh');
        const other = join(home, 'other-old');
        for (const dir of [left, fresh, other])
        {
            mkdirSync(join(dir, 'Default'), { recursive: true });
        }
        const hourAgo = new Date(Date.now() - 3_600_000);
        utimesSync(left, hourAgo, hourAgo);
        utimesSync(other, hourAgo, hourAgo);
        sweepLeftProfiles();
        assert.equal(existsSync(left), false);
        assert.equal(existsSync(fresh), true);
        assert.equal(existsSync(other), true);
    }
    finally
    {
        for (const [key, value] of Object.entries(saved))
        {
            if (value === undefined)
            {
                delete process.env[key];
            }
            else
            {
                process.env[key] = value;
            }
        }
        rmSync(home, { recursive: true, force: true });
    }
});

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
import { asksHardware, describeAdapter, firstAdapter, sweepLeftProfiles } from './browser.mjs';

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

const card = { vendor: 'nvidia', architecture: 'lovelace', description: '' };

test('an adapter that comes late is waited for, one that never comes is null in time', async()=>{
    let asks = 0;
    assert.equal(await firstAdapter(async()=>(++asks < 4 ? null : card)), card);
    assert.equal(asks, 4);
    assert.equal(await firstAdapter(async()=>null, 60), null);
});

test('a run on a software adapter, or on none, does not read as one on a card', ()=>{
    assert.equal(describeAdapter(card), 'gpu adapter: nvidia lovelace');
    assert.match(describeAdapter({ vendor: 'google', architecture: 'swiftshader',
        description: '' }), /google swiftshader \(software, no card\)/);
    assert.match(describeAdapter(null), /none in 10 s/);
});

test('a card is asked for by name, and another word is refused', ()=>{
    assert.equal(asksHardware(['node', 'gate.mjs']), false);
    assert.equal(asksHardware(['node', 'gate.mjs', '--adapter', 'hardware']), true);
    assert.throws(()=>asksHardware(['--adapter', 'nvidia']), /--adapter nvidia: only hardware/);
    assert.throws(()=>asksHardware(['--adapter']), /only hardware/);
});

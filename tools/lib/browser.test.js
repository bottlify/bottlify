/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync,
    writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asksHardware, describeAdapter, findBrowser, firstAdapter, sweepLeftProfiles }
    from './browser.mjs';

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

test('a headless shell is taken only where no whole browser is, a link to one too', t=>{
    const home = mkdtempSync(join(tmpdir(), 'browsers-'));
    t.after(()=>rmSync(home, { recursive: true, force: true }));
    const said = t.mock.method(console, 'error', ()=>{});
    let [shell, link, whole, other] = ['chrome-headless-shell', 'linked', 'chrome', 'edge']
        .map(name=>join(home, name));
    [shell, whole, other].forEach(path=>writeFileSync(path, ''));
    if (process.platform === 'win32')
    {
        // A link takes a right there that a test has not.
        writeFileSync(link += '-headless-shell', '');
    }
    else
    {
        symlinkSync(shell, link);
    }
    const none = join(home, 'none');
    const find = (/** @type {string[]} */ named, /** @type {string[]} */ installed, own = '')=>
        findBrowser({ named, installed, own: ()=>own });
    assert.equal(find([other], [whole]), other, 'the one named');
    assert.equal(find([none], [none, whole]), whole, 'the first there is');
    assert.equal(find([], [link, none], whole), whole, 'Playwright\'s last, no shell before it');
    assert.equal(said.mock.callCount(), 0);
    assert.equal(find([shell], [whole]), whole);
    assert.equal(find([link], [whole]), whole);
    assert.match(String(said.mock.calls[1].arguments[0]),
        /linked.* is a headless shell.*chrome instead/);
    assert.equal(find([shell], [none]), shell, 'better than none, and said');
    assert.match(String(said.mock.calls[2].arguments[0]), /no whole browser is here/);
    assert.throws(()=>find([none], [none]), /No Chromium-based browser found/);
});

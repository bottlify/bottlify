/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread that looks at a word over and over, above the one that is to write it
 * (`test/fixtures/src/spins.c`): it gives its turn to that one (`roadmap/decisions.md` A365), as
 * the two would run at once on Windows' second processor. Told by turns and boosts, not by time:
 * without the rule the writer runs once in the four seconds a passed over thread stands.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

const LOOKS = { p: 'plainly', a: 'with PAUSE', i: 'through a pointer', x: 'by a cmpxchg',
    b: 'in several blocks', t: 'two threads of them' };

/** @param {string} name @param {string} how @param {number} [cores] */
async function run(name, how, cores = 1){
    const app = await createApp({ executable: new Uint8Array(await readFile(
        new URL(`../test/fixtures/${name}.exe`, import.meta.url))),
    imagePath: 'C:\\spins.exe', commandLine: `C:\\spins.exe ${how}`, cpu: { cores } });
    try
    {
        const code = await app.run({ timeoutMs: 60_000 }) >>> 0;
        const { metrics } = (await app.debug.tables()).find(
            (/** @type {any} */ table)=>table.name === 'kernel');
        return { code, turns: metrics.turns, boosts: metrics.boosts, aside: metrics.stoodAside };
    }
    finally
    {
        await app.dispose();
    }
}

for (const name of ['spins', 'spins64'])
{
    const bits = name === 'spins' ? 32 : 64;
    for (const [how, said] of Object.entries(LOOKS))
    {
        test(`a thread that waits for a word ${said} lets the writer below it run, ${bits} bits`,
            { timeout: 60_000 }, async()=>{
                const { code, turns, boosts, aside } = await run(name, how);
                assert.equal(code, 0);
                assert.equal(boosts, 0, 'the writer was raised as one passed over');
                assert.ok(aside > 0 && turns < 2000, `${turns} turns, ${aside} given`);
            });
    }

    test(`one that computes gives none to the thread below it, ${bits} bits`,
        { timeout: 60_000 }, async()=>{
            const { code, aside } = await run(name, 'c');
            // What it computed, and the word not written yet as it ended.
            assert.equal(code, 0x10007);
            assert.equal(aside, 0);
        });

    test(`nor does one that reads the time as it looks, ${bits} bits`,
        { timeout: 60_000 }, async()=>{
            const { code, aside } = await run(name, 'r');
            assert.equal(code, 0);
            assert.equal(aside, 0);
        });

    // Both on the second executor alone, as a game's main thread that lives there and a helper.
    for (const [how, said, turnsMost] of /** @type {[string, string, number][]} */ ([
        ['m', 'lets the writer below it run', 2000],
        ['k', 'hands its word over at each turn, and is handed it back', 6000]]))
    {
        test(`a thread that waits on the second executor ${said}, ${bits} bits`,
            { timeout: 60_000 }, async()=>{
                const { code, turns, boosts, aside } = await run(name, how, 2);
                assert.equal(code, 0);
                assert.equal(boosts, 0, 'one was raised as one passed over');
                assert.ok(aside > 0 && turns < turnsMost, `${turns} turns, ${aside} given`);
            });
    }

    test(`with two executors both run, ${bits} bits`, { timeout: 60_000 }, async()=>{
        const { code, boosts } = await run(name, 'p', 2);
        assert.deepEqual([code, boosts], [0, 0]);
    });
}

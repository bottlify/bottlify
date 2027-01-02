/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Two threads that open files of one archive with nothing guarding the state
 * they share but the lock on its file (`test/fixtures/src/archive.c`). The
 * program is wrong by itself, and right nearly always on Windows, where a
 * lookup is microseconds and gives up nothing: a read of bytes that are here
 * keeps its thread's turn, and a lock let go of and taken again is the running
 * thread's though another waits for it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';
import { fixedPastFourGiB } from './fixed-base.fixture.js';

const ENTRIES = 512;
const DATA = 16384;
const RECORD = 64;

const archive = new Uint8Array(ENTRIES * (DATA + RECORD));
for (let entry = 0; entry < ENTRIES; entry++)
{
    new DataView(archive.buffer).setUint32(ENTRIES * DATA + entry * RECORD, entry, true);
}

/** archive64.exe with its image, and so its locks, past 4 GiB. */
const HIGH = 'archive64-high';

/** @param {string} name @param {string} arguments_ @param {number} cores */
async function measured(name, arguments_, cores){
    const high = name === HIGH;
    const bytes = new Uint8Array(await readFile(new URL(
        `../test/fixtures/${high ? 'archive64' : name}.exe`, import.meta.url)));
    const app = await createApp({
        executable: high ? fixedPastFourGiB(bytes) : bytes,
        commandLine: `${name}.exe |${arguments_}`,
        files: [{ path: 'C:\\Game\\archive.iwd', bytes: archive.slice() }],
        cpu: { cores },
        windows: 'win7',
    });
    let text = '';
    app.on('output', (/** @type {any} */ said)=>{
        text += said.text;
    });
    try
    {
        assert.equal(await app.run({ maxTurns: Number.MAX_SAFE_INTEGER, timeoutMs: 60_000 }), 0);
    }
    finally
    {
        await app.dispose();
    }
    return Object.fromEntries(text.trim().split('\n').map(line=>{
        const [what, value] = line.split(' ');
        return [what, Number(value)];
    }));
}

for (const name of ['archive', 'archive64', HIGH])
{
    test(`${name}: a read of bytes that are here gives up nothing of its thread's turn`,
        { timeout: 90_000 }, async()=>{
            const said = await measured(name, 'window 2000 2000 0', 1);
            assert.equal(said.reads, 2000);
            // A turn ends inside one now and then, as it does anywhere.
            assert.ok(said['others-ran-in'] <= 40, `${said['others-ran-in']} of 2000 reads`);
        });

    for (const cores of [1, 2])
    {
        for (const [lock, variant] of [['critical section', 0], ['SRW lock', 2]])
        {
            test(`${name}: lookups are not cut in half by the ${lock} on the file (cores ${cores})`,
                { timeout: 90_000 }, async()=>{
                    // The middle of three: two that meet may stay in step a while, which came to
                    // more than this in 3 runs of 160, and in 2 before the guest sought by itself.
                    // With the lookups side by side it was so in 52 of 60.
                    const wrong = [];
                    for (let run = 0; run < 3; run++)
                    {
                        const said = await measured(name, `opens 1500 20000 ${variant}`, cores);
                        assert.equal(said.opened, 3000);
                        wrong.push(said.wrong);
                    }
                    assert.ok(wrong.toSorted((a, b)=>a - b)[1] <= 150,
                        `${wrong} of 3000 read another entry's header`);
                });
            // On several processors some are lost to the program's own race, as natively.
            test(`${name}: a seek and its read, each under the ${lock}, stay together (cores ${
                cores === 1 ? 1 : 3})`, { timeout: 90_000 }, async()=>{
                const said = await measured(name, `stream 3000 2000 ${variant}`,
                    cores === 1 ? 1 : 3);
                assert.equal(said.opened, 6000);
                assert.ok(said.wrong <= (cores === 1 ? 30 : 60),
                    `${said.wrong} of 6000 read where another thread had sought`);
            });
        }
    }
}

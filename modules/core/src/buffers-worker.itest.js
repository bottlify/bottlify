/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The buffers of a run whose program stands in a worker of its own
 * (`AppOptions.watchBuffers`): that worker's listed under a realm of its own,
 * every one named. One run in this file's process, so the list is that run's
 * alone.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createApp } from './app.js';
import { LISTED_BYTES } from './system/buffers.js';
import { waitingParent } from '../../../tools/fixtures/spawn-program.mjs';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** Small enough that the worker lists tables of its own, so its answer is seen to come. */
const WATCHED_BYTES = LISTED_BYTES / 4;

/** @param {number} value */
const u32 = value=>[0, 8, 16, 24].map(at=>(value >>> at) & 0xff);
test('the buffers of a run whose program stands in a worker of its own list that worker\'s',
    { timeout: 120000 }, async t=>{
        // Sleep(4000); ExitProcess(9)
        const built = buildExe({
            imports: { 'KERNEL32.dll': ['Sleep', 'ExitProcess'] },
            code: ({ iat })=>[0x68, ...u32(4000), 0xff, 0x15, ...u32(iat('Sleep')),
                0x6a, 9, 0xff, 0x15, ...u32(iat('ExitProcess'))],
        });
        // The workers made after this one have the collector too.
        setFlagsFromString('--expose-gc');
        // An overlay past its sections makes its file one the list takes. Made
        // by a call, so nothing here holds it once the run has it.
        const made = ()=>{
            const program = new Uint8Array(2 << 20);
            program.set(built);
            return program;
        };
        const app = await createApp({
            executable: waitingParent('C:\\child.exe'),
            imagePath: 'C:\\parent.exe',
            files: [{ path: 'C:\\child.exe', bytes: made() }],
            concurrency: 2,
            watchBuffers: WATCHED_BYTES,
        });
        t.after(()=>app.dispose());
        const running = app.run({ timeoutMs: 90_000 });
        // The worker builds its machine before it answers with its tables.
        await new Promise(resolve=>setTimeout(resolve, 2000));
        // The runs of the tests before this one on the thread are gone, and
        // the buffers of their caches with them.
        const gc = runInNewContext('gc');
        gc();
        await new Promise(resolve=>setTimeout(resolve, 50));
        gc();
        // The worker's first turn, which the program's file came in, holds it to its end,
        // and that comes late on a loaded machine: asked while the program sleeps.
        /** @type {any[]} */
        let listed = [];
        const held = ()=>listed.filter(one=>one.purpose === 'program file');
        // Nor is the worker there after a time of the clock's: its start waits for the machine.
        const isThere = ()=>new Set(listed.map(one=>one.realm)).size >= 2;
        for (let asked = 0; asked < 2 || (held().length > 0 || !isThere()) && asked < 60; asked++)
        {
            await new Promise(resolve=>setTimeout(resolve, 50));
            listed = (await app.report()).buffers?.metrics?.listed ?? [];
        }
        const guest = listed.filter(one=>one.purpose === 'guest memory');
        assert.equal(guest.length, 1, `the program's memory is listed: ${JSON.stringify(
            listed.map(one=>[one.realm, one.purpose]))}`);
        assert.equal(new Set(listed.map(one=>one.realm)).size >= 2, true,
            'the engine\'s thread and the program\'s worker each under a name of its own');
        assert.deepEqual(listed.filter(one=>!one.named && one.bytes >= LISTED_BYTES)
            .map(one=>one.site), [],
        'every one named by its creation site');
        // The program's image lies in its worker's memory, read there: neither
        // the engine's thread nor the worker keeps the file it was started from.
        assert.deepEqual(held().map(one=>[one.realm, one.bytes]), [],
            'no file of the program is held anywhere');
        assert.equal(await running, 9);
        // Once the program is over no process stands, and the run's list is
        // read from the tables it ended with - what a report after a timed run
        // (game.mjs --watch-buffers) asks for.
        const after = await app.report();
        assert.equal(after.buffers?.status, 'ready', JSON.stringify(after.buffers));
        assert.deepEqual(after.buffers.metrics.listed
            .filter((/** @type {any} */ one)=>one.purpose === 'guest memory')
            .map((/** @type {any} */ one)=>one.realm), [guest[0].realm],
        'the program\'s memory as it ended, under its worker\'s name');
    });

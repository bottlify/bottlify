/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A client gone without releasing what it holds of a class's server: Windows gives its references
 * back for it, however it went, and the server whose last object goes with them leaves. A server
 * left with a reference nobody holds waits for messages for good, and the run with it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

/** The ways to go, by the letter comleave.c knows each by. */
const WAYS = Object.freeze({ r: 'released it', u: 'left COM', x: 'exited',
    t: 'ended itself with TerminateProcess', k: 'was ended by its parent',
    f: 'faulted, nothing handling it', c: 'exited with a call of its own in the server' });
const PROGRAM = 'C:\\App\\comleave.exe';

// Alone on a thread, with room for one worker beside the first, and with room for all.
for (const [name, room] of /** @type {const} */ ([['comleave', [1, 2, 4]], ['comleave64', [4]]]))
{
    for (const concurrency of room)
    {
        test(`the server of a client that went is told so, however it went (${name}, concurrency ${
            concurrency})`, { timeout: 600_000 }, async()=>{
            const program = new Uint8Array(await readFile(
                new URL(`../test/fixtures/${name}.exe`, import.meta.url)));
            for (const [way, went] of Object.entries(WAYS))
            {
                for (const by of ['', 'p'])
                {
                    const app = await createApp({ executable: program, imagePath: PROGRAM,
                        commandLine: `${PROGRAM} +${way}${by}`, concurrency, exitNotice: false,
                        storage: { load: async()=>(
                            { files: [{ path: PROGRAM, bytes: program }] }) },
                    });
                    try
                    {
                        assert.equal(await app.run({ timeoutMs: 60_000 }), 0,
                            `a client that ${went} leaves the server ${by ? 'it' : 'COM'} started`);
                    }
                    finally
                    {
                        await app.dispose();
                    }
                }
            }
        });
    }
}

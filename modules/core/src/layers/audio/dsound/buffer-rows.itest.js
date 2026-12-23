/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A sound buffer's calls answered in the guest (`inguest.js`) in a running program: fewer
 * crossings at both ways of asking, and threads on several executors locking one buffer.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { directSoundTone, lockingThreads } from '../../../../../../tools/fixtures/tone-program.mjs';
import { listen } from '../../../../../../tools/lib/audio-thread.mjs';

const RATE = 48000;

/** @param {Uint8Array} executable @param {Record<string, any>} [options] */
async function run(executable, { audio = {}, ...options } = {}){
    const app = await createApp({ executable, windows: 'win7', ...options,
        audio: { drained: true, sampleRate: RATE, ...audio } });
    const ear = await listen(app.soundOutput(), { rate: RATE });
    try
    {
        const code = await app.run({ timeoutMs: 60_000 });
        const bridge = /** @type {any[]} */ (app.diagnostics())
            .find(layer=>layer.name === 'bridge');
        const crossed = (/** @type {string[]} */ (bridge?.metrics?.byFunction ?? []))
            .filter(line=>/::(GetCurrentPosition|Lock|Unlock) /.test(line))
            .reduce((sum, line)=>sum + Number(line.split(' ')[1]), 0);
        return { code, crossed };
    }
    finally
    {
        await ear.done();
        await app.dispose();
    }
}

test('a program streaming to a buffer crosses for one call in ten', { timeout: 120_000 },
    async()=>{
        const inHost = await run(directSoundTone(), { audio: { soundRows: false } });
        const inGuest = await run(directSoundTone());
        assert.deepEqual([inHost.code, inGuest.code], [0, 0]);
        assert.ok(inGuest.crossed * 10 < inHost.crossed,
            `${inGuest.crossed} calls crossed, ${inHost.crossed} with every call the host's`);
    });

test('threads on three executors locking one range never hold it together, and all get it',
    { timeout: 120_000 }, async()=>{
        for (const soundRows of [true, false])
        {
            const { code } = await run(lockingThreads(), { cpu: { cores: 3 },
                audio: { soundRows } });
            // The program's own count: 0 where a thread met another inside, or never got in.
            assert.equal(code, 1, `soundRows ${soundRows}`);
        }
    });

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's sound output is made at the program's first sound device, not with the
 * run: before it the run holds none and hands the page none; then the page is told
 * of its table (`sound-table`, `id: 'run'`), the one `audio.memory()` answers after.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openSeqlock } from '@bottlify/cellar';
import { createApp } from './index.js';
import { RATE, waveOutTone } from '../../../tools/fixtures/tone-program.mjs';

test('the run\'s sound output is made at the program\'s waveOutOpen and told to the page then',
    { timeout: 120_000 }, async t=>{
        // Nothing reads the table here: the program's buffers come back by the clock.
        const app = await createApp({ host: 'thread', executable: waveOutTone(),
            imagePath: 'C:\\tone.exe', audio: { drained: false, sampleRate: RATE } });
        t.after(()=>app.dispose());
        assert.equal(app.audio.memory(), null, 'no output before the program opened a device');
        /** @type {any[]} */
        const told = [];
        const list = openSeqlock(app.soundOutput().list);
        assert.equal(list.generation(), 0);
        app.on('sound-table', (/** @type {any} */ event)=>told.push(event));
        assert.equal(await app.run({ timeoutMs: 60_000 }), 0);
        assert.equal(list.generation(), 2, 'one publication for the speaker');
        assert.equal(told.length, 1, 'told once');
        assert.equal(told[0].id, 'run');
        assert.ok(told[0].table instanceof Uint8Array);
        assert.equal(app.audio.memory()?.table, told[0].table, 'the table the page was told of');
    });

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A process's mixer on a worker of its own, as `arena.itest.js` starts one:
 * joined to the run, beside the mixer that made the table it is handed, its
 * voices placed in the table's arena. It says how many it placed and where,
 * then waits to be ended, holding them.
 */

import { parentPort } from 'node:worker_threads';
import { joined } from '@bottlify/cellar';
import { createMixer } from './mixer.js';
import { BASE, tableViews, wordsOf } from './mix.js';

const here = await joined();
const { table, voices } = here.extra;
const mixer = createMixer({ memory: { table }, run: here, beside: true });
const views = tableViews(table);
const placed = [];
for (let i = 0; i < voices; i++)
{
    const voice = mixer.openVoice({ sampleRate: 48000, channels: 2, bitsPerSample: 16,
        bytes: 64 << 10 });
    if (voice)
    {
        const { engine } = views.slots[voice.slot];
        placed.push(views.arenaStart + wordsOf(engine).look()[BASE]);
    }
}
parentPort?.postMessage({ id: here.identity.id, placed });

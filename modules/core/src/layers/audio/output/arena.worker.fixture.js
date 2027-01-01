/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A process's mixer on a worker of its own, as `arena.itest.js` starts one:
 * joined to the run, beside the mixer that made the table it is handed, its
 * voices placed in the table's arena, written and playing. It says where they
 * lie and in which slots, then waits to be ended, holding them.
 */

import { parentPort } from 'node:worker_threads';
import { joined } from '@bottlify/cellar';
import { createMixer } from './mixer.js';
import { ARENA_UNIT, BASE, tableViews } from './table.js';
import { copyOf } from '../../../system/seqlock-copy.js';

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
        voice.writeMade(0, 64 << 10, (_from, bytes, into, at)=>into.fill(0x10, at, at + bytes));
        voice.play(true);
        const { engine } = views.slots[voice.slot];
        placed.push({ at: copyOf(engine).look()[BASE] * ARENA_UNIT, slot: voice.slot });
    }
}
parentPort?.postMessage({ id: here.identity.id, placed });
// Held here until it is ended: with nothing to wait for it would leave by itself, its voices the
// maker's before the test had looked at whose they are.
setInterval(()=>{}, 1000);

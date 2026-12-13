/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The arena's spans of a thread that ends are given back by the run: a
 * process's mixer on a worker of its own places its voices' mirrors in the
 * arena of the table it is handed, and the worker is ended holding them, as
 * a process whose worker dies is - nothing of it closes them. The run's
 * repair, run as the worker is said gone, gives them back.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import { createMixer, outputMemory } from './mixer.js';
import { BASE, tableViews, wordsOf } from './mix.js';

const WORKER = new URL('./arena.worker.fixture.js', import.meta.url);

test('a worker ended holding voices in the arena has its spans given back by the run\'s repair',
    { timeout: 30_000 }, async t=>{
        const run = await createMemory({ memory: { hot: 64 << 20 }, threads: 8 });
        const made = /** @type {import('./mixer.js').SoundMemory} */ (outputMemory(run));
        const parent = createMixer({ made });
        const views = tableViews(made.table);
        const spans = run.spansAt(views.arenaAt);
        const mine = /** @type {any} */ (parent.openVoice({ sampleRate: 48000, channels: 2,
            bitsPerSample: 16, bytes: 4096 }));
        const mineAt = views.arenaStart
            + wordsOf(views.slots[mine.slot].engine).look()[BASE];
        const before = spans.figures().usedBytes;

        const worker = new Worker(WORKER);
        t.after(()=>worker.terminate());
        const said = once(worker, 'message');
        await run.attach(worker, { extra: { table: made.table, voices: 3 } });
        const [{ id, placed }] = await said;
        assert.equal(placed.length, 3, 'the worker placed its three voices in the arena');
        for (const at of placed)
        {
            assert.equal(spans.ownerOf(at), id, 'each the worker\'s span');
        }
        assert.ok(spans.figures().usedBytes >= before + 3 * (64 << 10), 'held in the arena now');

        await run.end(worker);
        for (const at of placed)
        {
            assert.equal(spans.holds(at), false, 'given back at its gone');
        }
        assert.equal(spans.figures().usedBytes, before, 'the arena as it was before the worker');
        assert.equal(spans.ownerOf(mineAt), run.identity.id, 'this thread\'s voice still its own');
        mine.close();
        parent.release();
        assert.equal(run.figures().places.runs, 0, 'the output given back whole');
    });

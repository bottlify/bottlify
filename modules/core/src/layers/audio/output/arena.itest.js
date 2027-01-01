/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The arena's spans of a thread that ends: a process's mixer on a worker of
 * its own places its voices' mirrors in the arena of the table it is handed,
 * playing, and the worker is ended holding them, as a process whose worker
 * dies is - nothing of it closes them. Each mirror was lent to the table's
 * maker, so the run's repair leaves it placed; the maker closes the slots the
 * gone thread left open, and the mirrors go back once the device freed them.
 * A voice placed in their bytes after is never read through the old slots.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import { createMixer, outputMemory } from './mixer.js';
import { mixBlock, playedTable, resampleInto } from './mix.fixture.js';
import { spanOf } from './sound.fixture.js';
import { tableViews } from './table.js';

const WORKER = new URL('./arena.worker.fixture.js', import.meta.url);
const VOICE = { sampleRate: 48000, channels: 2, bitsPerSample: 16, bytes: 64 << 10 };

test('a worker ended holding voices leaves them to the table\'s maker, which gives them back once'
    + ' the device freed their slots, and a voice placed in their bytes is not read through them',
{ timeout: 30_000 }, async t=>{
    const run = await createMemory({ memory: { hot: 64 << 20 }, threads: 8 });
    const made = /** @type {import('./mixer.js').SoundMemory} */ (outputMemory(run));
    const maker = createMixer({ made });
    const views = tableViews(made.table);
    const spans = run.spansAt(views.arenaAt);
    // The reference device, which places nothing in the run: its places are counted below.
    const played = playedTable(made.table, run.memory);
    const before = spans.figures().usedBytes;

    const worker = new Worker(WORKER);
    t.after(()=>worker.terminate());
    const said = once(worker, 'message');
    await run.attach(worker, { extra: { table: made.table, voices: 3 } });
    const [{ id, placed }] = await said;
    assert.equal(placed.length, 3, 'the worker placed its three voices in the arena');
    for (const { at } of placed)
    {
        assert.equal(spans.lenderOf(at), id, 'each the worker\'s, lent to the maker');
    }
    /** One slot played alone for a block, as the worklet plays it. @param {number} slot */
    const playAlone = slot=>{
        const block = new Float32Array(128 * 2);
        resampleInto(played.slots[slot], played.ram, block, 128, 48000);
        return block.some(sample=>sample !== 0);
    };
    assert.ok(placed.every((/** @type {{ slot: number }} */ { slot })=>playAlone(slot)),
        'its voices play');

    await run.end(worker);
    for (const { at } of placed)
    {
        assert.equal(spans.holds(at), true, 'still placed at its gone: its slot is still read');
        assert.equal(spans.ownerOf(at), run.identity.id, 'the maker\'s now');
    }
    maker.settle();
    for (const { slot } of placed)
    {
        assert.equal(playAlone(slot), false, 'the maker closed what it left open');
    }
    maker.settle();
    assert.equal(spans.figures().usedBytes, before, 'given back once the device freed the slots');

    const next = [0, 1, 2].map(()=>/** @type {any} */ (maker.openVoice(VOICE)));
    const nextAt = next.map(voice=>spanOf(made.table, voice.slot));
    assert.ok(nextAt.some(at=>placed.some((/** @type {{ at: number }} */ one)=>one.at === at)),
        'a voice placed in the bytes of one of the worker\'s');
    for (const voice of next)
    {
        voice.writeMade(0, VOICE.bytes, (/** @type {number} */ _from,
            /** @type {number} */ bytes, /** @type {Uint8Array} */ into,
            /** @type {number} */ at)=>into.fill(0x70, at, at + bytes));
        voice.play(true);
    }
    const oldSlots = placed.map((/** @type {{ slot: number }} */ one)=>one.slot)
        .filter((/** @type {number} */ slot)=>!next.some(voice=>voice.slot === slot));
    assert.ok(oldSlots.length > 0, 'an old slot not claimed again, to read through');
    for (const slot of oldSlots)
    {
        assert.equal(playAlone(slot), false, 'never read through the worker\'s old slot');
    }
    for (const voice of next)
    {
        voice.close();
    }
    mixBlock(played, new Float32Array(256), 128);
    maker.settle();
    maker.release();
    assert.equal(run.figures().places.runs, 0, 'the output given back whole');
});

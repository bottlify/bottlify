/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCapture } from '../../modules/core/src/layers/graphics/remote/capture.js';
import { pieceFile } from '../lib/piece-file.mjs';
import { OP, SECTION, WAIT } from '../../modules/core/src/layers/graphics/remote/wire.js';
import { writerOverRing } from '../../modules/core/src/layers/graphics/remote/wire.fixture.js';

test('standalone replay reads large batches and captured lends from consecutive roots', async t=>{
    const folder = mkdtempSync(join(tmpdir(), 'graphics-capture-'));
    t.after(()=>rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, 'calls.gz');
    const capture = createCapture({ out: pieceFile(file) });
    capture.open('count');
    capture.mark(3);
    for (const lending of [true, false])
    {
        const id = capture.root({ api: 'd3d9', options: {}, lending, memory: lending ? 65536 : 0 });
        const writer = writerOverRing({ capacity: 8 << 20 });
        if (lending)
        {
            writer.u8(OP.LENT);
            writer.u32(1);
            writer.address(1024);
            writer.u32(512);
            writer.whole(7);
        }
        // A root method that ignores its argument lets the wire carry a
        // multipart payload without involving the GPU.
        writer.u8(OP.CALL);
        writer.u32(0);
        writer.string('addRef');
        writer.u8(1);
        writer.value(new Uint8Array(2200000), ()=>undefined);
        writer.u8(lending ? SECTION.LENT : 0);
        if (lending)
        {
            writer.u32(1);
            writer.address(2048);
            writer.u32(512);
            writer.whole(8);
        }
        writer.u8(WAIT.PACED);
        const batch = writer.give();
        capture.calls(id, batch.buffer, batch.length);
        capture.close(id);
    }
    capture.finish();
    const output = execFileSync(process.execPath, ['tools/read/graphics-replay.mjs', file,
        '--json'], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
        timeout: 8000 });
    assert.equal(JSON.parse(output).results[0].frames, 2);
});

test('--constants counts what the draws of a capture change of what is bound to them', t=>{
    const folder = mkdtempSync(join(tmpdir(), 'graphics-capture-'));
    t.after(()=>rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, 'draws.gz');
    /** @param {string} tool @param {string[]} args */
    const run = (tool, ...args)=>execFileSync(process.execPath, [tool, ...args],
        { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
            timeout: 30000 });
    run('tools/bench/d3d9-ring-draws.mjs', '--draws', '100', '--frames', '4', '--warm', '2',
        '--capture', file);
    const { frames, changes } = JSON.parse(run('tools/read/graphics-replay.mjs', file,
        '--constants', '--json')).results[0];
    assert.equal(frames, 2);
    assert.equal(changes.frames, 2);
    assert.equal(changes.draws, 200);
    const { vertex, pixel, samplers } = changes;
    assert.equal(vertex.draws, changes.draws - changes.fixed);
    assert.ok(changes.fixed > 0 && vertex.draws > 100, 'both kinds of draws');
    // The bench's matrix moves by its last row alone, and its tint is another at each draw.
    assert.equal(vertex.registersRead, vertex.draws * 5, 'the matrix and the viewport\'s scale');
    assert.ok(vertex.registersChanged >= vertex.draws * 0.9
        && vertex.registersChanged <= vertex.draws + 5, `${vertex.registersChanged} changed`);
    assert.equal(pixel.registersChanged, pixel.draws);
    assert.equal(pixel.sameAsBefore, 0);
    assert.equal(vertex.readsInts + vertex.readsBools + vertex.indexed, 0);
    assert.equal(vertex.intsAndBools, vertex.draws * 512);
    assert.equal(samplers.bound, vertex.draws);
    assert.equal(samplers.changed + samplers.same, samplers.draws);
});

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
        const memory = capture.reading(()=>id, /** @type {any} */ ({ ahead(){}, take(){},
            unlend(){}, lastTaken: ()=>new Uint8Array(512),
            window: (/** @type {number} */ _, /** @type {number} */ length)=>
                new Uint8Array(length) }));
        capture.calls(id, batch.buffer, batch.length);
        if (lending)
        {
            memory.ahead(7, 1024, 512);
            memory.take(8, 2048, 512);
        }
        memory.unlend();
        capture.close(id);
    }
    capture.finish();
    const output = execFileSync(process.execPath, ['tools/read/graphics-replay.mjs', file,
        '--json'], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
        timeout: 8000 });
    const { missing, results } = JSON.parse(output);
    assert.equal(results[0].frames, 2);
    assert.equal(missing.reads, 0);
});

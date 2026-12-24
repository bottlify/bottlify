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
import { OP, SECTION, WAIT } from '../../modules/core/src/layers/graphics/remote/wire.js';
import { writerOverRing } from '../../modules/core/src/layers/graphics/remote/wire.fixture.js';
import { pieceFile } from '../lib/piece-file.mjs';
import { readLockLends } from './lock-lends.mjs';

const BASE = 0x40001000;

/**
 * A capture of locks of one buffer, each let go with what is lent for it.
 *
 * @param {string} file
 * @param {{ lock: number[], lent: number[][] }[]} locks  an offset and a size; the offsets lent
 *     from and up to
 */
const captured = (file, locks)=>{
    const capture = createCapture({ out: pieceFile(file) });
    capture.open('count');
    capture.mark(10);
    const id = capture.root({ api: 'd3d9', options: {}, lending: true, memory: 65536 });
    const writer = writerOverRing({ capacity: 1 << 20 });
    /** @param {string} name @param {unknown[]} args @param {number[][]} lent */
    const call = (name, args, lent)=>{
        writer.u8(OP.CALL);
        writer.u32(5);
        writer.string(name);
        writer.u8(args.length);
        args.forEach(arg=>writer.value(arg, ()=>undefined));
        writer.u8(lent.length > 0 ? SECTION.LENT : 0);
        if (lent.length > 0)
        {
            writer.u32(lent.length);
            lent.forEach(([from, to], index)=>{
                writer.address(BASE + from);
                writer.u32(to - from);
                writer.whole(index + 1);
            });
        }
        writer.u8(WAIT.NONE);
    };
    for (const { lock, lent } of locks)
    {
        call('Lock', [...lock, {}, 0x1000], []);
        call('Unlock', [], lent);
    }
    const batch = writer.give();
    capture.calls(id, batch.buffer, batch.length);
    capture.close(id);
    capture.finish();
};

test('a lock lent without its first bytes is counted, and one lent whole is not', async t=>{
    const folder = mkdtempSync(join(tmpdir(), 'lock-lends-'));
    t.after(()=>rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, 'calls.gz');
    const first = { lock: [0, 10], lent: [[0, 12]] };
    const counted = async(/** @type {{ lock: number[], lent: number[][] }[]} */ ...locks)=>{
        captured(file, locks);
        return readLockLends(file);
    };
    const none = { presents: 0, locks: 2, insideAWord: 1, behindTheLast: 1, short: 0,
        shortBytes: 0, buffers: 0 };
    assert.deepEqual(await counted(first, { lock: [10, 8], lent: [[12, 20]] }),
        { ...none, short: 1, shortBytes: 2, buffers: 1 }, 'from the next word on');
    assert.deepEqual(await counted(first, { lock: [10, 8], lent: [[8, 20]] }), none, 'whole');
    assert.deepEqual(await counted(first, { lock: [10, 2], lent: [] }),
        { ...none, short: 1, shortBytes: 2, buffers: 1 }, 'all of it in that word');
    assert.deepEqual(await counted(first, { lock: [30, 8], lent: [[32, 40]] }),
        { ...none, behindTheLast: 0 }, 'behind no other: its first bytes were not written');
    assert.deepEqual(await counted(first, { lock: [10, 9000], lent: [[4096, 9012]] }), none,
        'a page the watch says was not written');
    const run = ()=>execFileSync(process.execPath, ['tools/read/lock-lends.mjs', file],
        { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
            stdio: 'pipe' });
    assert.match(run(), /lent without their first bytes: 0 \(0 bytes\)/);
    captured(file, []);
    assert.throws(run, /not measured/);
});

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory, openFrames } from '@bottlify/cellar';
import { memoryUse } from './memory-use.js';

const PAGE = 65536;

/** A run with one space of 1,024 frames, 300 of them mapped. @param {boolean} byTable */
const runOf = async byTable=>{
    const { framesBytes, mapFrame, openQuiet, quietBytes } = await import('@bottlify/cellar');
    const run = await createMemory({ memory: { hot: 64 << 20, window: byTable ? 0 : 32 << 20 },
        threads: 4 });
    const nullFrame = run.place(PAGE);
    const table = new Uint32Array(run.memory.buffer, run.place(1024 * 4), 1024);
    for (let frame = 0; frame < 1024; frame++)
    {
        mapFrame(table, nullFrame, frame, -1);
    }
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 8 })),
        slots: 8, identity: run.identity });
    const space = openFrames({ memory: run.memory, table, nullFrame, pages: run.pages, quiet,
        at: run.place(framesBytes({ count: 1024, pageCount: run.pages.count })), pageFile: null,
        window: !byTable });
    assert.equal(space.map(0, 300 * PAGE), 'ok');
    return { run, space };
};

test('what a program used of its memory is told at each time from one mark, and where the rest'
    + ' lies', async()=>{
    const { run, space } = await runOf(true);
    run.place(3 * PAGE);
    const use = memoryUse(run, [0.02, 0.06]);
    for (let frame = 0; frame < 10; frame++)
    {
        space.fault(frame);
    }
    setTimeout(()=>space.fault(290), 30);
    const { spaces, placed } = await use;
    assert.equal(spaces.length, 1);
    const [one] = /** @type {any[]} */ (spaces);
    assert.equal(one.held, 300 * PAGE);
    assert.deepEqual(one.uses, [
        { seconds: 0.02, used: 10 * PAGE, unused: 290 * PAGE, out: 0, pinned: 0 },
        { seconds: 0.06, used: 11 * PAGE, unused: 289 * PAGE, out: 0, pinned: 0 }]);
    assert.deepEqual(one.unusedAt, [{ address: 0, bytes: 246 * PAGE },
        { address: 16 << 20, bytes: 43 * PAGE }]);
    assert.ok(placed >= 3 * PAGE, 'the run\'s own places are said, not split');
    run.close();
});

test('a program that reads its memory past the table is said not measured', async()=>{
    const { run } = await runOf(false);
    const { spaces } = await memoryUse(run, [0]);
    assert.match(/** @type {any} */ (spaces[0]).why, /by a constant/);
    run.close();
});

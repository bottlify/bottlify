/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A process's tables placed where another's pages lay: what was written there is cleared, and
 * the pages nobody had are left unwritten, as each one written is memory the tab pays for.
 */

import { createMemory } from '@bottlify/cellar';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as engine from '../../cork/src/index.js';
import { RAM, host } from './image-frames.fixture.js';

const PAGE = 65536;
const HAD = 8;

test('a process\'s tables clear the pages another had, and write to none beside them', async()=>{
    await engine.loadInterpreter();
    const run = await createMemory({ memory: { hot: RAM } });
    // Where the tables of a process like this one lie, and how long they are.
    const probe = await createMemory({ memory: { hot: RAM } });
    const at = host(engine, { run: probe, executors: 1 }).slotAt();
    const had = run.place(HAD * PAGE);
    new Uint8Array(run.memory.buffer, had, HAD * PAGE).fill(0xaa);
    run.give(had);
    // Pages of the memory nobody has had, told from written ones by a byte in each.
    run.memory.grow((RAM - run.memory.buffer.byteLength) / PAGE);
    const bytes = new Uint8Array(run.memory.buffer);
    const from = had + HAD * PAGE;
    for (let page = from; page < RAM; page += PAGE)
    {
        bytes[page + PAGE - 1] = 0x55;
    }
    const first = host(engine, { run, executors: 1 });
    assert.equal(first.slotAt(), had, `the tables lie over the pages had (${at} in a new run)`);
    assert.equal(bytes.subarray(had, from).indexOf(0xaa), -1, 'what another wrote is gone');
    assert.equal(run.pages.holderOf(had / PAGE)?.name, 'tables', 'and are said whose they are');
    let written = 0;
    let pages = 0;
    for (let page = from; page < from + 64 * PAGE; page += PAGE, pages++)
    {
        written += Number(bytes[page + PAGE - 1] !== 0x55);
    }
    assert.ok(written < pages / 4, `${written} of ${pages} pages nobody had were written`);
});

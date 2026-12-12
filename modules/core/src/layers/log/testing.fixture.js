/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createMemory } from '@bottlify/cellar';
import { createLogModule } from './module.js';

/**
 * A run's memory for a test's journals, one a test process: a journal is the
 * run's and never given back, so this is room for every one a test process
 * makes, each a small place (a run has 256 runs of pages at most), which
 * holds no page until it is written.
 */
export const testRun = await createMemory({ memory: { hot: 1 << 30 }, small: 512 << 20 });

/** A journal's size for a test that builds another layer: a few thousand fit. */
const TEST_JOURNAL = { capacity: 1024, bytes: 128 << 10, dictionary: 64 << 10 };

/**
 * Whether the byte at `at` of `buffer` is the run's own: a store through the run's
 * memory is seen there (and taken back). A grown memory hands out a new buffer
 * object, so the buffers themselves are not compared.
 *
 * @param {ArrayBufferLike} buffer @param {number} at
 */
export const inRun = (buffer, at)=>{
    const run = new Uint8Array(testRun.memory.buffer);
    const seen = new Uint8Array(buffer);
    const was = run[at];
    run[at] = was ^ 0xff;
    const same = seen[at] === (was ^ 0xff);
    run[at] = was;
    return same;
};

/**
 * A log layer of its own, as a test that builds another layer alone hands
 * it: the real one, its journal and tables in memory.
 */
export const testLog = ()=>createLogModule().create({ run: testRun, ...TEST_JOURNAL });

/**
 * A module host for a test that builds a layer requiring only the log, with
 * a real one.
 */
export const logHost = async()=>{
    const log = await testLog();
    return { requireApi: (/** @type {string} */ name)=>{
        if (name !== 'log')
        {
            throw new Error(`requireApi("${name}") of a host that holds only a log`);
        }
        return log;
    }, provide: ()=>{} };
};

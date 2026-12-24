/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A second executor opened in the middle of a run has the code the process runs before its first
 * thread, compiled: it takes the translations while nothing waits for it, and keeps them as that
 * thread comes. One given a thread with none ran it interpreted for half a second, and every
 * frame waited for it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { manyFunctionsProgram } from '../../../tools/fixtures/many-functions-program.mjs';

const WORKER = new URL('../../cork/src/runtime/translator.worker.js', import.meta.url).href;
const FUNCTIONS = 200;
/** A third of the functions, each three times as long: taken well inside the time given. */
const LOOPS = 4500;
/** What a pass over the functions runs: five instructions a round and more. */
const PASS = FUNCTIONS * LOOPS * 5;

test('an executor opened in mid-run has the process\'s code before its first thread, and keeps it',
    { timeout: 120_000 }, async t=>{
        // The one opened as the program starts, before there is any code, is closed idle first.
        const app = await createApp({ executable: manyFunctionsProgram({ functions: FUNCTIONS,
            loops: LOOPS }), cpu: { cores: 2, executorIdleMs: 250 },
        cork: { config: { workerUrl: WORKER } } });
        t.after(()=>app.dispose());
        /** @type {any} */
        let row = null;
        const looks = setInterval(()=>{
            const { metrics } = /** @type {any} */ (app.diagnostics().find(
                (/** @type {any} */ layer)=>layer.name === 'cpu'));
            const [now] = metrics.executors;
            row = now?.ahead?.asked > 0 && now.cork ? now : row;
        }, 100);
        t.after(()=>clearInterval(looks));
        assert.equal(await app.run({ timeoutMs: 100_000 }), 0);
        assert.ok(row, 'none was opened in mid-run');
        const { ahead, cork } = row;
        assert.ok(ahead.settled && ahead.asked >= FUNCTIONS && ahead.regions >= FUNCTIONS,
            JSON.stringify(ahead));
        assert.ok(ahead.bytes > 0 && ahead.bytes <= ahead.ofBytes && ahead.of >= ahead.asked,
            JSON.stringify(ahead));
        assert.ok(ahead.held > 0, 'what it holds of them is said');
        // The program calls every function each frame: what was taken for it, it ran.
        const [taken] = cork.taken.slice(-1);
        assert.ok(taken.entered >= FUNCTIONS && taken.enteredBytes <= taken.bytes,
            JSON.stringify(taken));
        assert.ok(cork.compiledAhead >= FUNCTIONS, `${cork.compiledAhead} functions compiled there`
            + ' before their first call');
        assert.ok(cork.retired > PASS, `${cork.retired} retired there`);
        // Not how much it interpreted: that hangs on when each thread got a processor.
        assert.ok(cork.invalidations < FUNCTIONS / 10, `${cork.invalidations} regions let go`);
    });

test('an executor closed in mid-run says how long that took and what of it held the thread',
    { timeout: 120_000 }, async t=>{
        const app = await createApp({ executable: manyFunctionsProgram({ functions: FUNCTIONS,
            loops: LOOPS, frames: 900, until: 400 }), cpu: { cores: 2, executorIdleMs: 250 },
        cork: { config: { workerUrl: WORKER } } });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 100_000 }), 0);
        const { metrics } = /** @type {any} */ (app.diagnostics().find(
            (/** @type {any} */ layer)=>layer.name === 'cpu'));
        const [row] = metrics.executorsGone;
        assert.ok(row?.closed && row.ended.ms > 0, JSON.stringify(row?.ended));
        assert.ok(row.ended.heldMs > 0 && row.ended.heldMs <= row.ended.ms);
        assert.match(row.ended.heldBy,
            /^its (link closed|worker told to leave|room given back)$/);
        assert.ok(row.opened.ms > 0, 'the row of one gone keeps how it opened');
    });

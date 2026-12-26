/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * `cpu.placement` `beside`: a program of one thread runs on the second executor, where nobody
 * stands on the process's own after a wait. A call that asks then who made it is answered
 * nobody or another, which a suite run so finds (`BOTTLIFY_PLACEMENT`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { widthProgram } from '../../../tools/fixtures/width-program.mjs';

for (const bits of /** @type {const} */ ([32, 64]))
{
    const executable = widthProgram(bits, {
        imports: { 'KERNEL32.dll': ['ExitProcess', 'GetCurrentThreadId', 'Sleep'] },
    }, w=>{
        w.call('Sleep', [1]);
        w.call('GetCurrentThreadId');
        w.fold();
        w.exit();
    });
    for (const placement of /** @type {const} */ ([undefined, 'beside']))
    {
        test(`a program of one thread, placed ${placement ?? 'as ever'}, ${bits} bits`,
            { timeout: 60_000 }, async t=>{
                const app = await createApp({ executable, exitNotice: false,
                    cpu: { cores: 2, eager: true, ...placement ? { placement } : {} } });
                t.after(()=>app.dispose());
                assert.notEqual(await app.run({ timeoutMs: 40_000 }), 0);
                const cpu = /** @type {any[]} */ (await app.debug.tables())
                    .find(layer=>layer.name === 'cpu').metrics;
                assert.equal(cpu.executorsRanAtOnce, placement ? 1 : 0);
            });
    }
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How long the other executors' calls stand while the process's own runs a thread of the program's
 * (`stoodInTurnMs`): one thread computes, one calls the host round and round.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const u32 = (/** @type {number} */ value)=>[value & 255, value >>> 8 & 255,
    value >>> 16 & 255, value >>> 24];
const WORKER = 0x100;
const ROUNDS = 3000;

/** Main starts a thread that calls the host and one that computes, and waits for both. */
const program = ()=>buildExe({
    imports: { 'KERNEL32.dll': ['CreateThread', 'WaitForSingleObject', 'ExitProcess',
        'GetProcessTimes', 'GetCurrentProcess'] },
    codeSize: 0x200, data: { first: [0, 0, 0, 0], times: new Array(32).fill(0) },
    code: ({ iat, at, code })=>{
        /** @param {string} name */
        const call = name=>[0xff, 0x15, ...u32(iat(name))];
        // mov ecx, 400 000 000; L: dec ecx; jnz L; xor eax, eax; ret 4
        const computes = [0xb9, ...u32(400_000_000), 0x49, 0x75, 0xfd, 0x31, 0xc0, 0xc2, 4, 0];
        const ask = [3, 2, 1, 0].flatMap(n=>[0x68, ...u32(at('times') + n * 8)]);
        const round = [...ask, 0x6a, 0xff, ...call('GetProcessTimes'), 0x4e];
        const calls = [0x56, 0xbe, ...u32(ROUNDS), ...round, 0x0f, 0x85,
            ...u32(-(round.length + 6) >>> 0), 0x5e, 0x31, 0xc0, 0xc2, 4, 0];
        /** @param {number} where */
        const start = where=>[0x6a, 0, 0x6a, 0, 0x6a, 0, 0x68, ...u32(code(where)), 0x6a, 0,
            0x6a, 0, ...call('CreateThread')];
        const main = [...start(WORKER + 0x20), 0xa3, ...u32(at('first')), ...start(WORKER),
            0x6a, 0xff, 0x50, ...call('WaitForSingleObject'), 0x6a, 0xff, 0xff, 0x35,
            ...u32(at('first')), ...call('WaitForSingleObject'), 0x6a, 0, ...call('ExitProcess')];
        const fill = (/** @type {number[]} */ bytes, /** @type {number} */ to)=>
            [...bytes, ...new Array(to - bytes.length).fill(0x90)];
        return [...fill(main, WORKER), ...fill(computes, 0x20), ...calls];
    } });

for (const [cores, placement] of /** @type {const} */ ([[2, 'spread'], [2, 'beside'],
    [3, 'beside']]))
{
    test(`${cores} executors, ${placement}: what stood behind e0's own slices`, async t=>{
        const app = await createApp({ executable: program(),
            cpu: { cores, eager: true, placement } });
        try
        {
            assert.equal(await app.run({ timeoutMs: 60_000 }), 0);
            const tables = /** @type {any[]} */ (await app.diagnostics());
            const { metrics } = tables.find(table=>table.name === 'kernel');
            const { scheduler = metrics } = metrics;
            const own = JSON.parse(scheduler.sharedTime);
            const waited = tables.find(table=>table.name === 'cpu').metrics.executors
                ?.reduce((/** @type {number} */ sum, /** @type {any} */ one)=>
                    sum + one.answerWaitMs, 0);
            t.diagnostic(JSON.stringify({ cores, way: JSON.parse(scheduler.placement).way, waited,
                turns: own.turns, hereMs: own.hereMs, hereRetired: own.hereRetired,
                elsewhere: own.elsewhereRetired, crossings: own.crossings,
                inTurn: own.crossingsInTurn, told: own.stoodTold, stood: own.stoodMs,
                stoodInTurn: own.stoodInTurnMs }));
            assert.equal(JSON.parse(scheduler.placement).way, placement);
            assert.ok(own.stoodTold > 0 && own.stoodInTurnMs <= own.stoodMs);
            assert.ok(waited > own.stoodMs, 'each call stood before it was answered');
            placement === 'beside' && assert.ok(own.stoodInTurnMs < own.stoodMs / 10 + 5);
        }
        finally
        {
            await app.dispose();
        }
    });
}

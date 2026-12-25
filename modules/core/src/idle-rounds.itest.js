/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run loop's empty rounds of a program that sleeps with a window timer overdue: one it set
 * and, loading, reads no messages for. Nobody waits for that timer, so it is no deadline of the
 * machine's; taken for one, every wait is over before it begins, and a sleep of a millisecond
 * was some 300 rounds of the loop, a load of Doom 3 380 000.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { call, u32 } from '../../../tools/fixtures/gl-program.mjs';

const SLEEPS = 40;

/** Sets a timer of `ms` or none, then sleeps, its messages never read. @param {number} ms */
const sleeper = ms=>buildExe({
    imports: { 'USER32.dll': ['SetTimer'], 'KERNEL32.dll': ['Sleep', 'ExitProcess'] },
    code: ({ iat })=>{
        const round = [...call(iat, 'Sleep', [5]), 0x4b]; // dec ebx
        return [
            ...ms > 0 ? call(iat, 'SetTimer', [0, 0, ms, 0]) : [],
            0xbb, ...u32(SLEEPS), ...round, 0x0f, 0x85, ...u32(-(round.length + 6)),
            ...call(iat, 'ExitProcess', [0]),
        ];
    },
});

/** @param {number} ms */
async function roundsOf(ms){
    const app = await createApp({ executable: sleeper(ms), imagePath: 'C:\\sleeper.exe' });
    assert.equal(await app.run({ maxTurns: 100_000 }), 0);
    const { idleRounds } = app.debug.tables().find((/** @type {any} */ one)=>
        one.name === 'app').metrics;
    app.dispose();
    return idleRounds;
}

test('a window timer nobody reads the messages for does not end the machine\'s waits', async()=>{
    const [none, overdue] = [await roundsOf(0), await roundsOf(1)];
    assert.ok((none.due ?? 0) < SLEEPS * 3, JSON.stringify(none));
    assert.ok((overdue.due ?? 0) < SLEEPS * 3, JSON.stringify(overdue));
});

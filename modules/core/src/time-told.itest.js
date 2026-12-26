/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One clock, however it is asked: timeGetTime runs in the guest and counts from the time-stamp
 * counter, timeGetSystemTime and QueryUnbiasedInterruptTime are answered by the host, and the
 * page Windows shares is read with no call at all. A player that laid the one beside the other
 * saw time go back: the counter, which looks at the host's clock at some of its reads alone, was
 * behind a clock a call had just brought up.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JOURNAL, programOf } from '../../../tools/fixtures/file-programs.mjs';
import { random } from '../scripts/guest-code/equivalence.mjs';
import { createApp } from './app.js';

const ROUNDS = 400;
/** KUSER_SHARED_DATA, and its InterruptTime. */
const SHARED = 0x7ffe0000;
const INTERRUPT_TIME = 8;
const UNITS_PER_MS = 10_000;

/** @typedef {import('../../../tools/fixtures/file-programs.mjs').Step} Step */
/** Each way of asking, its answer noted, in milliseconds or in 100-nanosecond units. */
const READERS = /** @type {Record<string, { per: number, steps: Step[] }>} */ ({
    'timeGetTime, in the guest': { per: 1, steps: [
        { call: 'timeGetTime', dll: 'WINMM.dll', with: [], into: 'guest' }, { note: 'guest' }] },
    'timeGetSystemTime, by the host': { per: 1, steps: [
        { call: 'timeGetSystemTime', dll: 'WINMM.dll', with: [{ of: 'time' }, 12] },
        { peek: 'time', at: 4 }] },
    'QueryUnbiasedInterruptTime, by the host': { per: UNITS_PER_MS, steps: [
        { call: 'QueryUnbiasedInterruptTime', with: [{ of: 'time' }] }, { peek: 'time', at: 0 }] },
    'the shared page': { per: UNITS_PER_MS, steps: [{ peek: 'shared', at: INTERRUPT_TIME }] },
});
const NAMES = Object.keys(READERS);

for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    test(`time never goes back, whichever way it is asked: ${bits} bits`,
        { timeout: 120_000 }, async()=>{
            const next = random(3);
            const asked = Array.from({ length: 4 * ROUNDS }, ()=>NAMES[next() % NAMES.length]);
            const app = await createApp({ executable: programOf(bits, [
                { call: 'VirtualAlloc', with: [0, 0x1000, 0x3000, 4], into: 'time' },
                { call: 'SetLastError', with: [SHARED] },
                { call: 'GetLastError', with: [], into: 'shared' },
                ...asked.flatMap(name=>READERS[name].steps)]) });
            try
            {
                assert.equal(await app.run({ timeoutMs: 60_000 }), 0);
                const bytes = await app.files.read(JOURNAL);
                const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
                const told = asked.map((name, at)=>
                    Math.floor(view.getUint32(at * 4, true) / READERS[name].per));
                /** @type {Record<string, number>} */
                const back = {};
                for (let at = 1; at < told.length; at++)
                {
                    if (told[at] < told[at - 1])
                    {
                        const how = `${asked[at - 1]}; then ${asked[at]}`;
                        back[how] = (back[how] ?? 0) + 1;
                    }
                }
                assert.deepEqual(back, {});
                assert.ok(told[0] > 0, 'and it is a time');
            }
            finally
            {
                await app.dispose();
            }
        });
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One clock, however it is asked: timeGetTime runs in the guest and counts from the time-stamp
 * counter, timeGetSystemTime is answered by the host. A player that lays the one beside the
 * other saw time go back a millisecond, the host's answer being the clock last credited.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JOURNAL, programOf } from '../../../tools/fixtures/file-programs.mjs';
import { createApp } from './app.js';

const ROUNDS = 400;

for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    test(`time asked in the guest and of the host never goes back: ${bits} bits`,
        { timeout: 60_000 }, async()=>{
            const app = await createApp({ executable: programOf(bits, [
                { call: 'VirtualAlloc', with: [0, 0x1000, 0x3000, 4], into: 'time' },
                ...Array.from({ length: ROUNDS }, ()=>[
                    { call: 'timeGetTime', dll: 'WINMM.dll', with: [], into: 'guest' },
                    { note: 'guest' },
                    { call: 'timeGetSystemTime', dll: 'WINMM.dll', with: [{ of: 'time' }, 12] },
                    { peek: 'time', at: 4 }]).flat()]) });
            try
            {
                assert.equal(await app.run({ timeoutMs: 30_000 }), 0);
                const bytes = await app.files.read(JOURNAL);
                const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
                const told = Array.from({ length: 2 * ROUNDS }, (_, at)=>
                    view.getUint32(at * 4, true));
                const back = told.flatMap((now, at)=>(at > 0 && now < told[at - 1]
                    ? [`${at % 2 ? 'the host' : 'the guest'}, ${now - told[at - 1]} ms`] : []));
                assert.deepEqual(back, []);
                assert.ok(told[0] > 0, 'and it is a time');
            }
            finally
            {
                await app.dispose();
            }
        });
}

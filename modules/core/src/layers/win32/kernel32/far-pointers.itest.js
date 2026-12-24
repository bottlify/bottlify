/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * kernel32's guest routines handing a call to the host with an address past 4 GiB: the trap
 * takes it whole, as the export it stands for does. The same program below 4 GiB, where the
 * routines answer most of it themselves, leaves the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { JOURNAL, programOf, wordsOf } from '../../../../../../tools/fixtures/file-programs.mjs';

/** @typedef {import('../../../../../../tools/fixtures/file-programs.mjs').Step} Step */

const [WIDE, COPY] = [0x100, 0x200];
/** CRITICAL_SECTION's fields at 64 bits. */
const [LOCK_COUNT, RECURSION_COUNT, OWNING_THREAD] = [8, 12, 16];

for (const AT of [0x2000_0000, 0x1_2000_0000])
{
    test(`a 64-bit program's strings and critical section at 0x${AT.toString(16)}`,
        { timeout: 60000 }, async t=>{
            const string = { of: 'm', plus: COPY };
            /** @type {Step[]} */
            const steps = [
                { call: 'VirtualAlloc', into: 'm', with: [AT, 0x1000, 0x3000, 4] },
                { call: 'lstrcpyA', into: 'status', with: [string, { text: 'Keys' }] },
                { note: 'status' }, { peek: 'm', at: COPY },
                { call: 'lstrlenA', into: 'status', with: [string] }, { note: 'status' },
                { call: 'MultiByteToWideChar', with: [0, 0, { text: 'Wide' }, -1, AT + WIDE, 8] },
                { call: 'lstrcpyW', with: [string, AT + WIDE] }, { peek: 'm', at: COPY + 4 },
                { call: 'lstrlenW', into: 'status', with: [string] }, { note: 'status' },
                // Left as if another thread had begun to wait (held is -2, each waiter 4 less): the
                // leave wakes one on the host's side, and the section is free to the next entry.
                { call: 'InitializeCriticalSection', with: [{ of: 'm' }] },
                { call: 'EnterCriticalSection', with: [{ of: 'm' }] },
                { poke: 'm', at: LOCK_COUNT, value: -6 },
                { call: 'LeaveCriticalSection', with: [{ of: 'm' }] },
                { call: 'EnterCriticalSection', with: [{ of: 'm' }] },
                { peek: 'm', at: RECURSION_COUNT }, { peek: 'm', at: OWNING_THREAD },
                { call: 'GetCurrentThreadId', into: 'status', with: [] }, { note: 'status' },
            ];
            const app = await createApp({ machine: 'amd64', windows: 'win10',
                executable: programOf(64, steps) });
            t.after(()=>app.dispose());
            assert.equal(await app.run({ timeoutMs: 40000 }), 0);
            const words = wordsOf(await app.files.read(JOURNAL)) ?? [];
            const owner = words.pop();
            assert.deepEqual(words, [(AT + COPY) % 2 ** 32, 0x7379_654b, 4, 0x0065_0064, 4, 1,
                owner]);
        });
}

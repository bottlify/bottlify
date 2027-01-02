/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The same as thread-priority.itest.js has of one processor, with the two threads bound to one of
 * two: a thread put above its creator has run by the creator's next instruction, whichever
 * executor they live on. Bound to different ones they run at once, and neither is held.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { at, held, widthProgram } from '../../../../../../tools/fixtures/width-program.mjs';

const CREATE_SUSPENDED = 4;
const TIME_CRITICAL = 15;
const LOWEST = 0xfffffffe;

/** How the second thread comes to be above the first.
 * @type {Record<string, (w: import('../../../../../../tools/fixtures/width-program.mjs').Writer) => void>} */
const WAYS = {
    'raised as it stands ready': w=>{
        w.call('ResumeThread', [held('other')]);
        w.call('SetThreadPriority', [held('other'), TIME_CRITICAL]);
    },
    'resumed once it was raised': w=>{
        w.call('SetThreadPriority', [held('other'), TIME_CRITICAL]);
        w.call('ResumeThread', [held('other')]);
    },
    'left above by its creator, lowered': w=>{
        w.call('ResumeThread', [held('other')]);
        w.call('SetThreadPriority', [held('self'), LOWEST]);
    },
    'level with it': w=>w.call('ResumeThread', [held('other')]),
};

/** Ends with the flag the second thread sets, read right after. @param {32 | 64} bits
 * @param {keyof typeof WAYS} way @param {number} mask  the processors both may run on */
const program = (bits, way, mask)=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateThread', 'SetThreadPriority', 'ResumeThread',
        'SetThreadAffinityMask', 'GetCurrentThread', 'Sleep', 'ExitProcess'] },
    data: { other: 8, self: 8, flag: 8, seen: 8 },
    routines: { sets: { args: 1, body: w=>w.store('flag', 0, 1) } },
}, w=>{
    w.call('GetCurrentThread', []);
    w.keep('self');
    w.call('SetThreadAffinityMask', [held('self'), mask]);
    // It goes to that processor.
    w.call('Sleep', [30]);
    w.call('CreateThread', [0, 0, at('sets'), 0, CREATE_SUSPENDED, 0]);
    w.keep('other');
    w.call('SetThreadAffinityMask', [held('other'), mask]);
    WAYS[way](w);
    w.copy('flag', 0, 'seen');
    w.call('ExitProcess', [held('seen')]);
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const way of Object.keys(WAYS))
    {
        for (const mask of [1, 2])
        {
            const ran = way === 'level with it' ? 0 : 1;
            test(`a thread ${way} ${ran ? 'has run' : 'waits'} as its creator goes on, both on`
                + ` processor ${mask - 1} of two, ${bits} bits`, async()=>{
                const app = await createApp({ executable: program(bits, way, mask),
                    exitNotice: false, cpu: { cores: 2, eager: true } });
                try
                {
                    assert.equal(await app.run({ timeoutMs: 60_000 }), ran);
                }
                finally
                {
                    await app.dispose();
                }
            });
        }
    }
}

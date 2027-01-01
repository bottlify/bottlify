/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * More events, mutexes, semaphores and handles than the guest has words for (`sync-guest.js`): a
 * program goes past each table and uses what lies before its end and past it, by the guest's
 * routines and by the host alone, and sees the same. What has no word is the host's, answered
 * there and never by another's.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { EVENT_SLOTS, MUTEX_SLOTS, SEMAPHORE_SLOTS } from './layers/win32/kernel32/sync-guest.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** How each kind is made, one more than it has words for, and given back. */
const KINDS = /** @type {const} */ ({
    semaphore: { room: SEMAPHORE_SLOTS, make: ['CreateSemaphoreA', [0, 2, 5, 0]] },
    event: { room: EVENT_SLOTS, make: ['CreateEventA', [0, 0, 1, 0]] },
    mutex: { room: MUTEX_SLOTS, make: ['CreateMutexA', [0, 0, 0]] },
});
const NAMES = { semaphore: 'semaphores', event: 'events', mutex: 'mutexes' };
const USED = ['first', 'near', 'past', 'last'];

/** @param {32 | 64} bits @param {keyof typeof KINDS} kind */
function program(bits, kind){
    const { room, make: [create, args] } = KINDS[kind];
    return widthProgram(bits, {
        imports: { 'KERNEL32.dll': ['CreateSemaphoreA', 'CreateEventA', 'CreateMutexA',
            'ReleaseSemaphore', 'SetEvent', 'ResetEvent', 'ReleaseMutex', 'WaitForSingleObject',
            'CloseHandle', 'GetLastError', 'SetLastError', 'ExitProcess'] },
        data: { left: 8, was: 8, made: 8, ...Object.fromEntries(USED.map(name=>[name, 8])) },
    }, w=>{
        const made = (/** @type {string} */ into)=>{
            w.call(create, [...args]);
            w.keep(into);
        };
        const many = (/** @type {number} */ count, /** @type {string} */ label)=>{
            w.store('left', 0, count);
            w.label(label);
            made('made');
            w.add('left', -1);
            w.jump('jnz', label);
        };
        const told = (/** @type {string} */ call, /** @type {any[]} */ given)=>{
            w.call('SetLastError', [99]);
            w.call(call, given);
            w.fold();
            w.call('GetLastError');
            w.fold();
        };
        const wait = (/** @type {string} */ name)=>told('WaitForSingleObject', [held(name), 0]);
        const use = (/** @type {string} */ name)=>{
            switch (kind)
            {
                case 'semaphore':
                    [1, 2, 3].forEach(()=>wait(name));
                    told('ReleaseSemaphore', [held(name), 4, at('was')]);
                    w.foldWord('was', 0);
                    told('ReleaseSemaphore', [held(name), 2, 0]);
                    wait(name);
                    break;
                case 'event':
                    wait(name);
                    wait(name);
                    told('SetEvent', [held(name)]);
                    told('ResetEvent', [held(name)]);
                    wait(name);
                    told('SetEvent', [held(name)]);
                    break;
                default:
                    wait(name);
                    wait(name);
                    told('ReleaseMutex', [held(name)]);
                    told('ReleaseMutex', [held(name)]);
                    told('ReleaseMutex', [held(name)]);
            }
        };
        made('first');
        many(room - 3, 'before');
        made('near');
        many(4, 'over');
        made('past');
        many(200, 'well');
        made('last');
        // By turns, so that one that answered for another would be seen by it.
        for (let round = 0; round < 3; round++)
        {
            USED.forEach(use);
        }
        // A word given back goes to the next made, whose state is its own.
        told('CloseHandle', [held('near')]);
        made('near');
        USED.forEach(use);
        told('WaitForSingleObject', [held('made'), 0]);
        w.exit();
    });
}

/** @param {Uint8Array} executable @param {boolean} guest */
async function run(executable, guest){
    const app = await createApp({ executable, exitNotice: false,
        ...guest ? {} : { win32: { handleWords: false } } });
    try
    {
        const code = (await app.run({ timeoutMs: 100_000 })) >>> 0;
        const said = JSON.stringify(app.debug.tables()).matchAll(/pastRoom\D+(\d+)/g);
        return { code, past: [...said].reduce((sum, [, count])=>sum + Number(count), 0) };
    }
    finally
    {
        await app.dispose();
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const kind of /** @type {(keyof typeof KINDS)[]} */ (Object.keys(KINDS)))
    {
        test(`${NAMES[kind]} past the room for words answer as by the host alone, ${bits} bits`,
            { timeout: 120_000 }, async()=>{
                const executable = program(bits, kind);
                const guest = await run(executable, true);
                const host = await run(executable, false);
                assert.equal(guest.code, host.code);
                // The kernel counts no mutex's calls past it: that there were is by the numbers made.
                assert.ok(guest.past > 0 || kind === 'mutex', 'some were past it');
            });
    }
}

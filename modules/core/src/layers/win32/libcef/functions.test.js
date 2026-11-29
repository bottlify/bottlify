/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * libcef's message loop as a 64-bit program drives it: the structures it
 * hands over (cef_app_t, cef_task_t) are function pointers after a base of
 * five pointer-sized words.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { createLibcefFunctions } from './functions.js';

test('past 4 GiB the app\'s handler getter and a task\'s execute are read whole', async()=>{
    const origin = 2 ** 32 + 0x100000;
    const guest = guestOver(new Uint8Array(0x4000), 8, [], 0, origin);
    /** @type {number[][]} */
    const calls = [];
    let next = origin + 0x1000;
    const fns = /** @type {Record<string, { handler: Function }>} */ (createLibcefFunctions({
        guest, allocate: size=>{
            const at = next;
            next += (size + 15) & ~15;
            return at;
        }, free: ()=>{}, register: ()=>0x9000, currentThread: ()=>'ui',
        callGuest: async(entry, args)=>{
            calls.push([entry, ...args]);
            if (entry === origin + 0x3100)
            {
                fns.cef_quit_message_loop.handler();
            }
            return 0;
        },
        commandLine: ()=>'' }));
    const [app, task] = [origin + 0x100, origin + 0x200];
    guest.fill(app, 0, 0x200);
    guest.setPtr(app + 64, origin + 0x3000);
    guest.setPtr(task + 40, origin + 0x3100);
    assert.equal(fns.cef_initialize.handler([0, 0, app, 0]), 1);
    assert.equal(fns.cef_post_task.handler([0, task]), 1);
    await fns.cef_run_message_loop.handler();
    assert.deepEqual(calls, [[origin + 0x3000, app], [origin + 0x3100, task]],
        'get_browser_process_handler at 64, execute at 40');
});

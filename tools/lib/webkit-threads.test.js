/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stacksOf, waitOf } from './webkit-threads.mjs';

test('a thread\'s wait is told by its system call', ()=>{
    assert.equal(waitOf('running'), 'RUNS');
    assert.equal(waitOf('202 0x7f00 0x189 0x0 0x0 0x0 0xffffffff 0x7ffd 0x7f1'),
        'sleeps on a futex, no deadline');
    assert.equal(waitOf('202 0x7f00 0x189 0x0 0x7ffd10 0x0 0xffffffff 0x7ffd 0x7f1'),
        'sleeps on a futex, with a deadline');
    assert.equal(waitOf('7 0x7f00 0x2 0xffffffff 0x0 0x0 0x0 0x7ffd 0x7f1'), 'in its event loop');
    assert.equal(waitOf('0 0x3 0x0 0x0 0x0 0x0 0x0 0x7ffd 0x7f1'), 'in system call 0');
    assert.equal(waitOf(''), 'not told');
});

test('a stack is read by its thread, the system\'s own frames at its top left out', ()=>{
    const stacks = stacksOf(`
Thread 2 (Thread 0x7f1 (LWP 77) "WebCore: Worker"):
#0  0x00007f in __futex_abstimed_wait_common () from /lib/libc.so.6
#1  0x00007f in pthread_cond_wait@@GLIBC_2.3.2 () from /lib/libc.so.6
#2  0x00007f in WTF::ParkingLot::parkConditionallyImpl(void const*) () from /lib/libjsc.so
#3  0x00007f in JSC::atomicsWait (...) from /lib/libjsc.so

Thread 1 (Thread 0x7f2 (LWP 76) "WebKitWebProces"):
#0  0x00007f in poll () from /lib/libc.so.6
#1  g_main_loop_run () from /lib/libglib.so
`);
    assert.deepEqual([...stacks], [
        [77, ['WTF::ParkingLot::parkConditionallyImpl', 'JSC::atomicsWait']],
        [76, ['g_main_loop_run']]]);
});

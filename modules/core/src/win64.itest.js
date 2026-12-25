/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An x86-64 program on what a 64-bit process is given at its own width,
 * through `createApp` (`test/fixtures/src/win64.c` says which): the thread
 * and process blocks GS reaches, the static thread-local storage and TLS
 * callback of its own directory, a second thread and its start and end told
 * to the callback, a wait on an array of quadword handles, a runtime routine
 * that calls the program back, quadword answers in RAX, the pointers in
 * localeconv's structure and CommandLineToArgvW's array, critical sections
 * three threads take at once, whose uncontended entries and leaves stay in the
 * guest, and the heaps three threads allocate from at once, whose small blocks
 * stay in the guest too. And the same with its relocations stripped, its image past 4 GiB:
 * the module handle, the thread's calls and every callback at the image's whole address.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';
import { fixedPastFourGiB } from './fixed-base.fixture.js';

const FIXTURE = new URL('../test/fixtures/win64.exe', import.meta.url);

for (const fixed of [false, true])
{
    test(`an x86-64 program finds its blocks, thread-local storage and answers at 64 bits${
        fixed ? ', its image past 4 GiB' : ''}`,
    { timeout: 120000 }, async t=>{
        const bytes = new Uint8Array(await readFile(FIXTURE));
        const app = await createApp({ windows: 'auto',
            executable: fixed ? fixedPastFourGiB(bytes) : bytes,
            commandLine: '"C:\\win64.exe" one two' });
        t.after(()=>app.dispose());
        /** @type {string[]} */
        const output = [];
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
            output.push(text));
        const code = await app.run({ timeoutMs: 100000 });
        const text = output.join('');
        assert.doesNotMatch(text, /FAILED/, text);
        assert.match(text, /^ok the TLS callback heard the thread start and end/m);
        assert.match(text, /failed 0\n$/, text);
        assert.equal(code, 0);
        const layer = (/** @type {string} */ name)=>app.debug.tables()
            .find((/** @type {any} */ found)=>found.name === name);
        const sections = layer('win32')?.metrics?.criticalSections;
        /** @type {Map<string, number>} */
        const hot = new Map(layer('bridge')?.metrics?.hot ?? []);
        // 1 804 the program's own (the loader lock's at each thread's start and end besides).
        assert.ok(sections.entered >= 1804 && sections.left === sections.entered,
            JSON.stringify(sections));
        const woken = sections.wakes + sections.handoffs;
        assert.ok(sections.waits > 0 && woken === sections.waits, JSON.stringify(sections));
        if (fixed)
        {
            // Strings past 4 GiB are the host's, and `hot` counts the last calls alone:
            // theirs put the sections' out of it.
            return;
        }
        const asked = hot.get('KERNEL32.dll!EnterCriticalSection') ?? 0;
        assert.ok(asked >= sections.waits && asked <= 2 * sections.waits + 1,
            `an entry crosses only to wait, and once woken: ${asked}`);
        assert.equal(hot.get('KERNEL32.dll!LeaveCriticalSection'), woken,
            'a leave only to wake');
        // Three threads turn 3 000 times each, every turn one to three calls of the
        // heaps: what crosses is a block past a kilobyte, a move, a cache to fill.
        const heapCalls = ['KERNEL32.dll!HeapAlloc', 'KERNEL32.dll!HeapFree',
            'KERNEL32.dll!HeapSize', 'KERNEL32.dll!HeapReAlloc', 'KERNEL32.dll!GlobalAlloc',
            'KERNEL32.dll!GlobalFree', 'msvcrt.dll!malloc', 'msvcrt.dll!calloc',
            'msvcrt.dll!realloc', 'msvcrt.dll!free', 'msvcrt.dll!_msize']
            .reduce((sum, name)=>sum + (hot.get(name) ?? 0), 0);
        assert.ok(heapCalls < 4500, `${heapCalls} heap calls crossed into the host`);
        assert.ok(!hot.has('KERNEL32.dll!lstrlenA') && !hot.has('KERNEL32.dll!lstrlenW')
                && !hot.has('KERNEL32.dll!lstrcpyA'),
        'the strings are counted and copied in the guest');
    });
}

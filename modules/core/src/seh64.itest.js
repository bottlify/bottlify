/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Table-based structured exception handling in a 64-bit process, through
 * `createApp` (`test/fixtures/src/seh64.c` says which): a raised exception and
 * processor faults reaching their `__except` filter through the images' unwind
 * tables, a `__finally` the unwind runs on the way, a hundred faults in a row,
 * and filters that mend the fault's registers and go on. No handler chain at
 * FS:[0] is involved -- a 64-bit thread has none.
 *
 * Run twice: where its relocations let the image be put, and with them
 * stripped at 0x140000000, in the process's space, where every frame's address, its
 * handler, its scope's filter and target and the address the exception was
 * raised at lie past 4 GiB and are whole only with every bit of them; and both again on a
 * stack the program made past 4 GiB, where every record, context and callback lies there.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';
import { fixedPastFourGiB } from './fixed-base.fixture.js';

const FIXTURE = new URL('../test/fixtures/seh64.exe', import.meta.url);

for (const [wide, high] of [[false, false], [true, false], [false, true], [true, true]])
{
    test(`a 64-bit program dispatches exceptions through its unwind tables${wide
        ? ', its image past 4 GiB' : ''}${high ? ', on a stack past 4 GiB' : ''}`,
    { timeout: 120000 }, async t=>{
        const bytes = new Uint8Array(await readFile(FIXTURE));
        const app = await createApp({ executable: wide ? fixedPastFourGiB(bytes) : bytes,
            commandLine: `"C:\\seh64.exe"${high ? ' high' : ''}` });
        t.after(()=>app.dispose());
        /** @type {string[]} */
        const output = [];
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
            output.push(text));
        const code = await app.run({ timeoutMs: 100000 });
        const text = output.join('');
        assert.doesNotMatch(text, /FAIL/, text);
        assert.equal(/^ok {3}a stack past 4 GiB$/m.test(text), high, text);
        assert.match(text, /^ok {3}a raised exception reaches its __except block$/m, text);
        assert.match(text, /^ok {3}a divide by zero is an exception$/m, text);
        assert.match(text, /^ok {3}a __finally runs as the stack unwinds past it$/m, text);
        assert.match(text, /^ok {3}an inner __finally runs before the outer __except$/m, text);
        assert.match(text, /^ok {3}a hundred faults in a row$/m, text);
        assert.match(text, /^ok {3}a __finally around the __except that took it runs once/m,
            text);
        // A /GS frame: __GSHandlerCheck_SEH is its handler and calls the runtime's.
        assert.match(text, /^ok {3}a frame whose handler hands on to the runtime's reaches/m,
            text);
        assert.match(text, /^ok {3}and its __finally runs on the way, once$/m, text);
        assert.match(text, /^ok {3}a longjmp returns to its mark with its value and the registers/m,
            text);
        assert.match(text, /^ok {3}through the __finally between$/m, text);
        // EXCEPTION_POINTERS' context is the fault's, one for every filter asked.
        assert.match(text, /^ok {3}a filter's change to the fault's registers is what goes on$/m,
            text);
        assert.match(text, /^ok {3}through a language handler of the program's too$/m, text);
        assert.match(text, /^ok {3}a filter that passes the exception on leaves its change/m, text);
        assert.match(text, /^ok {3}and the last-chance filter's goes on the same$/m, text);
        assert.match(text, /^ok {3}a longjmp of zero arrives as one$/m, text);
        const calls = JSON.stringify(/** @type {any} */ (app.debug.tables()
            .find((/** @type {any} */ layer)=>layer.name === 'bridge'))?.metrics?.byFunction ?? []);
        assert.doesNotMatch(calls, /_setjmp/, 'a mark is set in the guest');
        assert.equal(code, 0, text);
    });
}

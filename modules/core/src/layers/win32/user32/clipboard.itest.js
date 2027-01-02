/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A text a program of either width copies from moveable memory, as SetClipboardData asks for
 * it, reaches the page as it is, and comes back to the program in the other form.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { at, held, widthProgram } from '../../../../../../tools/fixtures/width-program.mjs';
import { createApp } from '../../../app.js';

const GMEM_MOVEABLE = 2;
const CF_TEXT = 1;
const CF_UNICODETEXT = 13;

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a text copied from moveable memory reaches the page, ${bits}-bit`, async t=>{
        const executable = widthProgram(bits, {
            imports: { 'KERNEL32.dll': ['GlobalAlloc', 'GlobalLock', 'GlobalUnlock', 'lstrcpyA',
                'lstrcmpW', 'ExitProcess'], 'USER32.dll': ['OpenClipboard', 'EmptyClipboard',
                'SetClipboardData', 'CloseClipboard', 'GetClipboardData'] },
            data: { handle: 8, memory: 8, wide: [...Buffer.from('copied\0', 'utf16le')] },
            text: { text: 'copied' },
        }, w=>{
            w.call('GlobalAlloc', [GMEM_MOVEABLE, 16]);
            w.keep('handle');
            w.call('GlobalLock', [held('handle')]);
            w.keep('memory');
            w.call('lstrcpyA', [held('memory'), at('text')]);
            w.call('GlobalUnlock', [held('handle')]);
            w.call('OpenClipboard', [0]);
            w.call('EmptyClipboard');
            w.call('SetClipboardData', [CF_TEXT, held('handle')]);
            w.call('CloseClipboard');
            w.call('OpenClipboard', [0]);
            w.call('GetClipboardData', [CF_UNICODETEXT]);
            w.keep('handle');
            w.call('GlobalLock', [held('handle')]);
            w.keep('memory');
            w.call('lstrcmpW', [held('memory'), at('wide')]);
            w.fold();
            w.exit();
        });
        const app = await createApp({ executable });
        t.after(()=>app.dispose());
        /** @type {string[]} */
        const copied = [];
        app.on('clipboard', (/** @type {{ text: string }} */ { text })=>void copied.push(text));
        assert.equal(await app.run({ timeoutMs: 20000 }), 0);
        assert.deepEqual(copied, ['copied']);
    });
}

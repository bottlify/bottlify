/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A key and its modifier pressed and let go before the program takes the first of them: what
 * it does is what was pressed, as GetKeyState answers for the message being handled and not
 * for this moment.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { JOURNAL, programOf, wordsOf } from '../../../../../../tools/fixtures/file-programs.mjs';

const MB_YESNOCANCEL = 3;
const [IDCANCEL, IDNO] = [2, 7];

for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    test(`Shift+Tab in a ${bits}-bit program's box goes back though Shift is up by then`,
        { timeout: 60000 }, async t=>{
            const app = await createApp({ ...bits === 64 ? { machine: 'amd64' } : {},
                windows: 'win10', unattended: false,
                screen: { width: 800, height: 600, bitsPerPixel: 32 },
                executable: programOf(bits, ['Back', 'On'].flatMap(title=>[
                    { call: 'MessageBoxA', dll: 'user32.dll', with: [0, { text: 'Which?' },
                        { text: title }, MB_YESNOCANCEL], into: 'button' },
                    { note: 'button' }])) });
            t.after(()=>app.dispose());
            let over = false;
            const running = app.run({ timeoutMs: 50000 }).finally(()=>{
                over = true;
            });
            const key = (/** @type {string} */ code, /** @type {boolean} */ down)=>
                app.input.send({ kind: 'key', code, down });
            for (const title of ['Back', 'On'])
            {
                while (!/** @type {any[]} */ (app.debug.windows()).some(each=>each.visible
                    && each.title === title && each.enabled))
                {
                    assert.ok(!over, 'the program ended first');
                    await new Promise(resolve=>void setTimeout(resolve, 20));
                }
                const held = title === 'Back' ? ['ShiftLeft'] : [];
                held.forEach(code=>key(code, true));
                key('Tab', true);
                key('Tab', false);
                held.forEach(code=>key(code, false));
                key('Enter', true);
                key('Enter', false);
            }
            assert.equal(await running, 0);
            assert.deepEqual(wordsOf(await app.files.read(JOURNAL)), [IDCANCEL, IDNO]);
        });
}

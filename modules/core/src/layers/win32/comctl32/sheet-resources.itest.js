/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The sheet's and the wizard's dialogs among comctl32.dll's resources. MFC gives a program's
 * pages the font it reads there, and where the library has none, whatever its variable held.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { at, held, widthProgram } from '../../../../../../tools/fixtures/width-program.mjs';

const RT_DIALOG = 5;
/** What follows a DLGTEMPLATE's fixed part, its menu, its class and an empty title. */
const POINT_SIZE = 24;

/** Exits with the point size of the dialog `id`. @param {32 | 64} bits @param {number} id */
const program = (bits, id)=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['LoadLibraryA', 'FindResourceA', 'LoadResource', 'LockResource',
        'GetProcAddress', 'ExitProcess'] },
    data: { name: [...Buffer.from('COMCTL32.DLL'), 0], library: 8, found: 8, dialog: 8, size: 8,
        export: [...Buffer.from('InitCommonControls'), 0] },
}, w=>{
    // Its resource first, before anything of it was asked for.
    w.call('LoadLibraryA', [at('name')]);
    w.keep('library');
    w.call('FindResourceA', [held('library'), id, RT_DIALOG]);
    w.keep('found');
    w.test();
    w.jump('jz', 'none');
    w.call('LoadResource', [held('library'), held('found')]);
    w.keep('dialog');
    w.call('LockResource', [held('dialog')]);
    w.put(0x0f, 0xb7, 0x40, POINT_SIZE); // movzx eax, word ptr [eax + POINT_SIZE]
    w.keep('size');
    w.call('GetProcAddress', [held('library'), at('export')]);
    w.test();
    w.jump('jz', 'none');
    w.call('ExitProcess', [held('size')]);
    w.label('none');
    w.call('ExitProcess', [0xdead]);
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [id, what] of /** @type {const} */ ([[1006, 'sheet'], [1020, 'wizard']]))
    {
        test(`the ${what}'s dialog is in comctl32.dll, of eight points, ${bits} bits`, async t=>{
            const app = await createApp({ executable: program(bits, id), exitNotice: false });
            t.after(()=>app.dispose());
            assert.equal(await app.run({ timeoutMs: 60_000 }), 8);
        });
    }
}

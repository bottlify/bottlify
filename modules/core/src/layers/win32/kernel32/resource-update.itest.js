/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The handle of a resource update as a program of either width finds it: memory GlobalLock
 * opens, the file's name in it, gone once the update ends. The exit code says the check
 * that failed; 0, none.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { at, held, run, widthProgram } from '../../../../../../tools/fixtures/width-program.mjs';

const TARGET = 'C:\\target.exe';
/** As the program names it: what the handle holds, though the file is found by its full path. */
const GIVEN = '\\target.exe';
const GMEM_INVALID_HANDLE = 0x8000;

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`an update's handle is global memory holding the file's name, ${bits}-bit`, async()=>{
        const executable = widthProgram(bits, {
            imports: { 'KERNEL32.dll': ['BeginUpdateResourceW', 'GlobalLock', 'GlobalFlags',
                'EndUpdateResourceW', 'lstrcmpW', 'ExitProcess'] },
            data: { path: [...Buffer.from(`${GIVEN}\0`, 'utf16le')], update: 8, kept: 8 },
        }, w=>{
            let checks = 0;
            /** EAX is zero or not, or the program ends with the check's number. */
            const expect = (/** @type {boolean} */ zero)=>{
                const next = `next ${++checks}`;
                w.test();
                w.jump(zero ? 'jz' : 'jnz', next);
                w.call('ExitProcess', [checks]);
                w.label(next);
            };
            w.call('BeginUpdateResourceW', [at('path'), 0]);
            w.keep('update');
            expect(false);
            w.call('GlobalLock', [held('update')]);
            expect(false);
            // mov eax, [eax+24] / mov rax, [rax+48]
            w.put(...bits === 64 ? [0x48, 0x8b, 0x40, 0x30] : [0x8b, 0x40, 0x18]);
            w.keep('kept');
            w.call('GlobalLock', [held('kept')]);
            w.keep('kept');
            expect(false);
            w.call('lstrcmpW', [held('kept'), at('path')]);
            expect(true);
            w.call('EndUpdateResourceW', [held('update'), 1]);
            expect(false);
            w.call('EndUpdateResourceW', [held('update'), 1]);
            expect(true);
            w.call('GlobalFlags', [held('update')]);
            w.put(0x2d, GMEM_INVALID_HANDLE & 0xff, GMEM_INVALID_HANDLE >> 8, 0, 0); // sub eax
            expect(true);
            w.call('ExitProcess', [0]);
        });
        assert.equal((await run(executable, /^$/,
            { files: [{ path: TARGET, bytes: executable }] })).code, 0);
    });
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A file read into, or written from, memory the program closed: refused whole before a byte moves,
 * as Wine's kernel32 file test has it of Windows (`test_ReadFile` past `test passing protected
 * memory as buffer`), by the Win32 calls and by the native ones, at both widths.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, held, run, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const [NOACCESS, READONLY, READWRITE, GUARDED] = [1, 2, 4, 0x104];
const [INVALID_HANDLE, NO_ACCESS, INVALID_USER_BUFFER] = [6, 998, 1784];
const [ACCESS_VIOLATION, NT_INVALID_USER_BUFFER] = [0xc0000005, 0xc00000e8];
/** Two halves of a buffer, 8 KiB each, at a place of its own. */
const [LOW, HALF] = [0x20000000, 0x2000];
const HIGH = LOW + HALF;

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a transfer to or from closed pages is refused before it begins, at ${bits} bits`,
        { timeout: 60_000 }, async()=>{
            /** What each fold has to be, and what it is of. @type {[string, number][]} */
            const expected = [];
            const executable = widthProgram(bits, {
                imports: { 'KERNEL32.dll': ['CreateFileA', 'VirtualAlloc', 'VirtualProtect',
                    'WriteFile', 'ReadFile', 'SetFilePointer', 'GetFileSize', 'GetLastError',
                    'SetLastError', 'ExitProcess'], 'ntdll.dll': ['NtReadFile', 'NtWriteFile'] },
                data: { file: 8, moved: 8, was: 8, block: 16 },
                text: { name: 'C:\\transfer.bin' },
            }, w=>{
                /** @param {string} what @param {number} value */
                const says = (what, value)=>{
                    w.fold();
                    expected.push([what, value]);
                };
                /** @param {number} from @param {number} protection */
                const protect = (from, protection)=>{
                    w.call('VirtualProtect', [from, HALF, protection, at('was')]);
                    says('protected', 1);
                };
                /**
                 * @param {'ReadFile' | 'WriteFile'} name @param {number} buffer
                 * @param {number} length @param {number} error  0 for one that goes through
                 * @param {any} [file]
                 */
                const transfer = (name, buffer, length, error, file = held('file'))=>{
                    w.store('moved', 0, 77);
                    w.call('SetLastError', [0]);
                    w.call(name, [file, buffer, length, at('moved'), 0]);
                    says(`${name} of 0x${buffer.toString(16)}`, error === 0 ? 1 : 0);
                    w.call('GetLastError');
                    says('its error', error);
                    w.foldWord('moved');
                    expected.push(['its count', error === 0 ? length : 0]);
                };
                /** @param {number} to */
                const seek = to=>w.call('SetFilePointer', [held('file'), to, 0, 0]);
                w.call('CreateFileA', [at('name'), 0xc0000000, 0, 0, 2, 0, 0]);
                w.keep('file');
                w.call('VirtualAlloc', [LOW, 2 * HALF, 0x3000, READWRITE]);
                says('allocated', LOW);
                transfer('WriteFile', LOW, 2 * HALF, 0);

                protect(HIGH, NOACCESS);
                transfer('WriteFile', LOW, 2 * HALF, INVALID_USER_BUFFER);
                transfer('WriteFile', LOW, 2 * HALF, INVALID_HANDLE, 0xdead);
                transfer('WriteFile', HIGH, 0, 0);
                w.call('GetFileSize', [held('file'), 0]);
                says('nothing more in the file', 2 * HALF);
                seek(0);
                transfer('ReadFile', LOW, 2 * HALF, NO_ACCESS);
                // The part that is open is not read either, nor the pointer moved.
                transfer('ReadFile', LOW, HALF, 0);
                // At the end of the file, with nothing to move.
                seek(2 * HALF);
                transfer('ReadFile', LOW, 2 * HALF, NO_ACCESS);

                protect(LOW, READONLY);
                seek(0);
                transfer('ReadFile', LOW, HALF, NO_ACCESS);
                transfer('WriteFile', LOW, HALF, 0);

                /** @param {string} name @param {number} buffer @param {number} status */
                const native = (name, buffer, status)=>{
                    w.store('block', 0, 77);
                    w.call(name, [held('file'), 0, 0, 0, at('block'), buffer, HALF, 0, 0]);
                    says(name, status);
                    w.foldWord('block');
                    expected.push(['its status block', status === 0 ? 0 : 77]);
                };
                seek(0);
                native('NtReadFile', LOW, ACCESS_VIOLATION);
                native('NtReadFile', HIGH, ACCESS_VIOLATION);
                native('NtWriteFile', HIGH, NT_INVALID_USER_BUFFER);
                native('NtWriteFile', LOW, 0);
                protect(LOW, READWRITE);
                native('NtReadFile', LOW, 0);
                // As at a stack's, where the kernel's touch grows it.
                protect(HIGH, GUARDED);
                transfer('WriteFile', LOW, 2 * HALF, 0);
                w.exit();
            });
            const { code } = await run(executable, /never/);
            assert.equal(code, expected.reduce((sum, [, one])=>
                (Math.imul(sum, 31) + one) >>> 0, 0), JSON.stringify(expected));
        });
}

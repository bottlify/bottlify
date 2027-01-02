/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * NtFreeVirtualMemory(MEM_RELEASE) of part of an allocation, by a program of either width: the
 * pages named go and the rest stays the program's, as it was. What was left was given back
 * with them, and the program's next read of its own memory was a fault.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { at, run, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const SPAN = 0x10000;
/** Where the program writes before the release, and looks after it. */
const PLACES = [0, 0x2000, 0x4000, 0xf000];
/** What lies at a place of them. @param {number} place */
const mark = place=>0x5a00 + (place >> 12);

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [from, size] of [[0x1000, 0x1000], [0, 0x1000], [0x8000, 0x8000]])
    {
        test(`a release of 0x${size.toString(16)} at 0x${from.toString(16)} leaves the rest, ${
            bits}-bit`, async()=>{
            const left = PLACES.filter(place=>place < from || place >= from + size);
            const executable = widthProgram(bits, {
                imports: { 'KERNEL32.dll': ['VirtualAlloc', 'ExitProcess'],
                    'ntdll.dll': ['NtFreeVirtualMemory'] },
                data: { base: 8, part: 8, size: 8 },
            }, w=>{
                w.call('VirtualAlloc', [0, SPAN, 0x3000, 4]); // MEM_COMMIT | MEM_RESERVE, READWRITE
                w.keep('base');
                w.keep('part');
                PLACES.forEach(place=>w.storeThrough('base', place, mark(place)));
                w.add('part', from);
                w.store('size', 0, size);
                w.call('NtFreeVirtualMemory', [0xffffffff, at('part'), at('size'), 0x8000]);
                w.test();
                w.jump('jnz', 'wrong');
                for (const place of left)
                {
                    w.load('base');
                    w.put(0x81, 0xb8, ...new Uint8Array(Uint32Array.of(place, mark(place)).buffer));
                    w.jump('jnz', 'wrong'); // cmp dword [eax+place], mark
                    w.storeThrough('base', place, 1);
                }
                w.call('ExitProcess', [7]);
                w.label('wrong');
                w.call('ExitProcess', [1]);
            });
            assert.equal((await run(executable, /^$/)).code, 7);
        });
    }
}

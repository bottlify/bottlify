/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A heap's block reads PAGE_READWRITE to VirtualQuery, as on Windows, and what a program wrote
 * there still runs: one made before data execution prevention makes code in its heap and never
 * asks for it, and VirtualProtect gives one that does what it asked.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const WRONG = 0x1000;

/** @param {32 | 64} bits */
const program = bits=>{
    const protect = bits === 64 ? 36 : 20;
    return widthProgram(bits, {
        imports: { 'KERNEL32.dll': ['GetProcessHeap', 'HeapAlloc', 'VirtualQuery', 'VirtualProtect',
            'ExitProcess'] },
        data: { heap: 8, block: 8, about: 48, old: 8 },
    }, w=>{
        const is = (/** @type {() => void} */ compares, /** @type {number} */ what)=>{
            compares();
            w.jump('jnz', `wrong ${what}`);
        };
        /**
         * The block called, a routine that answers `value`, and its answer compared.
         *
         * @param {number} value
         */
        const runs = value=>{
            w.storeThrough('block', 0, 0xb8 | value << 8); //      mov eax, value; ret
            w.storeThrough('block', 4, 0xc300);
            w.load('block');
            w.put(0xff, 0xd0, 0x83, 0xf8, value); //               call eax; cmp eax, value
        };
        const asks = ()=>w.call('VirtualQuery', [held('block'), at('about'),
            bits === 64 ? 48 : 28]);
        w.call('GetProcessHeap');
        w.keep('heap');
        w.call('HeapAlloc', [held('heap'), 0, 100]);
        w.keep('block');
        asks();
        is(()=>w.compare('about', protect, 4), 1);
        is(()=>runs(0x11), 2);
        w.call('VirtualProtect', [held('block'), 100, 0x40, at('old')]);
        is(()=>w.compare('old', 0, 4), 3);
        asks();
        is(()=>w.compare('about', protect, 0x40), 4);
        is(()=>runs(0x22), 5);
        w.call('ExitProcess', [0x77]);
        for (let what = 1; what <= 5; what++)
        {
            w.label(`wrong ${what}`);
            w.call('ExitProcess', [WRONG + what]);
        }
    });
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a heap's block is data to VirtualQuery and what lies there runs, ${bits} bits`,
        { timeout: 60_000 }, async()=>{
            const app = await createApp({ executable: program(bits), exitNotice: false });
            try
            {
                const said = (await app.run({ timeoutMs: 30_000 })) >>> 0;
                assert.equal(`0x${said.toString(16)}`, '0x77');
            }
            finally
            {
                await app.dispose();
            }
        });
}

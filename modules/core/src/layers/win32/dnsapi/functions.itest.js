/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that imports dnsapi.dll and hid.dll's parser, at both widths: a name asked of the
 * network's resolver while the program waits, its record read where it was laid, and freed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, held, run, widthProgram } from '../../../../../../tools/fixtures/width-program.mjs';
import { DNS_RECORD } from './functions.js';

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a program resolves a name by DnsQuery and finds no HID device, ${bits}-bit`, async()=>{
        const RECORD = DNS_RECORD.at(bits === 64 ? 8 : 4);
        const program = widthProgram(bits, {
            imports: { 'KERNEL32.dll': ['ExitProcess', 'RtlMoveMemory'],
                'DNSAPI.dll': ['DnsQuery_A', 'DnsFree'],
                'HID.DLL': ['HidP_GetButtonCaps', 'HidP_GetValueCaps', 'HidP_GetData',
                    'HidP_MaxDataListLength'] },
            data: { answer: 8, record: RECORD.SIZE, count: 8 },
            text: { name: 'example.org', nobody: 'nobody.example' },
        }, w=>{
            w.call('DnsQuery_A', [at('name'), 1, 0, 0, at('answer'), 0]);
            w.fold();
            w.call('RtlMoveMemory', [at('record'), held('answer'), RECORD.SIZE]);
            w.foldWord('record', RECORD.wType);
            w.foldWord('record', RECORD.Data);
            w.call('DnsFree', [held('answer'), 1]);
            w.call('DnsQuery_A', [at('nobody'), 1, 0, 0, at('answer'), 0]);
            w.fold();
            w.foldWord('answer');
            w.call('HidP_GetButtonCaps', [0, at('record'), at('count'), 0]);
            w.fold();
            w.call('HidP_GetValueCaps', [0, at('record'), at('count'), 0]);
            w.fold();
            w.call('HidP_GetData', [0, at('record'), at('count'), 0, 0, 0]);
            w.fold();
            w.call('HidP_MaxDataListLength', [0, 0]);
            w.fold();
            w.exit();
        });
        /** @type {string[]} */
        const asked = [];
        const { code } = await run(program, /^$/, { win32: { network: {
            resolve: async(/** @type {string} */ name)=>{
                asked.push(name);
                await new Promise(resolve=>setTimeout(resolve, 5));
                return name === 'example.org' ? [0x5db8d822] : [];
            } } } });
        const refused = 0xc0110001;
        // The type A and its length of four, then the address, its first octet lowest.
        const folded = [0, 4 << 16 | 1, 0x22d8b85d, 9003, 0, refused, refused, refused, 0]
            .reduce((sum, value)=>Math.imul(sum, 31) + value | 0, 0) >>> 0;
        assert.equal(code, folded);
        assert.deepEqual(asked, ['example.org', 'nobody.example']);
    });
}

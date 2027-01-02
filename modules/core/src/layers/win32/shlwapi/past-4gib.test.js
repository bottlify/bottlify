/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The calls that answer a place in the caller's own string, at the same distance from its
 * start wherever the string lies: below 2 GiB, or where a 64-bit image with no relocations
 * keeps its strings.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { encodeAnsi } from '../kernel32/locale.js';
import { createShlwapiFunctions } from './functions.js';

const TEXT = 'C:\\one\\two.txt arg';
const PART = 'two';
/** Each call over the string at `text`, and how many characters in its answer lies. */
const CALLS = /** @type {[string, (text: number, part: number, end: number) => number[], number][]} */ ([
    ['StrChr', text=>[text, 'o'.charCodeAt(0)], 3],
    ['StrChrI', text=>[text, 'O'.charCodeAt(0)], 3],
    ['StrRChr', (text, _, end)=>[text, end, 'o'.charCodeAt(0)], 9],
    ['StrRChrI', (text, _, end)=>[text, end, 'O'.charCodeAt(0)], 9],
    ['StrStr', (text, part)=>[text, part], 7],
    ['StrStrI', (text, part)=>[text, part], 7],
    ['StrRStrI', (text, part, end)=>[text, end, part], 7],
    ['StrPBrk', (text, part)=>[text, part], 3],
    ['PathFindNextComponent', text=>[text], 3],
    ['PathGetArgs', text=>[text], 15],
    ['PathFindFileName', text=>[text], 7],
    ['PathFindExtension', text=>[text], 10],
    ['PathSkipRoot', text=>[text], 3],
]);

for (const base of [0x100000, 0x140000000])
{
    test(`a place in the caller's string is answered whole, the string at 0x${base.toString(16)}`,
        ()=>{
            const bytes = new Uint8Array(0x1000);
            const fns = /** @type {any} */ (createShlwapiFunctions(/** @type {any} */ ({
                guest: guestOver(bytes, 8, [], 0, base), setLastError(){} })));
            /** @type {[string, number][]} */
            const seen = [];
            for (const wide of [false, true])
            {
                const unit = wide ? 2 : 1;
                const put = (/** @type {number} */ at, /** @type {string} */ text)=>
                    bytes.set(wide ? Buffer.from(`${text}\0`, 'utf16le')
                        : encodeAnsi(`${text}\0`), at);
                put(0x100, TEXT);
                put(0x200, PART);
                const text = base + 0x100;
                for (const [name, args] of CALLS)
                {
                    const answer = fns[name + (wide ? 'W' : 'A')].handler(
                        args(text, base + 0x200, text + TEXT.length * unit));
                    seen.push([name, (answer - text) / unit]);
                }
            }
            const expected = CALLS.map(([name, , at])=>[name, at]);
            assert.deepEqual(seen, [...expected, ...expected]);
        });
}

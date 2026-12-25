/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The C++ library's files in the guest (`inguest-files.js`) answer, and call
 * kernel32, as their JavaScript through the i386 and the x86-64: which
 * arguments the export was given, and what is made of its answer and of the
 * last error. The files themselves are `vc2013.itest.js`'s.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codeWith } from './guest-code.js';
import { COMPILED } from './inguest-files.calls.js';
import * as sources from './inguest-files.js';
import { CALLBACK, DATA, equivalence } from '../../../../scripts/guest-code/equivalence.mjs';

/** Where the stand-ins keep the export's arguments, find its answer and the last error. */
const [ASKED, ANSWER, ERROR] = [DATA, DATA + 0x10, DATA + 0x14];
const LAST_ERROR = CALLBACK + 0x40;
const NARROW = 87;

const word = (/** @type {number} */ at)=>[at & 0xff, at >>> 8 & 0xff, at >>> 16 & 0xff, at >>> 24];
/** The export of `count` arguments, and GetLastError after it. @param {number} count */
const standIn = count=>{
    const padded = (/** @type {number[]} */ code, /** @type {number[]} */ last)=>
        [...code, ...new Array(LAST_ERROR - CALLBACK - code.length).fill(0xcc), ...last];
    const kept = [...Array(count).keys()];
    return {
        // mov eax, [esp+4+4i]; mov [ASKED+4i], eax; ...; mov eax, [ANSWER]; ret 4n
        callback: padded([...kept.flatMap(i=>[0x8b, 0x44, 0x24, 4 + 4 * i, 0xa3,
            ...word(ASKED + 4 * i)]), 0xa1, ...word(ANSWER), 0xc2, 4 * count, 0],
        [0xa1, ...word(ERROR), 0xc3]),
        // mov [ASKED+4i], ecx, edx, r8d; mov eax, [ANSWER]; ret
        callback64: padded([...kept.flatMap(i=>[...[[0x89, 0x0c], [0x89, 0x14],
            [0x44, 0x89, 0x04]][i], 0x25, ...word(ASKED + 4 * i)]),
        0x8b, 0x04, 0x25, ...word(ANSWER), 0xc3], [0x8b, 0x04, 0x25, ...word(ERROR), 0xc3]),
        call: (/** @type {Uint8Array} */ memory, /** @type {number} */ fn,
            /** @type {number[]} */ args)=>
        {
            const view = new DataView(memory.buffer, memory.byteOffset);
            if (fn === LAST_ERROR)
            {
                return view.getUint32(ERROR, true);
            }
            assert.equal(fn, CALLBACK);
            assert.equal(args.length, count);
            args.forEach((each, i)=>view.setUint32(ASKED + 4 * i, each, true));
            return view.getUint32(ANSWER, true);
        },
    };
};

/**
 * What each function calls, and what it makes of an answer, or of none and its last error.
 *
 * @type {[string, number, (args: number[]) => number[], (error: number) => number, number,
 *     boolean][]}
 */
const FUNCTIONS = [
    ['copyFile', 3, ([from, to, fail])=>[from, to, fail & 0xff], error=>error, 0, true],
    ['moveFile', 2, ([from, to])=>[from, to], error=>error, 0, true],
    ['linkFile', 3, ([existing, link])=>[link, existing, 0], error=>error, 0, true],
    ['removeFile', 1, ([name])=>[name], error=>error, 0, false],
    ['makeDirectory', 2, ([name])=>[name, 0], error=>(error === 183 ? 0 : -1), 1, false],
    ['removeDirectory', 1, ([name])=>[name], ()=>0, 1, false],
];

for (const noName of [0, NARROW])
{
    test(`each answers what kernel32 did, a null name ${noName === 0 ? 'asked about too'
        : 'refused where there are two'}`, ()=>{
        const addresses = { EXPORT: CALLBACK, LAST_ERROR, NO_NAME: noName };
        [sources.EXPORT[0], sources.LAST_ERROR[0], sources.NO_NAME[0]] = [CALLBACK, LAST_ERROR,
            noName];
        const placed = (/** @type {32 | 64} */ bits)=>/** @type {any} */ (Object.fromEntries(
            Object.entries(COMPILED).map(([name, fn])=>[name, { ...fn.at(bits),
                code: codeWith(fn, bits === 64 ? 8 : 4, addresses) }])));
        const { same } = equivalence(placed(32), sources, undefined, placed(64));
        for (const [name, count, asked, failed, done, two] of FUNCTIONS)
        {
            const double = standIn(count);
            for (const answer of [1, 0])
            {
                for (const error of [2, 183])
                {
                    for (const args of [[0x5000, 0x6000, 0xabcd01], [0x5000, 0x6000, 0xabcd00],
                        [0, 0x6000, 1], [0x5000, 0, 1]])
                    {
                        const input = args.slice(0, name === 'copyFile' ? 3 : two ? 2 : 1);
                        const bytes = [...new Array(16).fill(0xee), ...word(answer),
                            ...word(error)];
                        const { eax, data } = same(name, { stack: input,
                            memory: [[DATA, bytes]] }, double);
                        const refused = noName !== 0 && two && input.slice(0, 2).includes(0);
                        assert.equal(eax | 0, refused ? NARROW : answer ? done : failed(error),
                            `${name}(${input}), ${answer}, ${error}`);
                        const view = new DataView(data.buffer, data.byteOffset);
                        assert.deepEqual(asked(input).map((_, i)=>view.getUint32(4 * i, true)),
                            refused ? asked(input).map(()=>0xeeeeeeee) : asked(input));
                    }
                }
            }
        }
    });
}

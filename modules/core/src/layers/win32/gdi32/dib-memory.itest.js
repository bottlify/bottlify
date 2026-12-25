/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What GDI draws into a DIB section is what the program reads through the pointer it was given,
 * at either width and wherever the section's memory lies.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { JOURNAL, programOf, wordsOf } from '../../../../../../tools/fixtures/file-programs.mjs';

const GDI = 'GDI32.dll';
const PATCOPY = 0x00f00021;
const OBJ_BITMAP = 7;

/** @param {number} seed @returns {(most: number) => number} whole numbers below `most` */
function dice(seed){
    let state = seed;
    return most=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 0x1_0000_0000 * most);
    };
}

/**
 * A program that makes sections of random sizes and lets some go, so that new ones lie where
 * old ones were, fills each with a colour and sums its bits, and what each sum has to be.
 *
 * @param {32 | 64} bits @param {number} seed
 */
function churned(bits, seed){
    const roll = dice(seed);
    /** @type {import('../../../../../../tools/fixtures/file-programs.mjs').Step[]} */
    const steps = [{ call: 'VirtualAlloc', with: [0, 0x1000, 0x1000, 4], into: 'info' },
        { call: 'CreateCompatibleDC', dll: GDI, with: [0], into: 'dc' },
        { call: 'GetCurrentObject', dll: GDI, with: [{ of: 'dc' }, OBJ_BITMAP], into: 'first' }];
    /** @type {number[]} */
    const sums = [];
    /** @type {number[]} */
    const live = [];
    for (let index = 0; index < 60; index++)
    {
        if (live.length > 0 && roll(5) < 2)
        {
            const [gone] = live.splice(roll(live.length), 1);
            steps.push({ call: 'DeleteObject', dll: GDI, with: [{ of: `bitmap${gone}` }] });
            continue;
        }
        const [width, height, colour] = [20 + roll(600), 20 + roll(400), 1 + roll(255)];
        [40, width, height, 1 | 32 << 16, 0, 0, 0, 0, 0, 0].forEach((value, word)=>
            steps.push({ poke: 'info', at: word * 4, value }));
        steps.push({ call: 'CreateDIBSection', dll: GDI, with: [{ of: 'dc' }, { of: 'info' }, 0,
            { to: `v:bits${index}` }, 0, 0], into: `bitmap${index}` },
        { call: 'SelectObject', dll: GDI, with: [{ of: 'dc' }, { of: `bitmap${index}` }] },
        { call: 'CreateSolidBrush', dll: GDI, with: [colour], into: 'brush' },
        { call: 'SelectObject', dll: GDI, with: [{ of: 'dc' }, { of: 'brush' }] },
        { call: 'PatBlt', dll: GDI, with: [{ of: 'dc' }, 0, 0, width, height, PATCOPY] },
        { call: 'GdiFlush', dll: GDI, with: [] },
        { sweep: `bits${index}`, at: 0, stride: 4, count: width * height },
        { call: 'SelectObject', dll: GDI, with: [{ of: 'dc' }, { of: 'first' }] });
        // A COLORREF of red alone is 0x00RR0000 in the bitmap.
        sums.push(colour * 0x10000 * width * height % 2 ** 32);
        live.push(index);
        if (roll(3) === 0)
        {
            steps.push({ call: 'VirtualAlloc', with: [0, 0x10000 * (1 + roll(4)), 0x3000, 4],
                into: 'between' });
        }
    }
    return { program: programOf(bits, steps), sums };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a ${bits}-bit program reads in its DIB sections what GDI drew there`,
        { timeout: 120_000 }, async()=>{
            for (const seed of [7919, 15838, 23757])
            {
                const { program, sums } = churned(bits, seed);
                const app = await createApp({ executable: program });
                try
                {
                    assert.equal(await app.run({ timeoutMs: 100_000 }), 0);
                    assert.deepEqual(wordsOf(await app.files.read(JOURNAL)), sums, `seed ${seed}`);
                }
                finally
                {
                    await app.dispose();
                }
            }
        });
}

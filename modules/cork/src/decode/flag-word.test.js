/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flagWordOf, flagsApart, flagsChanged, flagsDefined, flagsRead, flagsUndefined,
    flagsWritten } from './flag-word.js';
import { AF, ARITH_FLAGS, CF, DF, OF, PF, SF, ZF } from './flag-bits.js';
import * as table from './table.js';

const { TF } = table;
const SEVEN = [CF, PF, AF, ZF, SF, OF, DF];

test('every set of the seven flags comes back from the word as it went in, in each place', ()=>{
    for (let bits = 0; bits < 128; bits++)
    {
        const mask = SEVEN.reduce((all, flag, k)=>all | (bits >> k & 1 ? flag : 0), 0);
        const other = (ARITH_FLAGS | DF) & ~mask;
        const read = { flags: flagWordOf({ r: mask, w: other, u: 0 }) };
        assert.deepEqual([flagsRead(read), flagsWritten(read), flagsUndefined(read)],
            [mask, other, 0]);
        const left = { flags: flagWordOf({ r: 0, w: ARITH_FLAGS, u: mask }) };
        assert.deepEqual([flagsRead(left), flagsWritten(left), flagsUndefined(left)],
            [0, ARITH_FLAGS, mask]);
        assert.equal(flagsDefined(left), ARITH_FLAGS & ~mask);
        assert.equal(flagsChanged(left), ARITH_FLAGS | mask);
        assert.equal(flagsApart(read, mask), mask === 0);
    }
});

/** Every entry of the decoder's maps, however deep. @param {any} at @param {Set<any>} met
 * @returns {import('./table.js').Entry[]} */
function entriesOf(at, met){
    if (at === null || typeof at !== 'object' || met.has(at))
    {
        return [];
    }
    met.add(at);
    return typeof at.op === 'string' && at.flags !== undefined ? [at]
        : (at instanceof Map ? [...at.values()] : Object.values(at))
            .flatMap(one=>entriesOf(one, met));
}

test('each entry of the decoder\'s table is told whole by its word', ()=>{
    const entries = entriesOf({ ...table }, new Set());
    assert.ok(entries.length > 900, `${entries.length} entries met`);
    for (const { op, flags } of entries)
    {
        const one = { flags: flagWordOf(flags) };
        assert.deepEqual([flagsRead(one), flagsWritten(one), flagsUndefined(one)],
            [flags.r, flags.w, flags.u], op);
    }
});

test('a flag the word has no bit for is refused, not dropped', ()=>{
    for (const place of ['r', 'w', 'u'])
    {
        assert.throws(()=>flagWordOf({ r: 0, w: 0, u: 0, [place]: TF }), /no bit for the flags/);
    }
});

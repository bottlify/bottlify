/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the two ways into a long-mode region (`doorstep`): its registers read by a wasm
 * function, or handed over by JavaScript. Seeded programs left and entered every few
 * instructions run by each as the interpreter runs them, in a memory32 and past 4 GiB of a
 * memory64. Entries that a relink moved are `transfer-owner.test.js`'s, by the doorstep too.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, load, machine, nested, pool, program, run } from '../testing/long-machine.js';

const instructions = pool();
const PROGRAMS = Array.from({ length: 40 }, (_, seed)=>(seed % 2 ? nested(instructions, seed + 1)
    : program(instructions, seed + 1, 6)));

for (const doorstep of [true, false])
{
    for (const memory64 of [false, true])
    {
        test(`${doorstep ? 'by the doorstep' : 'from JavaScript'}${
            memory64 ? ', in a memory64' : ''}: as interpreted`, ()=>{
            const { failures, stats } = compare(PROGRAMS, { budget: 5, config: { doorstep },
                ...memory64 ? { space: 2 ** 33, high: 2 ** 32, memory64 } : {} });
            assert.deepEqual(failures.slice(0, 5), [], `${failures.length} differences`);
            assert.ok(stats.translated > stats.interpreted, JSON.stringify(stats));
        });
    }
}

test('an entry by the doorstep reads no register as a bigint, one from JavaScript four', ()=>{
    const read = DataView.prototype.getBigInt64;
    const reads = [true, false].map(doorstep=>{
        const m = machine({ config: { doorstep } });
        load(m, PROGRAMS[0]);
        let count = 0;
        DataView.prototype.getBigInt64 = function(/** @type {number} */ at, /** @type {any} */ little){
            count++;
            return read.call(this, at, little);
        };
        try
        {
            run(m, true, 5);
        }
        finally
        {
            DataView.prototype.getBigInt64 = read;
        }
        return count;
    });
    assert.equal(reads[0], 0);
    assert.ok(reads[1] > 0 && reads[1] % 4 === 0, `${reads}`);
});

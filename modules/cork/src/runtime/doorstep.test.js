/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the two ways into a region (`doorstep`): its registers read by a wasm
 * function, or handed over by JavaScript. Seeded programs left and entered every few
 * instructions run by each as the interpreter runs them, in a memory32 and past 4 GiB of a
 * memory64. Entries that a relink moved are `transfer-owner.test.js`'s, by the doorstep too.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { machine as machine32, piece, random } from '../testing/seeded-pieces.js';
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

/**
 * Seeded entries of 32-bit regions, at their starts and in their loops, left every few
 * instructions: what each leaves, and how often JavaScript read a register for an entry.
 * @param {boolean} doorstep @param {boolean} placed  the process's range carried in ebx's place
 */
async function entries32(doorstep, placed){
    const m = machine32({ doorstep }, { placed });
    const next = random(7);
    const word = ()=>Math.floor(next() * 2 ** 32);
    const starts = Array.from({ length: 12 }, (_, i)=>{
        const at = 0x2000 + i * 0x40;
        const { code, loop } = piece(word() | 0, 9, word() | 0);
        // The last instruction of the loop's head reads edx too: add ebx, edx; hlt.
        m.write(at, [...code.slice(0, -1), 0x01, 0xd3, 0xf4]);
        return [at, at + loop];
    }).flat();
    starts.forEach(at=>m.runtime.noteHot(at, 0, 64));
    for (let turn = 0; turn < 60 && starts.some(at=>m.runtime.entryOf(at) < 0); turn++)
    {
        await m.runtime.translatePending();
    }
    const first = m.layout.regs;
    const read = DataView.prototype.getInt32;
    let reads = 0;
    DataView.prototype.getInt32 = function(/** @type {number} */ at, /** @type {any} */ little){
        reads += at >= first && at < first + 16 ? 1 : 0;
        return read.call(this, at, little);
    };
    try
    {
        const left = Array.from({ length: 400 }, ()=>{
            const at = starts[Math.floor(next() * starts.length)];
            for (const reg of [0, 1, 2, 3])
            {
                m.setReg(reg, reg === 1 ? 1 + word() % 9 : word());
            }
            const { kind, retired } = m.runtime.run(m.runtime.entryOf(at), 1 + word() % 30);
            return [at, kind, retired, m.eip(), ...[0, 1, 2, 3].map(reg=>m.reg(reg))].join(' ');
        });
        return { left, reads };
    }
    finally
    {
        DataView.prototype.getInt32 = read;
    }
}

for (const placed of [false, true])
{
    test(`a 32-bit region is entered alike both ways, and by the doorstep with no register read${
        ''} in JavaScript${placed ? ', its range placed' : ''}`, async()=>{
        // Each past 30 bits was an object in Chrome: 330 MB of a load of System Shock.
        const by = await entries32(true, placed);
        const from = await entries32(false, placed);
        assert.deepEqual(by.left, from.left);
        assert.ok(new Set(by.left.map(one=>one.split(' ')[1])).size > 1, 'left in more ways');
        assert.equal(by.reads, 0);
        assert.equal(from.reads, by.left.length * (placed ? 3 : 4));
    });
}

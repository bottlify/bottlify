/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The registers, the flag record and the flags word at the ways out of a region
 * and back from its calls beside the interpreter. A way out stores only what
 * some way to it wrote since the state block last held it, and a call's return
 * reloads only what is read before it is written after it (`planPaths` in
 * region.js): seeded programs of functions that write registers on some paths
 * and not others, under branches, in frames, before and after their calls,
 * that return early, call one another directly and through a register, and a
 * loop calling them that reads, writes and leaves those registers alone after
 * each call -- run with budgets that end the runs at every kind of way out and
 * with one that does not, translated and interpreted, must leave the same
 * memory, registers, flags and instruction count.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMachine } from '../machine.js';
import { CODE, DATA, STACK, pathProgram } from '../testing/path-programs.js';

const REGISTERS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi', 'eip', 'eflags'];

/**
 * @param {{ at: number, code: number[] }[]} pieces @param {Record<string, unknown>} config
 */
async function runProgram(pieces, config){
    const m = createMachine({ ramSize: 16 << 20, config: { hotThreshold: 2, leafCalls: false,
        ...config } });
    try
    {
        for (const { at, code } of pieces)
        {
            m.load(at, code);
        }
        m.setReg('esp', STACK);
        m.setReg('eip', CODE);
        const stop = await m.run({ maxInstructions: 2_000_000 });
        const { mechanisms } = /** @type {{ mechanisms?: Record<string, number> }} */ (
            m.diagnostics());
        return {
            stop: { reason: stop.reason, retired: stop.retired },
            data: [...m.read(DATA, 0x18c)],
            // AF is left undefined by the logical operations, and the two ways need not agree.
            registers: Object.fromEntries(REGISTERS.map(name=>[name,
                name === 'eflags' ? m.reg(name) & ~0x10 : m.reg(name)])),
            translated: stop.translated,
            returned: mechanisms?.RET_TO_CALL ?? 0,
        };
    }
    finally
    {
        m.dispose();
    }
}

for (const [first, budget] of /** @type {[number, number][]} */ ([
    [1, 10_000_000], [401, 37], [801, 113]]))
{
    test(`registers at ways out and back from calls leave what the interpreter leaves (seeds ${
        first}.., budget ${budget})`, async()=>{
        let translated = 0;
        let returned = 0;
        for (let seed = first; seed < first + 100; seed++)
        {
            const pieces = pathProgram(seed * 7919);
            const interpreted = await runProgram(pieces, { translate: false });
            assert.equal(interpreted.stop.reason, 'halt', `seed ${seed} halts`);
            // Callees formed in and called apart, and every call apart with its
            // profile counts, which say how many `ret`s came back to a wasm call.
            for (const config of [{}, { formDepth: 0, blockProfile: true }])
            {
                const ran = await runProgram(pieces, { yieldChunk: budget, ...config });
                assert.deepEqual({ ...ran, translated: 0, returned: 0 },
                    { ...interpreted, returned: 0 }, `seed ${seed}, ${JSON.stringify(config)}`);
                translated += ran.translated > 0 ? 1 : 0;
                returned += ran.returned;
            }
        }
        assert.ok(translated > 150, `${translated} runs ran translated code`);
        assert.ok(returned > 1000, `${returned} returns to a wasm call`);
    });
}

/** The repeated string instructions: each width, through ds and fs, `repe` and `repne`. */
const REPEATED = Object.entries({ movs: 0xa4, stos: 0xaa, lods: 0xac, scas: 0xae, cmps: 0xa6 })
    .flatMap(([op, code])=>[1, 2, 4].flatMap(size=>[[], [0x64]].flatMap(segment=>
        (code === 0xa6 || code === 0xae ? [0xf3, 0xf2] : [0xf3]).map(repeat=>({
            name: `${segment.length ? 'fs: ' : ''}${repeat === 0xf2 ? 'repne' : 'rep'} ${op}${
                size * 8}`, op, size, differing: repeat === 0xf2,
            code: [...segment, repeat, ...size === 2 ? [0x66] : [], size === 1 ? code : code + 1],
        })))));

for (const callReturn of [true, false])
{
    test('a repeated string that faults part-way leaves its count and pointers as far as it got'
        + (callReturn ? '' : ', calls not wasm calls'), async()=>{
        const RAM = 16 << 20, RUNS = 8, COUNT = 500, SOURCE = DATA + 0x14000;
        const word = (/** @type {number} */ value)=>[0, 8, 16, 24].map(by=>value >>> by & 0xff);
        /** What each run of a string leaves: short ones, then for each of `starts` one that goes
         * on past the end of memory. Its registers come from outside the region: set in it they
         * would be stored in any case.
         * @param {typeof REPEATED[number]} string @param {boolean} down
         * @param {number[]} starts @param {boolean} translate */
        const states = async({ code, op, differing }, down, starts, translate)=>{
            const m = createMachine({ ramSize: RAM, config: { hotThreshold: 2, leafCalls: false,
                blockProfile: true, callReturn, translate } });
            try
            {
                // call f; hlt. f: the string; call g; ret. g: inc edx; ret
                m.load(CODE, [0xe8, ...word(0x1fb), 0xf4]);
                m.load(CODE + 0x200, [...code, 0xe8, ...word(0xfb - code.length), 0xc3]);
                m.load(CODE + 0x300, [0x42, 0xc3]);
                m.load(DATA + 0x10000, new Array(0x8000).fill(differing ? 1 : 0));
                const left = [];
                for (let run = 0; run < RUNS + starts.length; run++)
                {
                    const start = starts[run - RUNS];
                    const reads = op === 'lods';
                    m.setReg('eax', differing ? 0x02020202 : 0);
                    m.setReg('edx', 0);
                    m.setReg('ecx', start === undefined ? 16 : COUNT);
                    m.setReg('esi', reads ? start ?? SOURCE : SOURCE);
                    m.setReg('edi', reads ? DATA : start ?? DATA);
                    m.setReg('eflags', down ? 0x402 : 2);
                    m.setReg('esp', STACK);
                    m.setReg('eip', CODE);
                    const { reason, retired } = await m.run({ maxInstructions: 1_000_000 });
                    left.push({ reason, retired, count: m.reg('ecx'), registers: REGISTERS.map(
                        name=>m.reg(name) & (name === 'eflags' ? ~0x10 : -1)) });
                }
                const counts = /** @type {{ blockCounts?: number[][] }} */ (m.diagnostics())
                    .blockCounts ?? [];
                return { left, ran: counts.some(([at])=>at === CODE + 0x200) };
            }
            finally
            {
                m.dispose();
            }
        };
        for (const string of REPEATED)
        {
            for (const down of [false, true])
            {
                const what = `${string.name}${down ? ', down' : ''}`;
                // The first element past the end, one in the middle, the last.
                const passed = [0, COUNT / 2, COUNT - 1];
                const starts = passed.map(count=>(down ? (count - 1) * string.size
                    : RAM - count * string.size) >>> 0);
                const interpreted = await states(string, down, starts, false);
                assert.deepEqual(interpreted.left.slice(RUNS).map(({ reason, count })=>
                    [reason, count]), passed.map(count=>['fault', COUNT - count]), what);
                const translated = await states(string, down, starts, true);
                assert.ok(translated.ran, `${what} ran translated`);
                assert.deepEqual(translated.left, interpreted.left, what);
            }
        }
    });
}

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

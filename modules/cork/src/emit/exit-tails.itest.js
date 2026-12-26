/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Ways out of one code that share a tail (`exitTails`): the code set once past
 * `$out`, each way out a branch there, with the record emptied in the tail for
 * the ways that hand on an empty one. Seeded loops that branch to a dozen
 * pieces, each leaving for the interpreter at an SSE instruction (SSE left
 * out) and coming back through a loop of its own: some read the flags next (the record
 * handed on), some write them first (emptied); run with region budgets that end the run at the
 * back edges too, with and without calls made as wasm calls (the epilogue's
 * kinds of stores, `planPaths`, or none). Beside the interpreter: the same
 * registers, flags, count and way of stopping. And a region's module sets
 * the code of a dozen ways out once.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMachine } from '../machine.js';
import { regionModule } from '../region-module.js';

const CODE = 0x401000;
const FAR = 0x402000;
const STACK = 0xf00000;
const WAYS = 12;
const SEEDS = 60;
const REGISTERS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi', 'eip'];
/** CF, PF, AF, ZF, SF and OF. */
const ARITHMETIC = 0x8d5;

/** @param {number} value */
const le = value=>[value & 0xff, value >> 8 & 0xff, value >> 16 & 0xff, value >>> 24];

/**
 * mov ecx, turns; L: mov eax, ecx; and eax, 15; (cmp eax, k; je T_k) x WAYS; add ebx, eax;
 * C: dec ecx; jnz L; add ebx, ecx; hlt -- each T_k: xorps xmm0, xmm0; adc or add ebx, k
 * (reads CF first, or writes every flag first); mov edx, 3; M: dec edx; jnz M; jmp C.
 *
 * @param {number} seed
 * @returns {{ at: number, code: number[] }[]}
 */
function generate(seed){
    let state = seed >>> 0;
    /** @param {number} n */
    const pick = n=>{
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return (state >>> 8) % n;
    };
    const main = [0xb9, ...le(40 + pick(40))];
    const loop = main.length;
    main.push(0x89, 0xc8, 0x83, 0xe0, 0x0f);
    /** Where each `je` rel32 ends, by way. */
    const jumps = [];
    for (let k = 0; k < WAYS; k++)
    {
        main.push(0x83, 0xf8, k, 0x0f, 0x84, 0, 0, 0, 0);
        jumps.push(main.length);
    }
    main.push(0x01, 0xc3);
    const back = main.length;
    main.push(0x49, 0x0f, 0x85, ...le(loop - (back + 7)), 0x01, 0xcb, 0xf4);
    const pieces = [{ at: CODE, code: main }];
    jumps.forEach((end, k)=>{
        const at = FAR + k * 0x40;
        main.splice(end - 4, 4, ...le(at - (CODE + end)));
        // adc ebx, k reads CF first; add ebx, k writes them all first.
        // And a loop of its own, whose back edge leaves when the budget is spent.
        const piece = [0x0f, 0x57, 0xc0, 0x83, pick(2) === 0 ? 0xd3 : 0xc3, k,
            0xba, 3, 0, 0, 0, 0x4a, 0x75, 0xfd];
        piece.push(0xe9, ...le(CODE + back - (at + piece.length + 5)));
        pieces.push({ at, code: piece });
    });
    return pieces;
}

/**
 * @param {{ at: number, code: number[] }[]} pieces @param {Record<string, unknown>} config
 */
async function runProgram(pieces, config){
    const m = await createMachine({ ramSize: 16 << 20, config: { hotThreshold: 2, ...config } });
    try
    {
        for (const { at, code } of pieces)
        {
            m.load(at, code);
        }
        m.setReg('esp', STACK);
        m.setReg('eip', CODE);
        const stop = await m.run({ maxInstructions: 2_000_000 });
        return {
            stop: { reason: stop.reason, vector: stop.vector, retired: stop.retired },
            registers: Object.fromEntries(REGISTERS.map(name=>[name, m.reg(name)])),
            flags: m.reg('eflags') & ARITHMETIC,
            translated: stop.translated,
        };
    }
    finally
    {
        m.dispose();
    }
}

test('ways out of one code sharing a tail leave what the interpreter leaves', async()=>{
    let translated = 0;
    for (let seed = 1; seed <= SEEDS; seed++)
    {
        const pieces = generate(seed * 7919);
        const interpreted = await runProgram(pieces, { translate: false });
        for (const config of [{}, { callReturn: false }])
        {
            const ran = await runProgram(pieces,
                { yieldChunk: 5 + seed % 37, leaveOut: ['sse'], ...config });
            assert.deepEqual({ ...ran, translated: 0 }, interpreted,
                `seed ${seed} ${JSON.stringify(config)}`);
            translated += ran.translated > 0 ? 1 : 0;
        }
    }
    assert.ok(translated > SEEDS, `${translated} runs ran translated code`);
});

test('a region sets the code of its ways out of one code once', ()=>{
    const [main] = generate(7919);
    // i32.const 0; local.set t0 (18): a way out to code not translated.
    const untranslated = [0x41, 0x00, 0x21, 18];
    for (const options of [{}, { hash: true, callReturn: true }])
    {
        const { wasm } = regionModule({ code: main.code, at: CODE, entry: CODE + 5, ...options });
        let sets = 0;
        for (let at = 0; at + untranslated.length <= wasm.length; at++)
        {
            sets += untranslated.every((byte, k)=>wasm[at + k] === byte) ? 1 : 0;
        }
        // A tail for the ways that hand on the record and one for those that empty it,
        // and the loop's own way out at its end.
        assert.ok(sets <= 3, `${JSON.stringify(options)}: the code set ${sets} times for ${
            WAYS} ways out`);
    }
});

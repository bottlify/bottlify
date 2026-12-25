/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Seeded 64-bit programs whose data lies below 4 GiB and past it at one low half, reached
 * through registers and by the offset an instruction holds (`mov eax, [moffs64]`), from code on
 * either side: translated before they run, over the space's one run, against the JavaScript
 * interpreter. An access that loses the high half reads and writes the other's bytes, silently.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FRAME = 0x10000, BYTES = 512;
const LOW = 0x201000, HIGH = 2 ** 32 + LOW, STACK = 0x300000;
/** rsi, rdi, r8 and r9 hold addresses. */
const POINTERS = [6, 7, 8, 9];
const PROGRAMS = 60, TURNS = 5;

/** @param {number} value @param {number} bytes */
const little = (value, bytes)=>[...new Uint8Array(BigInt64Array.of(BigInt(value)).buffer, 0,
    bytes)];

/** One instruction. @param {(bound: number) => number} pick @returns {number[]} */
function instruction(pick){
    const pointer = POINTERS[pick(4)], other = POINTERS[pick(4)];
    const low = pointer & 7, high = pointer >> 3;
    const data = pick(4) << 3, wide = pick(2) << 3, at = pick(120);
    const pair = 0x48 | (other >> 3) << 2 | high;
    return [
        // xchg pointer, other; mov pointer, other; add pointer, -16..15
        ()=>[pair, 0x87, 0xc0 | (other & 7) << 3 | low],
        ()=>[pair, 0x89, 0xc0 | (other & 7) << 3 | low],
        ()=>[0x48 | high, 0x83, 0xc0 | low, pick(32) - 16 & 0xff],
        // movups, mov of a byte, mov, add and xor of 4 or 8, each way
        ()=>[0x40 | high, 0x0f, 0x10 | pick(2), 0x40 | data | low, at],
        ()=>[0x40 | high, 0x88 | pick(2) << 1, 0x40 | data | low, at],
        ()=>[0x40 | wide | high, [0x8b, 0x89, 0x01, 0x03, 0x31][pick(5)], 0x40 | data | low, at],
        // mov al, eax or rax, [offset], and back
        ()=>[...wide > 0 ? [0x48] : [], 0xa0 | pick(4),
            ...little((pick(2) ? HIGH : LOW) + pick(200), 8)],
    ][pick(7)]();
}

/** @param {number[]} code @param {number} at @param {Record<string, unknown>} cork */
async function run(code, at, cork){
    const memory = await createMemory({ memory: { hot: 64 << 20, window: 2 ** 31 } });
    try
    {
        const h = createCorkHost({ memoryBudget: testAccount(), engine, bits: 64, run: memory,
            memorySize: 64 << 20, space: 2 ** 33, ...at > 2 ** 32 ? { codeBase: 2 ** 32 } : {},
            trapPort: 0xb077, entryVector: 0x7000, initialStack: STACK,
            stack: [STACK - FRAME, STACK + FRAME],
            cork: { sliceMs: Infinity, clock: 'virtual', hashSlots: 1 << 12, ...cork } });
        for (const address of [LOW, HIGH, at, STACK - FRAME, STACK])
        {
            const frame = Math.floor(address / FRAME) * FRAME;
            assert.ok(h.back(frame, frame + FRAME));
        }
        for (const [address, first] of [[LOW, 1], [HIGH, 99]])
        {
            h.writePhysical(address, Uint8Array.from({ length: BYTES }, (_, i)=>i * 37 + first));
        }
        h.writePhysical(at, Uint8Array.from(code));
        for (const [name, value] of Object.entries({ rip: at, rsp: STACK, rsi: LOW, rdi: HIGH,
            r8: LOW + 64, r9: HIGH + 64, rax: 0x11223344, rcx: 0x55667788, rdx: 5, rbx: 0x7777 }))
        {
            h.writeReg64(/** @type {any} */ (name), BigInt(value));
        }
        h.wake();
        for (let slices = 0; slices < 100 && !h.halted(); slices++)
        {
            h.runSlice(1000);
        }
        const { retired, allRetired } = h.corkFigures();
        return { retired, allRetired, left: { halted: h.halted(),
            registers: ['rax', 'rcx', 'rdx', 'rbx', 'rsi', 'rdi', 'r8', 'r9'].map(name=>
                h.readReg64(/** @type {any} */ (name))),
            memory: [LOW, HIGH].map(address=>
                Buffer.from(h.readPhysical(address, BYTES)).toString('hex')) } };
    }
    finally
    {
        memory.close();
    }
}

for (const [where, at] of /** @type {[string, number][]} */ ([['below 4 GiB', 0x400000],
    ['past it', 0x140001000]]))
{
    test(`code ${where}: an address keeps its high half, reads tested or not`, async()=>{
        for (const checkReads of [true, null])
        {
            let translated = 0, all = 0;
            for (let seed = 1; seed <= PROGRAMS; seed++)
            {
                const next = random(seed * 7919);
                const pick = (/** @type {number} */ bound)=>Math.floor(next() * bound);
                const body = Array.from({ length: 12 }, ()=>instruction(pick)).flat();
                // mov ebp, TURNS; L: the body; dec ebp; jnz L; hlt
                const code = [0xbd, ...little(TURNS, 4), ...body, 0xff, 0xcd, 0x0f, 0x85,
                    ...little(-(body.length + 8), 4), 0xf4];
                const wanted = await run(code, at, { translate: false, wasmInterpreter: false });
                const is = await run(code, at, { translateFirst: true, checkReads });
                assert.deepEqual(is.left, wanted.left, `seed ${seed}`);
                translated += is.retired;
                all += is.allRetired;
            }
            assert.ok(translated > 0.4 * all, `${translated} of ${all} translated`);
        }
    });
}

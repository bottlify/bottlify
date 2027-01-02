/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A dword division whose dividend an instruction before it in the block widened from eax
 * (`cdq; idiv`, `xor edx, edx; div`), divided in 32 bits (`divideWord` in
 * integer.js), beside the interpreter: seeded programs of such pairs and of
 * divisions with an unwidened dividend, register and memory divisors, the
 * edge values (0, 1, -1, INT_MIN, INT_MAX) among the operands, a division by
 * zero or INT_MIN / -1 ending some programs with the divide fault -- each run
 * both ways, and the two must leave the same memory, registers, instruction
 * count and way of stopping.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HOST, OPTIONS } from '../../../../tools/lib/emit-corpus.mjs';
import { PLACE_BYTES } from '../emit-rust.js';
import { loadRustEmitter } from '../emit-rust-file.js';
import { rustEmitter } from '../emit-rust-told.js';
import { createMachine } from '../machine.js';
import { regionModule } from '../region-module.js';
import { emitFirstBy } from './region.js';

const CODE = 0x401000;
const DATA = 0x500000;
const STACK = 0xf00000;
const REGISTERS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi', 'eip'];
const EDGES = [0, 1, -1, 2, -2, 7, -7, 0x7fffffff, -0x80000000, 0x10000, -0x10000];

/** Instructions put between a widening and its division: the first `KEEPING` write neither eax nor
 * edx, the rest one of them, whole or a part, by name or by what the operation is. */
const KEEPING = 8;
/** And those after them that write eax alone. */
const ONLY_EAX = 2;
const BETWEEN = [
    [0x8b, 0xf1], [0x46], [0x8d, 0x72, 3], [0x3b, 0xd0], // mov esi, ecx; inc esi; lea; cmp edx, eax
    [0x89, 0x15, ...[0, 2, 0x50, 0]], [0x0f, 0xb6, 0xf2], [0x0f, 0xaf, 0xf1], // mov [m], edx
    [0x85, 0xf6, 0x0f, 0x94, 0x44, 0x24, 0xfc], // test esi, esi; sete [esp-4]
    [0xc1, 0xe0, 3], [0x33, 0xc6], [0xb2, 1], [0xb6, 1], [0x66, 0xba, 1, 0], [0x42], // dl; dh; dx
    [0x85, 0xf6, 0x0f, 0x94, 0xc2], [0x85, 0xf6, 0x0f, 0x44, 0xd1], // and sete dl; cmove edx, ecx
    [0x92], [0x87, 0xf2], [0x99], // xchg; cdq
    [0xf7, 0xe1], [0xf7, 0xe9], [0x53, 0x0f, 0xa2, 0x5b, 0xb9, 3, 0, 0, 0], // mul; imul; cpuid
    [0x52, 0x5a], [0x56, 0x5a], [0x0f, 0xc1, 0xd6], [0x0f, 0xa4, 0xf2, 3], // push, pop; xadd; shld
];

/** @param {number} value */
const le = value=>[value & 0xff, value >> 8 & 0xff, value >> 16 & 0xff, value >>> 24];

/**
 * A program of divisions in a loop run thirty times, so it is translated; each
 * quotient and remainder stored.
 *
 * @param {number} seed
 * @returns {number[]}
 */
function generate(seed){
    let state = seed >>> 0;
    /** @param {number} n */
    const pick = n=>{
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return (state >>> 8) % n;
    };
    const value = ()=>(pick(3) === 0 ? EDGES[pick(EDGES.length)] : (pick(1 << 30) - (1 << 29)) | 0);
    // mov ebx, 30; outer:
    const code = [0xbb, ...le(30)];
    const outer = code.length;
    for (let k = 3 + pick(6); k > 0; k--)
    {
        // mov eax, a; mov ecx, b (never zero unless the case means it); mov [divisor], ecx
        const divisor = pick(40) === 0 ? 0 : value() || 3;
        code.push(0xb8, ...le(value()), 0xb9, ...le(divisor), 0x89, 0x0d, ...le(DATA + 0x100));
        const signed = pick(2) === 0;
        const widen = pick(4);
        if (widen === 0)
        {
            code.push(0xba, ...le(signed ? value() & 3 : 0)); // mov edx, small: not widened
        }
        else if (signed)
        {
            code.push(0x99); // cdq
        }
        else
        {
            code.push(...pick(2) ? [0x31, 0xd2] : [0x29, 0xd2]); // xor / sub edx, edx
        }
        // What a compiler puts between, and what undoes the widening.
        for (let between = pick(4); between > 0; between--)
        {
            code.push(...BETWEEN[pick(pick(3) === 0 ? BETWEEN.length : KEEPING)]);
        }
        if (pick(2))
        {
            code.push(0xf7, signed ? 0xf9 : 0xf1); // idiv / div ecx
        }
        else
        {
            code.push(0xf7, signed ? 0x3d : 0x35, ...le(DATA + 0x100)); // idiv / div [m32]
        }
        // mov [m32], eax; mov [m32], edx
        code.push(0xa3, ...le(DATA + k * 8), 0x89, 0x15, ...le(DATA + k * 8 + 4));
    }
    // dec ebx; jnz outer; hlt
    code.push(0x4b, 0x0f, 0x85, ...le(outer - (code.length + 7)), 0xf4);
    return code;
}

/**
 * @param {number[]} code @param {Record<string, unknown>} config
 */
async function runProgram(code, config){
    const m = await createMachine({ ramSize: 16 << 20, config: { hotThreshold: 2, ...config } });
    try
    {
        m.load(CODE, code);
        m.setReg('esp', STACK);
        m.setReg('eip', CODE);
        const stop = await m.run({ maxInstructions: 1_000_000 });
        return {
            stop: { reason: stop.reason, vector: stop.vector, retired: stop.retired },
            data: [...m.read(DATA, 0x108)],
            registers: Object.fromEntries(REGISTERS.map(name=>[name, m.reg(name)])),
            translated: stop.translated,
        };
    }
    finally
    {
        m.dispose();
    }
}

test('divisions of a widened dividend in 32 bits leave what the interpreter leaves', async()=>{
    let faults = 0;
    let translated = 0;
    for (let seed = 1; seed <= 300; seed++)
    {
        const code = generate(seed * 7919);
        const interpreted = await runProgram(code, { translate: false });
        const ran = await runProgram(code, {});
        assert.deepEqual({ ...ran, translated: 0 }, interpreted, `seed ${seed}`);
        faults += interpreted.stop.reason === 'fault' ? 1 : 0;
        translated += ran.translated > 0 ? 1 : 0;
    }
    // Both ways out are met: programs that end at a divide fault, programs translated.
    assert.ok(faults > 10, `${faults} programs end at a divide fault`);
    assert.ok(translated > 100, `${translated} programs ran translated code`);
});

test('a division is in 32 bits where what stands between leaves the widening be, and only there',
    ()=>{
        // What the 64-bit division alone has: its quotient's limit, or INT64_MIN.
        const limits = { div: '42ffffffff0f', idiv: '428080808080808080807f' };
        for (const [name, widening, divide] of /** @type {const} */ ([
            ['div', [0x33, 0xd2], [0xf7, 0xf1]], ['div', [0xba, 0, 0, 0, 0], [0xf7, 0xf1]],
            ['idiv', [0x99], [0xf7, 0xf9]]]))
        {
            BETWEEN.forEach((between, k)=>{
                const code = Uint8Array.from([...widening, ...between, ...divide, 0xf4]);
                const { wasm } = regionModule({ code, at: 0x1000, entry: 0x1000, ...HOST,
                    ...OPTIONS[0] });
                // A new eax is as good to div, whose widening is a zero; and a cdq widens again.
                const keeps = k < KEEPING || name === 'div' && k < KEEPING + ONLY_EAX
                    || name === 'idiv' && between[0] === 0x99;
                assert.equal(Buffer.from(wasm).toString('hex').includes(limits[name]), !keeps,
                    `${name} after ${Buffer.from(between).toString('hex')}`);
            });
        }
    });

test('both emitters make the same of a division and what stands before it, in both widths',
    async()=>{
        const pages = Math.ceil(PLACE_BYTES / 65536) + 1;
        const { emitter, told } = rustEmitter(new WebAssembly.Memory({ initial: pages,
            maximum: pages, shared: true }), 1024, await loadRustEmitter());
        const widenings = [[0x33, 0xd2], [0x29, 0xd2], [0xba, 0, 0, 0, 0], [0xba, 1, 0, 0, 0],
            [0x99], [0x66, 0x99]];
        let made = 0;
        for (const bits of /** @type {const} */ ([32, 64]))
        {
            const wide = bits === 64 ? [[], [0x48]] : [[]];
            const pairs = widenings.flatMap(one=>wide.flatMap(first=>wide.flatMap(second=>
                [0xf1, 0xf9].map(by=>[[...first, ...one], [...second, 0xf7, by]]))));
            for (const between of [[], ...BETWEEN])
            {
                for (const [widening, divide] of pairs)
                {
                    const code = Uint8Array.from([...widening, ...between, ...divide, 0xf4]);
                    const asked = { code, at: 0x1000, entry: 0x1000, bits, ...HOST, ...OPTIONS[0] };
                    const { wasm } = regionModule(asked);
                    emitFirstBy(emitter);
                    try
                    {
                        assert.equal(Buffer.compare(regionModule(asked).wasm, wasm), 0,
                            `${bits} bits: ${Buffer.from(code).toString('hex')}`);
                    }
                    finally
                    {
                        emitFirstBy(null);
                    }
                    made++;
                }
            }
        }
        assert.equal(told.taken.regions, made, 'the Rust left none');
    });

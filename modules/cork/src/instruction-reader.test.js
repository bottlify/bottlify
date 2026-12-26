/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The instruction reader (`instruction-reader.js`) against the decoder in JavaScript: bytes at
 * random behind every opcode, at both widths, in a memory of 32-bit addresses and a memory64.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memory64 } from './wasm/features.js';
import { MODE_64, decode } from './decode/decoder.js';
import { SOURCE_SHA256 } from './interp-rust.bytes.js';
import { SOURCE_SHA256 as SOURCE_M64 } from './interp-rust-m64.bytes.js';
import { digestOf } from '../scripts/build-emit-rust.mjs';
import { INSTRUCTION_READER_BYTES, createInstructionReader, loadInstructionReader }
    from './instruction-reader.js';

/** What lies on either side of the reader's bytes. */
const GUARD = 256;

/** xorshift32: the same bytes every run. @param {number} seed */
function random(seed){
    let state = seed;
    return (/** @type {number} */ below)=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) % below;
    };
}

/** An address as its low 32 bits. @param {number} value */
const lowOf = value=>Number(BigInt.asIntN(32, BigInt(value)));

/** What the unwinder takes of an instruction, a condition by the name all sixteen have.
 * @param {any} one */
const told = one=>(one.refused ? 'refused' : { length: one.length,
    op: one.cc === undefined || !/^(j|set|cmov)/.test(one.op) ? one.op
        : `${/^(j|set|cmov)/.exec(one.op)?.[0]}cc`,
    operands: one.operands.slice(0, 3).map((/** @type {any} */ of)=>({ kind: of.kind,
        size: of.kind === 'seg' ? 0 : of.size,
        ...of.kind === 'mem' ? { base: of.base, index: of.index, disp: lowOf(of.disp) }
            : of.kind === 'imm' ? { value: Number(BigInt.asUintN(32, BigInt(of.value))) }
                : of.kind === 'rel' ? { target: of.target }
                    : of.kind === 'seg' ? {} : { reg: of.reg } })) });

for (const address of /** @type {const} */ (['i32', 'i64']))
{
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        test(`an instruction of ${bits} bits is read as the decoder in JavaScript reads it, its`
            + ` memory's addresses ${address}`, async()=>{
            await loadInstructionReader(address);
            // In a memory64 past 4 GiB, where a run's tables lie once its RAM is as large.
            const at = address === 'i64' ? 2 ** 32 + 65536 : 65536;
            const memory = address === 'i64' ? memory64(at + 65536, true)
                : new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true });
            const around = new Uint8Array(memory.buffer, at - GUARD,
                INSTRUCTION_READER_BYTES + 2 * GUARD).fill(0xa5);
            const reader = createInstructionReader({ memory, at, bits, address });
            const next = random(0x1d5 + bits);
            const [bytes, from] = [new Uint8Array(15), bits === 64 ? 0x1_4000_1000 : 0x401000];
            const read = (/** @type {number} */ of)=>bytes[of - from] ?? 0;
            let known = 0, lost = 0;
            const PREFIXES = [0x66, 0x67, 0xf2, 0xf3, 0xf0, 0x64, 0x48, 0x41, 0x4d];
            for (let opcode = 0; opcode < 0x400; opcode++)
            {
                const lead = opcode < 0x100 ? [opcode] : opcode < 0x200 ? [0x0f, opcode & 0xff]
                    : [0x0f, opcode < 0x300 ? 0x38 : 0x3a, opcode & 0xff];
                for (let turn = 0; turn < 60; turn++)
                {
                    bytes.forEach((_, k)=>{
                        bytes[k] = next(256);
                    });
                    const before = Array.from({ length: next(4) === 0 ? 2 : next(2) },
                        ()=>PREFIXES[next(PREFIXES.length)]);
                    bytes.set([...before, ...lead]);
                    const one = /** @type {any} */ (
                        decode(read, from, bits === 64 ? MODE_64 : undefined));
                    if (one.operands?.some((/** @type {any} */ { disp = 0 })=>
                        !Number.isSafeInteger(disp)))
                    {
                        // An address of eight bytes past 2^53: the JavaScript's lost low bits.
                        lost++;
                        continue;
                    }
                    const want = told(one);
                    known += want === 'refused' ? 0 : 1;
                    assert.deepEqual(told(reader(read, from)), want,
                        Buffer.from(bytes).toString('hex'));
                }
            }
            assert.ok(known > (bits === 64 ? 20_000 : 30_000) && lost < 500,
                `${known} known, ${lost} not compared`);
            assert.ok([...around.subarray(0, GUARD), ...around.subarray(-GUARD)]
                .every(byte=>byte === 0xa5), 'a byte outside its own');
        });
    }
}

test('the reader\'s modules are built from the sources as they are', ()=>{
    assert.deepEqual([SOURCE_SHA256, SOURCE_M64], [digestOf(), digestOf()],
        'emit-rust/ changed: run build-emit-rust.mjs');
});

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * SGDT, SIDT, SLDT, STR and SMSW at both widths: Windows's tables in memory, and a register
 * written as wide as a processor writes it (a Xeon, asked 2026-12-26).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interpret } from './interp.js';
import { MODE_64, decode } from './decode/decoder.js';
import { createState } from './ir.js';
import { createState64, evaluate64 } from './ir64.js';

const AT = 0x1000, DATA = 0x2000, HELD = 0x9abcdef0;

/** One instruction by [ebx] or into ecx: ecx after it, and the memory at DATA.
 * @param {32 | 64} bits @param {number[]} code */
function made(bits, code){
    const ram = new Uint8Array(0x3000).fill(0xcc);
    ram.set(code, AT);
    const view = new DataView(ram.buffer);
    if (bits === 32)
    {
        const state = createState({
            read: (address, size)=>(size === 1 ? view.getUint8(address)
                : size === 2 ? view.getUint16(address, true) : view.getUint32(address, true)),
            write: (address, size, value)=>(size === 2 ? view.setUint16(address, value, true)
                : view.setUint32(address, value, true)) }, { eip: AT, esp: 0x800 });
        state.reg[1] = HELD;
        state.reg[3] = DATA;
        assert.equal(interpret(state, 1), 1);
        return { ecx: BigInt(state.reg[1] >>> 0), bytes: Buffer.from(ram.subarray(DATA)) };
    }
    const state = createState64(/** @type {any} */ ({
        read: (/** @type {bigint} */ address, /** @type {number} */ size)=>
            Array.from({ length: size }, (_, i)=>BigInt(ram[Number(address) + i]) << BigInt(8 * i))
                .reduce((sum, one)=>sum | one, 0n),
        write: (/** @type {bigint} */ address, /** @type {number} */ size,
            /** @type {bigint} */ value)=>void Array.from({ length: size }, (_, i)=>{
            ram[Number(address) + i] = Number(value >> BigInt(8 * i) & 0xffn);
        }) }), { rip: BigInt(AT), rsp: 0x800n });
    state.r[1] = 0x1234567800000000n | BigInt(HELD);
    state.r[3] = BigInt(DATA);
    evaluate64(/** @type {any} */ (decode(at=>ram[at], AT, MODE_64)), state);
    return { ecx: state.r[1], bytes: Buffer.from(ram.subarray(DATA)) };
}

for (const [bits, tables, upper] of /** @type {[32 | 64, any, bigint][]} */ ([
    [32, { idt: 'ff0700f40380cc', gdt: 'ff0300f00380cc', tr: 0x28n, cr0: 0x80010033n }, 0n],
    [64, { idt: 'ff0f8050b90000f8ffffcc', gdt: '7f000050b90000f8ffffcc', tr: 0x40n,
        cr0: 0x80050033n }, 0x1234567800000000n]]))
{
    test(`the system-table stores answer ${bits}-bit Windows's tables`, ()=>{
        const stored = (/** @type {number[]} */ code, /** @type {number} */ n)=>
            made(bits, code).bytes.toString('hex', 0, n);
        assert.equal(stored([0x0f, 0x01, 0x0b], tables.idt.length / 2), tables.idt, 'sidt');
        assert.equal(stored([0x0f, 0x01, 0x03], tables.gdt.length / 2), tables.gdt, 'sgdt');
        assert.equal(stored([0x0f, 0x00, 0x03], 3), '0000cc', 'sldt, a word');
        assert.equal(stored([0x0f, 0x01, 0x23], 3), '3300cc', 'smsw, a word');
        // Of 32 bits a register is written whole, the half above it cleared in long mode.
        for (const [what, code, value] of /** @type {[string, number[], bigint][]} */ ([
            ['sldt', [0x0f, 0x00, 0xc1], 0n], ['str', [0x0f, 0x00, 0xc9], tables.tr],
            ['smsw', [0x0f, 0x01, 0xe1], tables.cr0]]))
        {
            assert.equal(made(bits, code).ecx, value, `${what} ecx`);
            assert.equal(made(bits, [0x66, ...code]).ecx, upper
                | BigInt(HELD) & 0xffff0000n | value & 0xffffn, `${what} cx`);
        }
    });
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The most a register can hold (`mostAt`) against what seeded blocks leave in it, at both
 * widths: said too low, a loop reads past the program's memory by a look that passed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MODE_64, decode } from '../decode/decoder.js';
import { createState, evaluate } from '../ir.js';
import { createState64, evaluate64 } from '../ir64.js';
import { random } from '../testing/sequences.js';
import { mostAt } from './bounds.js';

const BLOCKS = 20_000;

/** One instruction on the first four registers and, wide, on r8d to r11d.
 * @param {(n: number) => number} pick @param {boolean} long */
function instructionOf(pick, long){
    const [to, by] = [pick(4), pick(4)];
    const pair = 0xc0 | by << 3 | to;
    const swapped = 0xc0 | to << 3 | by;
    const small = [pick(2) === 0 ? pick(8) : pick(128)];
    const large = [pick(256), pick(4), 0, pick(8) === 0 ? 0x80 : 0];
    const one = [
        [0x0f, 0xb6, swapped], [0x0f, 0xb7, swapped], [0x0f, 0xbe, swapped], // movzx; movsx
        [0x89, pair], [0x88, pair], [0x88, pair | 0x04], [0x88, pair | 0x20], // mov, of bytes too
        [0x66, 0x89, pair], [0xb8 | to, ...large], [0xb0 | to, ...small],
        [0x31, pair], [0x31, 0xc0 | to << 3 | to], [0x30, pair], // xor
        [0x21, pair], [0x83, 0xe0 | to, ...small], [0x81, 0xe0 | to, ...large], // and
        [0x24, ...small], [0x80, 0xe0 | to, ...small],
        [0x01, pair], [0x83, 0xc0 | to, ...small], [0x81, 0xc0 | to, ...large], // add
        [0x00, pair], [0x29, pair], [0x83, 0xe8 | to, ...small], // add of bytes; sub
        [0x09, pair], [0x83, 0xc8 | to, ...small], [0x08, pair], // or
        [0xc1, 0xe0 | to, pick(32)], [0xc1, 0xe8 | to, pick(32)], [0xc1, 0xf8 | to, pick(32)],
        [0xd1, 0xe0 | to], [0xd1, 0xe8 | to], [0xc0, 0xe0 | to, pick(8)], // shl, shr, sar
        [0xd3, 0xe8 | to], [0xf7, 0xd0 | to], [0xf7, 0xd8 | to], [0xf6, 0xd0 | to], // not; neg
        [0xff, 0xc0 | to], [0xff, 0xc8 | to], [0xfe, 0xc0 | to], // inc; dec
        [0x8d, 0x04 | to << 3, pick(4) << 6 | pick(4) << 3 | by], // lea to, [by + index*scale]
        [0x8d, 0x44 | to << 3, pick(4) << 6 | pick(4) << 3 | by, ...small],
        [0x8d, 0x80 | to << 3 | by, ...large],
        [0x39, pair], [0x85, pair], [0x90], [0x87, pair], [0x0f, 0xaf, swapped], // cmp ... imul
        [0x0f, 0x44, swapped], [0x0f, 0x94, 0xc0 | to], [0x0f, 0xc8 | to], // cmove; sete; bswap
        [0xc1, 0xc0 | to, pick(32)], [0x98], [0x99], // rol; cwde; cdq
    ];
    const bytes = one[pick(one.length)];
    const prefix = long && pick(3) === 0 && bytes[0] !== 0x66 ? [0x40 | pick(16)] : [];
    // mov of a whole quadword has its immediate as wide.
    const rest = (prefix[0] & 8) !== 0 && (bytes[0] & 0xf8) === 0xb8 ? [0, pick(2), 0, 0] : [];
    return [...prefix, ...bytes, ...rest];
}

for (const long of [false, true])
{
    test(`${long ? 64 : 32} bits: no register holds more than the bound says`, ()=>{
        const next = random(0xb0d + Number(long));
        const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
        const count = long ? 16 : 8;
        const wrong = [];
        let said = 0;
        for (let block = 0; block < BLOCKS; block++)
        {
            const bytes = Array.from({ length: 2 + pick(9) }, ()=>instructionOf(pick, long)).flat();
            const read = (/** @type {number} */ at)=>bytes[at] ?? 0x90;
            const instructions = [];
            for (let at = 0; at < bytes.length;)
            {
                const one = /** @type {any} */ (decode(read, at, long ? MODE_64 : undefined));
                assert.ok(!('refused' in one), `${Buffer.from(bytes).toString('hex')} at ${at}`);
                instructions.push(one);
                at += one.length;
            }
            const state = /** @type {any} */ (long ? createState64(/** @type {any} */ (null))
                : createState(/** @type {any} */ (null)));
            const registers = long ? state.r : state.reg;
            for (let reg = 0; reg < count; reg++)
            {
                const value = pick(3) === 0 ? pick(512) : pick(2 ** 32);
                registers[reg] = long ? BigInt(value) << BigInt(pick(2) * 20) : value;
            }
            for (const one of instructions)
            {
                long ? evaluate64(one, state) : evaluate(one, state);
            }
            for (let reg = 0; reg < count; reg++)
            {
                const most = mostAt(instructions, instructions.length, reg);
                const held = registers[reg];
                said += Number(most !== Infinity);
                if (held > most)
                {
                    wrong.push(`${Buffer.from(bytes).toString('hex')}: register ${reg} holds ${
                        held}, at most ${most}`);
                }
            }
        }
        assert.deepEqual(wrong.slice(0, 4), [], `${wrong.length} wrong`);
        assert.ok(said > BLOCKS / 4, `${said} bounds said`);
    });
}

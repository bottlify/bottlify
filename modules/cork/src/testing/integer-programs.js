/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Seeded 32-bit programs of integer instructions alone, or with the x87's among them: random
 * operands and addresses, forward and backward branches between instructions, calls and
 * returns. The gate of an emitter that carries only part of the translator, which the mixed
 * pool of `sequences.js` seldom reaches.
 */

import { X87 } from '../decode/table.js';
import { HALT, random } from './sequences.js';

/** The environment's and the whole state's: no part of what an emitter carries at first. */
const ENVIRONMENT = new Set(['fnstenv', 'fldenv', 'fnsave', 'frstor', 'fbld']);
/** Every other x87 instruction: its first byte, and its second or the row of its memory form.
 * @type {{ op: string, escape: number, second: number, memory: boolean }[]} */
const FORMS = X87.flatMap(({ mem, reg }, k)=>[
    ...mem.map((entry, row)=>({ entry, second: row, memory: true })),
    ...Object.entries(reg).map(([second, entry])=>({ entry, second: Number(second),
        memory: false })),
].flatMap(({ entry, ...form })=>(entry && !ENVIRONMENT.has(entry.op)
    ? [{ op: entry.op, escape: 0xd8 + k, ...form }] : [])));
const FORM_OPS = [...new Set(FORMS.map(({ op })=>op))];
/** What compiled code is mostly made of: else a stack of eight is seldom anything but wrong. */
const COMMON = ['fld', 'fld', 'fld', 'fild', 'fldz', 'fld1', 'fstp', 'fstp', 'fst', 'fistp', 'fxch',
    'fmul', 'fadd', 'fsub', 'faddp', 'fmulp', 'fsubrp', 'fdivp', 'fcomp', 'fcomi', 'fnstsw',
    'fldcw', 'fchs'];

const ALU = [0, 1, 2, 3, 4, 5, 6, 7];

/** @param {number} value */
const dword = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/**
 * One program's bytes, ending in `hlt`.
 *
 * @param {number} seed
 * @param {number} [length]  its instructions, chosen by the seed where not given
 * @param {number} [x87]  the share of them that are the x87's
 * @returns {Uint8Array}
 */
export function integerProgram(seed, length, x87 = 0){
    const next = random(seed);
    /** @param {number} n */
    const below = n=>Math.floor(next() * n);
    /** The registers a write may take: all but esp. */
    const written = ()=>[0, 1, 2, 3, 5, 6, 7][below(7)];
    /** A memory operand's ModRM, SIB and displacement. @param {number} reg */
    const memory = reg=>{
        const base = below(8);
        const r = reg << 3;
        switch (below(6))
        {
            case 0: return [0x05 | r, ...dword(0x100000 + 4 * below(64))];
            case 1: return [0x45 | r, 4 * below(16) & 0xff];
            case 2: return [0x44 | r, 0x24, 4 * below(16)];
            case 3: return [0x44 | r, [0, 1, 2, 4][below(4)] << 6 | written() << 3 | base,
                below(256)];
            case 4: return base === 4 || base === 5 ? [0x80 | r, ...dword(0x100 + below(4096))]
                : [r | base];
            default: return base === 4 ? [0x43 | r, below(256)]
                : [0x80 | r | base, ...dword(below(0x4000))];
        }
    };
    /** @param {number} reg */
    const either = reg=>(next() < 0.45 ? [0xc0 | reg << 3 | written()] : memory(reg));
    /** An x87 instruction, each operation as likely as another past the common ones. */
    const x87Item = ()=>{
        const from = next() < 0.6 ? COMMON : FORM_OPS;
        const op = from[below(from.length)];
        const forms = FORMS.filter(form=>form.op === op);
        const inMemory = forms.filter(form=>form.memory);
        const among = inMemory.length > 0 && next() < 0.6 ? inMemory : forms;
        const { escape, second, memory: held } = among[below(among.length)];
        return [escape, ...held ? memory(second) : [second]];
    };
    /** @type {(number[] | { cc: number, to: number, near: boolean })[]} */
    const items = [];
    const count = length ?? 3 + below(next() < 0.2 ? 60 : 18);
    for (let i = 0; i < count; i++)
    {
        if (x87 > 0 && next() < x87)
        {
            items.push(x87Item());
            continue;
        }
        const wide = next() < 0.8 ? 1 : 0;
        const prefix = wide && next() < 0.08 ? [0x66] : [];
        switch (below(17))
        {
            case 0: case 1: items.push([...prefix, 0x88 | wide, ...either(written())]); break;
            case 2: case 3: items.push([...prefix, 0x8a | wide, ...either(written())]); break;
            case 4: items.push([0xb8 | written(), ...dword(below(2 ** 32))]); break;
            case 5: items.push([...prefix, ALU[below(8)] << 3 | below(2) << 1 | wide,
                ...either(written())]); break;
            case 6: items.push([...prefix, 0x83, ...either(ALU[below(8)]), below(256)]); break;
            case 7: items.push([0x81, ...either(ALU[below(8)]), ...dword(below(2 ** 32))]); break;
            case 8: items.push([0x8d, ...memory(written())]); break;
            case 9: items.push([(next() < 0.5 ? 0x40 : 0x48) | written()]); break;
            case 10: items.push([0x50 | below(8)]); break;
            case 11: items.push([0x58 | written()]); break;
            case 12: items.push([...prefix, 0xc0 | wide, ...either([4, 5, 7][below(3)]),
                1 + below(31)]); break;
            case 13: items.push([0x0f, [0xb6, 0xb7, 0xbe, 0xbf, 0xaf][below(5)],
                ...either(written())]); break;
            case 14: items.push([...prefix, 0x84 | wide, ...either(written())]); break;
            case 15: items.push([0xf6 | wide, ...either(2 + below(2))]); break;
            default: items.push({ cc: next() < 0.1 ? 16 : next() < 0.05 ? 17 : below(16),
                to: below(count + 1), near: next() < 0.2 });
        }
    }
    const size = (/** @type {typeof items[0]} */ item)=>(Array.isArray(item) ? item.length
        : item.cc === 17 ? 5 : 6);
    const at = [0];
    for (const item of items)
    {
        at.push(at[at.length - 1] + size(item));
    }
    const bytes = items.flatMap((item, i)=>{
        if (Array.isArray(item))
        {
            return item;
        }
        const away = at[item.to] - at[i + 1];
        return item.cc === 17 ? [0xe8, ...dword(away)]
            : item.cc === 16 ? [0x90, 0xe9, ...dword(away)]
                : [0x0f, 0x80 | item.cc, ...dword(away)];
    });
    return Uint8Array.from([...bytes, ...next() < 0.4 ? [0xc3] : [], HALT]);
}

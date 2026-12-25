/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Seeded 32-bit programs of integer instructions alone: random operands and
 * addresses, forward and backward branches between instructions, calls and
 * returns. The gate of an emitter that carries only the integer part of the
 * translator, which the mixed pool of `sequences.js` seldom reaches.
 */

import { HALT, random } from './sequences.js';

const ALU = [0, 1, 2, 3, 4, 5, 6, 7];

/** @param {number} value */
const dword = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/**
 * One program's bytes, ending in `hlt`.
 *
 * @param {number} seed
 * @param {number} [length]  its instructions, chosen by the seed where not given
 * @param {number} [rest]  the share of them compilers write less often
 * @returns {Uint8Array}
 */
export function integerProgram(seed, length, rest = 0){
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
    /** One compilers write less often: a condition's value, a wide product or quotient, a rotate,
     * a bit, an exchange, `fs:`, a push or a pop of memory. @param {number[]} prefix */
    const seldom = prefix=>{
        const wide = next() < 0.8 ? 1 : 0;
        const bits = [0xa3, 0xab, 0xb3, 0xbb][below(4)];
        const kinds = [
            ()=>[0x0f, 0x90 | below(16), ...either(0)],
            ()=>[...prefix, 0x0f, 0x40 | below(16), ...either(written())],
            ()=>[...prefix, [0x98, 0x99][below(2)]],
            ()=>[...prefix, 0xf6 | wide, ...either(4 + below(4))],
            ()=>[...prefix, 0x99, 0xf7, 0xc0 | 6 + below(2) << 3 | written()],
            ()=>[...prefix, 0xc0 | wide, ...either(below(2)), below(40)],
            ()=>[...prefix, 0xd2 | wide, ...either([0, 1, 4, 5, 7][below(5)])],
            ()=>[...prefix, 0x0f, [0xa4, 0xac][below(2)], ...either(written()), below(40)],
            ()=>[...prefix, 0x0f, [0xa5, 0xad][below(2)], ...either(written())],
            ()=>[...prefix, 0x0f, [0xbc, 0xbd][below(2)], ...either(written())],
            ()=>[...prefix, 0x0f, bits, ...either(written())],
            ()=>[...prefix, 0x0f, 0xba, ...either(4 + below(4)), below(64)],
            ()=>[0x0f, 0xc8 | written()],
            ()=>[...prefix, 0x86 | wide, ...either(written())],
            ()=>[0x90 | written()],
            ()=>[...prefix, 0x0f, [0xb0, 0xc0][below(2)] | wide, ...either(written())],
            ()=>[0xf0, 0x0f, [0xb0, 0xc0][below(2)] | wide, ...memory(written())],
            ()=>[0xf0, [0xfe, 0xff][wide], ...memory(below(2))],
            ()=>[...prefix, 0x64, 0x8b, ...memory(written())],
            ()=>[0x64, 0xa1, ...dword(4 * below(16))],
            ()=>[0x64, 0x89, 0x05 | written() << 3, 0, 0, 0, 0],
            ()=>[...next() < 0.2 ? [0x64] : [], 0xff, ...memory(6)],
            ()=>[...next() < 0.2 ? [0x64] : [], 0x8f, ...memory(0)],
            ()=>[0x66, 0x50 | next() * 2 << 3 | written()],
            ()=>[0x66, 0x68, below(256), below(256)],
            ()=>[[0xfc, 0xfd][below(2)]],
            ()=>[0xc9],
            ()=>[0x0f, 0x31],
        ];
        return kinds[below(kinds.length)]();
    };
    /** @type {(number[] | { cc: number, to: number, near: boolean })[]} */
    const items = [];
    const count = length ?? 3 + below(next() < 0.2 ? 60 : 18);
    for (let i = 0; i < count; i++)
    {
        const wide = next() < 0.8 ? 1 : 0;
        const prefix = wide && next() < 0.08 ? [0x66] : [];
        if (rest > 0 && next() < rest)
        {
            items.push(seldom(prefix));
            continue;
        }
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

/** The port a program's calls to its host are written to. */
export const HOST_PORT = 0xb077;

/**
 * A program that calls its host as one with an import table does: integer code between calls of
 * stubs (`jmp [slot]`), of the slots themselves and of the host's port, each slot naming a
 * function that ends in the port's write.
 *
 * @param {number} seed @param {number} base  where it is to lie
 * @returns {Uint8Array}  whole pages, the slots on the last
 */
export function hostedProgram(seed, base){
    const next = random(seed ^ 0x40577);
    /** @param {number} n */
    const below = n=>Math.floor(next() * n);
    const FUNCTIONS = 4;
    const slots = 0x2000;
    const stubs = 0x1800, functions = 0x1900;
    const code = new Uint8Array(0x3000).fill(HALT);
    let at = 0;
    /** @param {ArrayLike<number>} bytes */
    const put = bytes=>{
        code.set(bytes, at);
        at += bytes.length;
    };
    const pieces = 2 + below(4);
    for (let k = 0; k < pieces; k++)
    {
        const piece = integerProgram(below(2 ** 31), 1 + below(12), 0.3).slice(0, -1);
        if (piece[piece.length - 1] === 0xc3)
        {
            piece[piece.length - 1] = 0x90;
        }
        put(piece);
        const which = below(FUNCTIONS);
        const way = below(5);
        if (way < 2)
        {
            put([0xe8, ...dword(stubs + 8 * which - at - 5)]);
        }
        else if (way < 4)
        {
            put([0xff, 0x15, ...dword(base + slots + 4 * which)]);
        }
        else
        {
            put([...next() < 0.5 ? [0xba, ...dword(HOST_PORT)] : [], 0xef]);
        }
    }
    put([0xc3]);
    for (let k = 0; k < FUNCTIONS; k++)
    {
        code.set([0xff, 0x25, ...dword(base + slots + 4 * k)], stubs + 8 * k);
        code.set([0xb8, ...dword(k), 0xba, ...dword(HOST_PORT), 0xef,
            ...k % 2 ? [0xc2, 4 * k, 0] : [0xc3]], functions + 32 * k);
        code.set(dword(base + functions + 32 * k), slots + 4 * k);
    }
    return code;
}

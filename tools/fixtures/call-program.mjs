/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program of either width written as the calls it makes, with routines and COM objects of
 * its own for the system to call. A routine adds what it was handed to a cell, whole, and the
 * program ends with the cells' sum: so an argument cut to its low half, passed in a wrong
 * place or handed over twice is a different exit code.
 */

import assert from 'node:assert/strict';
import { buildExe } from './make-pe.mjs';

/** Added to a parameter in a 64-bit program: the exit code counts these apart, from bit 24. */
const HIGH = 2 ** 32;
/** Where the first routine is, and how far apart they are. */
const ROUTINES_AT = 0x900;
const ROUTINE_BYTES = 0x100;

/** @param {number} value @param {number} bytes */
export const le = (value, bytes)=>Array.from({ length: bytes },
    (_, i)=>Math.floor(value / 256 ** i) % 256);

/**
 * @typedef {number | { of: string }} Arg  a number, or the variable whose value it is
 *
 * @typedef {Object} Routine
 * @property {number} count   its arguments, which a 32-bit one takes off the stack
 * @property {boolean} [cdecl]  it leaves them there
 * @property {Record<string, number>} [adds]  cells, and the argument added to each
 * @property {string} [tag]   the cell its object's tag is added to, for a COM method
 * @property {(p: Writer) => void} [then]  what it does after
 * @property {boolean} [leaf]  `then` makes no call: a 64-bit one keeps the stack as it was
 *     entered, so an exception in it is walked past with no unwind data
 *
 * @typedef {Object} Writer
 * @property {boolean} long
 * @property {number[]} bytes  the code so far, for what the calls below cannot say
 * @property {(reg: number, value: Arg) => void} load  a value into a register by its number
 * @property {(low: number) => number} parameter  a value the width of a pointer
 * @property {(name: string) => number} at        a variable's address
 * @property {(name: string) => number} routine   a routine's address
 * @property {(name: string, ...args: Arg[]) => void} call   an import called
 * @property {(object: string, slot: number, ...args: Arg[]) => void} method
 *     a method of the COM object a variable points at
 * @property {(name: string) => void} keep        the last answer into a variable
 * @property {(address: number, value: number, bytes?: number) => void} store
 */

/**
 * @param {Object} program
 * @param {32 | 64} program.bits
 * @param {number} [program.imageBase]  where it is linked
 * @param {Record<string, string[]>} program.imports  KERNEL32's ExitProcess is added
 * @param {string[]} program.cells       summed at the end
 * @param {string[]} [program.variables] a pointer's width each, as a cell is
 * @param {Record<string, number[]>} [program.data]
 * @param {Record<string, Routine>} program.routines
 * @param {Record<string, { tag?: number, methods: string[] }>} [program.objects]
 *     COM objects: the routines of a vtable, and the tag after the vtable's pointer
 * @param {(p: Writer) => void} program.main
 * @returns {Uint8Array}
 */
export function callProgram({ bits, imageBase, imports, cells, variables = [], data = {}, routines,
    objects = {}, main })
{
    const long = bits === 64;
    const width = bits / 8;
    const rex = long ? [0x48] : [];
    const names = Object.keys(routines);
    /** @param {number} count */
    const pointers = count=>new Array(count * width).fill(0);
    return buildExe({
        bits,
        ...imageBase === undefined ? {} : { imageBase },
        imports: { ...imports,
            'KERNEL32.dll': [...imports['KERNEL32.dll'] ?? [], 'ExitProcess'] },
        codeSize: ROUTINES_AT + names.length * ROUTINE_BYTES,
        data: {
            ...Object.fromEntries([...cells, ...variables].map(name=>[name, pointers(1)])),
            ...Object.fromEntries(Object.entries(objects).flatMap(([name, { methods }])=>[
                [name, pointers(2)], [`${name}.vtable`, pointers(methods.length)]])),
            ...data,
        },
        code: ({ iat, at, code })=>{
            /** @type {number[]} */
            const bytes = [];
            /** @param {string} name */
            const routine = name=>code(ROUTINES_AT + names.indexOf(name) * ROUTINE_BYTES);
            /** @param {number} low */
            const parameter = low=>low + (long ? HIGH : 0);
            /** @param {number} reg @param {Arg} value */
            const load = (reg, value)=>{
                const constant = typeof value === 'number' ? value : at(value.of);
                bytes.push(...long ? [0x48 | reg >> 3] : [], 0xb8 | reg & 7,
                    ...le(constant, width));
                if (typeof value !== 'number')
                {
                    // mov reg, [reg]
                    bytes.push(...long ? [0x48 | (reg >> 3) * 5] : [], 0x8b, (reg & 7) * 9);
                }
            };
            /** @param {Arg[]} args */
            const pass = args=>[...args.entries()].reverse().forEach(([i, value])=>{
                if (long && i < 4)
                {
                    load([1, 2, 8, 9][i], value);
                    return;
                }
                load(0, value);
                bytes.push(...long ? [0x48, 0x89, 0x44, 0x24, 8 * i] : [0x50]);
            });
            /** @type {Writer} */
            const p = {
                long, bytes, load, parameter, at, routine,
                call: (name, ...args)=>{
                    pass(args);
                    load(0, iat(name));
                    bytes.push(0xff, 0x10); // call [eax]
                },
                method: (object, slot, ...args)=>{
                    pass([{ of: object }, ...args]);
                    load(0, { of: object });
                    // call [[eax]+slot]
                    bytes.push(...rex, 0x8b, 0x00, 0xff, 0x90, ...le(slot * width, 4));
                },
                keep: name=>{
                    bytes.push(...rex, 0x89, 0xc1); // mov ecx, eax
                    load(0, at(name));
                    bytes.push(...rex, 0x89, 0x08); // mov [eax], ecx
                },
                store: (address, value, size = width)=>{
                    load(1, value);
                    load(0, address);
                    bytes.push(...size === 8 ? rex : [], 0x89, 0x08);
                },
            };
            if (long)
            {
                bytes.push(0x48, 0x83, 0xec, 0x68); // sub rsp, 68h
            }
            for (const [name, { tag = 0, methods }] of Object.entries(objects))
            {
                p.store(at(name), at(`${name}.vtable`));
                p.store(at(name) + width, parameter(tag));
                methods.forEach((method, slot)=>
                    p.store(at(`${name}.vtable`) + slot * width, routine(method)));
            }
            main(p);
            bytes.push(...rex, 0x31, 0xdb); // xor ebx, ebx
            for (const name of cells)
            {
                load(0, { of: name });
                bytes.push(...rex, 0x01, 0xc3); // add ebx, eax
            }
            bytes.push(...long
                ? [0x48, 0x89, 0xd9, 0x48, 0xc1, 0xe9, 0x20, // mov rcx, rbx; shr rcx, 32
                    0xc1, 0xe1, 0x18, 0x01, 0xd9] // shl ecx, 24; add ecx, ebx
                : [0x53]); // push ebx
            load(0, iat('ExitProcess'));
            bytes.push(0xff, 0x10);
            for (const [name, made] of Object.entries(routines))
            {
                const { count, cdecl, adds = {}, tag, then, leaf } = made;
                const start = ROUTINES_AT + names.indexOf(name) * ROUTINE_BYTES;
                assert.ok(bytes.length <= start, `${name} at ${start}, ${bytes.length} taken`);
                bytes.push(...new Array(start - bytes.length).fill(0xcc));
                if (long)
                {
                    // The registers' arguments into their homes, where the rest are.
                    bytes.push(0x48, 0x89, 0x4c, 0x24, 0x08, 0x48, 0x89, 0x54, 0x24, 0x10,
                        0x4c, 0x89, 0x44, 0x24, 0x18, 0x4c, 0x89, 0x4c, 0x24, 0x20);
                }
                /** @param {string} cell @param {number} nth @param {boolean} [field] */
                const add = (cell, nth, field)=>{
                    bytes.push(...rex, 0x8b, 0x4c, 0x24, width * (nth + 1), // mov ecx, [esp+n]
                        ...field ? [...rex, 0x8b, 0x49, width] : []); //       mov ecx, [ecx+width]
                    load(0, at(cell));
                    bytes.push(0xf0, ...rex, 0x01, 0x08); // lock add [eax], ecx
                };
                Object.entries(adds).forEach(([cell, nth])=>add(cell, nth));
                if (tag)
                {
                    add(tag, 0, true);
                }
                bytes.push(...long && !leaf ? [0x48, 0x83, 0xec, 0x28] : []); // sub rsp, 28h
                then?.(p);
                bytes.push(...long && !leaf ? [0x48, 0x83, 0xc4, 0x28] : [],
                    0x31, 0xc0, // xor eax, eax
                    ...long || cdecl ? [0xc3] : [0xc2, 4 * count, 0]);
            }
            return bytes;
        },
    });
}

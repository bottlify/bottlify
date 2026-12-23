/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program written once and built for either width, for the gates of guest
 * code: calls by name with numbers, data and values kept, each answer folded in
 * its order into EDI, which neither convention gives away and the program exits
 * with. What the system hands a program's own routines is `call-program.mjs`'s.
 */

import { createApp } from '../../modules/core/src/app.js';
import { assemble, buildExe } from './make-pe.mjs';

/** @param {number} value @returns {number[]} */
export const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];

/** @param {number} seed */
export const random = seed=>{
    let state = seed >>> 0;
    return (/** @type {number} */ n)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return (state >>> 8) % n;
    };
};

/** Where a value lies: a data entry by name, or eight bytes of the main routine's own frame. */
export const FRAME = Object.freeze({ frame: true });
/** What one is given as: its address, or the pointer it holds. */
export const at = (/** @type {Place} */ place)=>({ address: place });
export const held = (/** @type {string} */ name)=>({ value: name });

/**
 * @typedef {string | typeof FRAME} Place
 * @typedef {number | { address: Place } | { value: string }} Argument
 * @typedef {Object} Writer
 * @property {boolean} long
 * @property {(name: string, args?: Argument[]) => void} call
 * @property {() => void} fold  EAX into the exit code.
 * @property {(place: Place, offset?: number) => void} foldWord  A dword there into it.
 * @property {(one: string, other: string) => void} foldSame  Whether two dwords are the same.
 * @property {(place: Place, offset: number, value: number) => void} store
 * @property {(source: Place, offset: number, into: string) => void} copy  A dword.
 * @property {(name: string, offset?: number) => void} keep  EAX or RAX into a data entry.
 * @property {(name: string) => void} load  A data entry's pointer into EAX or RAX.
 * @property {(name: string) => void} address  Its address.
 * @property {(name: string, value: number) => void} add  A number to a data entry's dword.
 * @property {(label: string) => void} label
 * @property {(jump: 'jz' | 'jnz' | 'jmp', label: string) => void} jump
 * @property {() => void} test  EAX against zero.
 * @property {(name: string, offset: number, value: number) => void} compare
 * @property {(one: string, other: string) => void} compareWords
 * @property {() => void} exit  ExitProcess with what was folded.
 */

/**
 * @param {32 | 64} bits
 * @param {{ imports: Record<string, string[]>, data?: Record<string, number>,
 *     text?: Record<string, string>,
 *     routines?: Record<string, { args: number, body: (w: Writer) => void }> }} what
 *     `data`: bytes of zeros by name; `routines`: a procedure the program makes threads of or
 *     hands on, its address taken as `at(name)`, which returns 0 and pops its arguments.
 * @param {(w: Writer) => void} main
 */
export function widthProgram(bits, { imports, data = {}, text = {}, routines = {} }, main){
    const long = bits === 64;
    const ROUTINES_AT = 0x8000;
    const ROUTINE = 0x400;
    const names = Object.keys(routines);
    return buildExe({
        bits, imports, codeSize: 0x10000,
        data: { ...Object.fromEntries(Object.entries(data)
            .map(([name, size])=>[name, new Array(size).fill(0)])),
        ...Object.fromEntries(Object.entries(text)
            .map(([name, value])=>[name, [...Buffer.from(value), 0]])) },
        code: ({ iat, at: placed, code })=>{
            const addressOf = (/** @type {string} */ name)=>(names.includes(name)
                ? code(ROUTINES_AT + names.indexOf(name) * ROUTINE) : placed(name));
            const written = (/** @type {number} */ from, /** @type {(w: Writer) => void} */ body)=>{
                /** @type {any[]} */
                const parts = [];
                let size = 0;
                const put = (/** @type {number[]} */ ...bytes)=>{
                    parts.push(...bytes);
                    size += bytes.length;
                };
                /** An operand in the frame: [ebp+disp32], or rbp, by the same ModRM's mod. */
                const inFrame = (/** @type {number[]} */ op, /** @type {number} */ offset)=>
                    put(...op.slice(0, -1), op[op.length - 1] | 0x80, ...u32(offset));
                /** An operand by its place, RIP-relative at 64 bits: `after`, the bytes past it. */
                const operand = (/** @type {number[]} */ op, /** @type {number} */ to, after = 0)=>{
                    put(...op);
                    put(...u32(long ? to - (code(from + size) + 4 + after) : to));
                };
                const operandAt = (/** @type {number[]} */ op, /** @type {Place} */ place,
                    /** @type {number} */ offset, after = 0)=>(typeof place === 'string'
                    ? operand(op, placed(place) + offset, after) : inFrame(op, offset));
                const REGISTERS = [[0xb9, 0x0d, 0x48], [0xba, 0x15, 0x48], [0xb8, 0x05, 0x4c],
                    [0xb9, 0x0d, 0x4c]];
                /** @type {Writer} */
                const w = {
                    long,
                    call(name, args = []){
                        if (!long)
                        {
                            for (const arg of [...args].reverse())
                            {
                                if (typeof arg === 'number')
                                {
                                    put(0x68, ...u32(arg));
                                }
                                else if ('address' in arg && typeof arg.address === 'string')
                                {
                                    put(0x68, ...u32(addressOf(arg.address)));
                                }
                                else if ('address' in arg)
                                {
                                    put(0x55); // push ebp
                                }
                                else
                                {
                                    put(0xff, 0x35, ...u32(placed(arg.value)));
                                }
                            }
                        }
                        // The stack's arguments first: they go through RAX.
                        else for (let i = args.length - 1; i >= 0; i--)
                        {
                            const arg = args[i];
                            const [move, modrm, rex] = i < 4 ? REGISTERS[i] : [0xb8, 0x05, 0x48];
                            if (typeof arg !== 'number' && 'address' in arg
                                && typeof arg.address !== 'string')
                            {
                                inFrame([rex, 0x8d, modrm], 0);
                            }
                            else if (typeof arg !== 'number')
                            {
                                operand([rex, 'address' in arg ? 0x8d : 0x8b, modrm],
                                    'address' in arg ? addressOf(/** @type {string} */ (arg.address))
                                        : placed(arg.value));
                            }
                            else
                            {
                                // mov r32, imm32, which clears the register's upper half.
                                put(...i >= 2 && i < 4 ? [0x41] : [], move, ...u32(arg));
                            }
                            if (i >= 4)
                            {
                                put(0x48, 0x89, 0x44, 0x24, 0x20 + (i - 4) * 8);
                            }
                        }
                        operand([0xff, 0x15], iat(name));
                    },
                    // imul edi, edi, 31; add edi, eax
                    fold: ()=>put(0x6b, 0xff, 0x1f, 0x01, 0xc7),
                    foldWord(place, offset = 0){
                        operandAt([0x8b, 0x05], place, offset);
                        w.fold();
                    },
                    foldSame(one, other){
                        operand([0x8b, 0x05], placed(one));
                        operand([0x3b, 0x05], placed(other));
                        put(0x0f, 0x94, 0xc0, 0x0f, 0xb6, 0xc0); // sete al; movzx eax, al
                        w.fold();
                    },
                    copy(source, offset, into){
                        operandAt([0x8b, 0x05], source, offset);
                        operand([0x89, 0x05], placed(into));
                    },
                    store(place, offset, value){
                        operandAt([0xc7, 0x05], place, offset, 4);
                        put(...u32(value));
                    },
                    keep: (name, offset = 0)=>operand([...long ? [0x48] : [], 0x89, 0x05],
                        placed(name) + offset),
                    load: name=>operand([...long ? [0x48] : [], 0x8b, 0x05], placed(name)),
                    // lea rax, [name] / mov eax, name
                    address: name=>operand(long ? [0x48, 0x8d, 0x05] : [0xb8], addressOf(name)),
                    add(name, value){
                        operand([0x81, 0x05], placed(name), 4);
                        put(...u32(value));
                    },
                    label: label=>void parts.push({ label }),
                    jump(jump, to){
                        parts.push({ jump, to });
                        size += jump === 'jmp' ? 5 : 6;
                    },
                    test: ()=>put(0x85, 0xc0),
                    compare(name, offset, value){
                        operand([0x81, 0x3d], placed(name) + offset, 4);
                        put(...u32(value));
                    },
                    compareWords(one, other){
                        operand([0x8b, 0x05], placed(one));
                        operand([0x3b, 0x05], placed(other));
                    },
                    exit(){
                        put(...long ? [0x89, 0xf9] : [0x57]);
                        operand([0xff, 0x15], iat('ExitProcess'));
                    },
                };
                // The home space, room for twelve arguments and the frame's eight bytes, RSP a
                // multiple of 16 at a call.
                if (long)
                {
                    put(0x48, 0x83, 0xec, 0x68);
                }
                if (from === 0)
                {
                    // sub esp, 8; mov ebp, esp / lea rbp, [rsp+96]; xor edi, edi
                    put(...long ? [0x48, 0x8d, 0x6c, 0x24, 0x60] : [0x83, 0xec, 0x08, 0x89, 0xe5],
                        0x31, 0xff);
                }
                body(w);
                const bytes = assemble(parts);
                if (bytes.length !== size)
                {
                    throw new Error(`width program: ${size} bytes counted, ${bytes.length} made`);
                }
                return bytes;
            };
            const head = written(0, main);
            const image = new Array(ROUTINES_AT + names.length * ROUTINE).fill(0xcc);
            head.forEach((byte, i)=>{
                image[i] = byte;
            });
            names.forEach((name, index)=>{
                const from = ROUTINES_AT + index * ROUTINE;
                // add rsp, 104; xor eax, eax; ret, a stdcall one's arguments popped
                const { args, body } = routines[name];
                const bytes = [...written(from, body),
                    ...long ? [0x48, 0x83, 0xc4, 0x68] : [], 0x31, 0xc0,
                    ...long ? [0xc3] : [0xc2, args * 4, 0x00]];
                bytes.forEach((byte, i)=>{
                    image[from + i] = byte;
                });
            });
            return image;
        },
    });
}

/**
 * A run's exit code, how many of its calls to the functions `crossed` names
 * reached the host, what the page was told of the cursor, and why looks at a queue
 * reached it.
 *
 * @param {Uint8Array} executable @param {RegExp} crossed
 * @param {Record<string, any>} [options]
 * @param {(app: any) => (() => void) | void} [during]  once the program is started; what it
 *     answers is called as the program ends
 */
export async function run(executable, crossed, options = {}, during = undefined){
    const app = await createApp({ executable, ...options });
    /** Each time the page was told to show or hide the cursor. @type {boolean[]} */
    const shown = [];
    app.on('cursor', (/** @type {any} */ cursor)=>shown.push(cursor?.shown !== false));
    try
    {
        const running = app.run({ timeoutMs: 100_000 });
        const ended = during?.(app);
        const code = (await running) >>> 0;
        ended?.();
        const bridge = /** @type {any[]} */ (app.diagnostics())
            .find(layer=>layer.name === 'bridge');
        const calls = (bridge?.metrics?.byFunction ?? [])
            .map((/** @type {string} */ line)=>line.split(' '))
            .filter((/** @type {string[]} */ [name])=>crossed.test(name))
            .reduce((/** @type {number} */ sum, /** @type {string[]} */ parts)=>
                sum + Number(parts[1]), 0);
        const { looks } = /** @type {any[]} */ (app.diagnostics())
            .find(layer=>layer.name === 'win32').metrics;
        return { code, calls, shown, looks };
    }
    finally
    {
        await app.dispose();
    }
}

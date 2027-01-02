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
import { FRAME, widthCode } from './width-code.mjs';

export { FRAME };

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

/** What a place is given as, a data entry or sixteen bytes of the main routine's own frame. */
export const at = (/** @type {Place} */ place)=>({ address: place });
/** What a data entry holds. */
export const held = (/** @type {string} */ name)=>({ of: name });

/**
 * @typedef {string | typeof FRAME} Place
 * @typedef {number | { address: Place } | { of: string } | { float: number }} Argument
 * @typedef {Object} Writer
 * @property {boolean} long
 * @property {(name: string, args?: Argument[]) => void} call
 * @property {(object: string, slot: number, args?: Argument[]) => void} method  A method of the
 *     COM object a data entry points at.
 * @property {(name: string, offset: number, value: number) => void} storeThrough  A dword past
 *     the address a data entry holds.
 * @property {(name: string, offset: number, from: string) => void} copyThrough  A data entry's
 *     dword there.
 * @property {(...bytes: number[]) => void} put  Instructions as they are, of the width's own.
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
 * @param {{ imports: Record<string, string[]>, data?: Record<string, number | number[]>,
 *     text?: Record<string, string>,
 *     routines?: Record<string, { args: number, answers?: number,
 *     body: (w: Writer) => void }>, reserve?: number, high?: boolean, room?: number }} what
 *     `data`: bytes by name, or how many zeros; `routines`: a procedure the program makes
 *     threads of or hands on, its address taken as `at(name)`, which returns `answers`, or 0,
 *     and pops its arguments. `reserve`, `high`: `buildExe`'s. `room`: bytes of the main
 *     procedure's code, at most.
 * @param {(w: Writer) => void} main
 */
export function widthProgram(bits, { imports, data = {}, text = {}, routines = {}, reserve = 0,
    high = false, room: ROUTINES_AT = 0x8000 }, main)
{
    const long = bits === 64;
    const ROUTINE = 0x800;
    const names = Object.keys(routines);
    return buildExe({
        bits, imports, reserve, high, codeSize: ROUTINES_AT + names.length * ROUTINE
            + (reserve > 0 || high ? ROUTINE : 0),
        data: { ...Object.fromEntries(Object.entries(data)
            .map(([name, bytes])=>[name, typeof bytes === 'number'
                ? new Array(bytes).fill(0) : bytes])),
        ...Object.fromEntries(Object.entries(text)
            .map(([name, value])=>[name, [...Buffer.from(value), 0]])) },
        code: ({ iat, at: placed, code })=>{
            const addressOf = (/** @type {string} */ name)=>(names.includes(name)
                ? code(ROUTINES_AT + names.indexOf(name) * ROUTINE) : placed(name));
            /**
             * Its code, `room` bytes at most; the main routine keeps a frame and a fold.
             *
             * @param {(w: Writer) => void} body @param {number} room
             */
            const written = (body, room, keepsFrame = false)=>{
                const { parts, put, load, on, call, keep, method } = widthCode({ long,
                    at: placed, iat });
                /** Memory at a place, as `on` takes it. */
                const spot = (/** @type {Place} */ place, offset = 0)=>(typeof place === 'string'
                    ? placed(place) + offset : { ...FRAME, offset });
                const valueOf = (/** @type {Argument} */ arg)=>(typeof arg === 'number' ? arg >>> 0
                    : 'of' in arg || 'float' in arg ? arg
                        : typeof arg.address === 'string' ? addressOf(arg.address) : FRAME);
                /** EAX and a dword there: `mov eax, [there]`, `cmp eax, [there]`. */
                const [MOVE, COMPARE] = [[0x8b], [0x3b]];
                /** @type {Writer} */
                const w = {
                    long,
                    put,
                    call: (name, args = [])=>call(name, ...args.map(valueOf)),
                    method: (object, slot, args = [])=>
                        method(object, slot, ...args.map(valueOf)),
                    storeThrough(name, offset, value){
                        load(1, held(name));
                        put(0xc7, 0x81, ...u32(offset), ...u32(value)); // mov [ecx+offset], value
                    },
                    copyThrough(name, offset, from){
                        on(spot(from, 0), MOVE, 0);
                        load(1, held(name));
                        put(0x89, 0x81, ...u32(offset)); // mov [ecx+offset], eax
                    },
                    // imul edi, edi, 31; add edi, eax
                    fold: ()=>put(0x6b, 0xff, 0x1f, 0x01, 0xc7),
                    foldWord(place, offset){
                        on(spot(place, offset), MOVE, 0);
                        w.fold();
                    },
                    foldSame(one, other){
                        w.compareWords(one, other);
                        put(0x0f, 0x94, 0xc0, 0x0f, 0xb6, 0xc0); // sete al; movzx eax, al
                        w.fold();
                    },
                    copy(source, offset, into){
                        on(spot(source, offset), MOVE, 0);
                        on(placed(into), [0x89], 0);
                    },
                    store: (place, offset, value)=>
                        on(spot(place, offset), [0xc7], 0, ...u32(value)),
                    keep: (name, offset = 0)=>keep(placed(name) + offset),
                    load: name=>load(0, held(name)),
                    address: name=>load(0, addressOf(name)),
                    add: (name, value)=>on(placed(name), [0x81], 0, ...u32(value)),
                    label: label=>put({ label }),
                    jump: (jump, to)=>put({ jump, to }),
                    test: ()=>put(0x85, 0xc0),
                    compare: (name, offset, value)=>
                        on(placed(name) + offset, [0x81], 7, ...u32(value)),
                    compareWords(one, other){
                        on(placed(one), MOVE, 0);
                        on(placed(other), COMPARE, 0);
                    },
                    exit(){
                        put(...long ? [0x89, 0xf9] : [0x57]); // mov ecx, edi / push edi
                        load(0, iat('ExitProcess'));
                        put(0xff, 0x10);
                    },
                };
                // The home space, room for twelve arguments and the frame's sixteen bytes, RSP a
                // multiple of 16 at a call.
                put(...long ? [0x48, 0x83, 0xec, 0x78] : []);
                if (keepsFrame)
                {
                    // sub esp, 16; mov ebp, esp / lea rbp, [rsp+96]; xor edi, edi
                    put(...long ? [0x48, 0x8d, 0x6c, 0x24, 0x60] : [0x83, 0xec, 0x10, 0x89, 0xe5],
                        0x31, 0xff);
                }
                body(w);
                const bytes = assemble(parts);
                if (bytes.length > room)
                {
                    throw new Error(`width program: ${bytes.length} bytes in ${room}`);
                }
                return bytes;
            };
            const head = written(main, ROUTINES_AT, true);
            const image = new Array(ROUTINES_AT + names.length * ROUTINE).fill(0xcc);
            head.forEach((byte, i)=>{
                image[i] = byte;
            });
            names.forEach((name, index)=>{
                const from = ROUTINES_AT + index * ROUTINE;
                // add rsp, 120; mov eax, the answer; ret, a stdcall one's arguments popped
                const { args, answers = 0, body } = routines[name];
                const bytes = [...written(body, ROUTINE - 8),
                    ...long ? [0x48, 0x83, 0xc4, 0x78] : [], 0xb8, ...u32(answers),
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
    /** And at what time of the clock. @type {number[]} */
    const shownAt = [];
    app.on('cursor', (/** @type {any} */ cursor)=>{
        shown.push(cursor?.shown !== false);
        shownAt.push(performance.now());
    });
    try
    {
        const running = app.run({ timeoutMs: 100_000 });
        const ended = during?.(app);
        const code = (await running) >>> 0;
        ended?.();
        const bridge = /** @type {any[]} */ (await app.debug.tables())
            .find(layer=>layer.name === 'bridge');
        const calls = (bridge?.metrics?.byFunction ?? [])
            .map((/** @type {string} */ line)=>line.split(' '))
            .filter((/** @type {string[]} */ [name])=>crossed.test(name))
            .reduce((/** @type {number} */ sum, /** @type {string[]} */ parts)=>
                sum + Number(parts[1]), 0);
        const { looks } = /** @type {any[]} */ (await app.debug.tables())
            .find(layer=>layer.name === 'win32').metrics;
        return { code, calls, shown, shownAt, looks };
    }
    finally
    {
        await app.dispose();
    }
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Seeded 32-bit programs of integer instructions alone, or with the x87's, SSE's or MMX's among
 * them: random operands and addresses, forward and backward branches between instructions, calls
 * and returns. The gate of an emitter that carries only part of the translator, which the mixed
 * pool of `sequences.js` seldom reaches.
 */

import { ByMod, Group, ONE_BYTE, Prefixed, THREE_BYTE_38, THREE_BYTE_3A, TWO_BYTE, X87 }
    from '../decode/table.js';
import { HALT, random } from './sequences.js';

/** Every x87 instruction: its first byte, and its second or the row of its memory form.
 * @type {{ op: string, escape: number, second: number, memory: boolean }[]} */
const FORMS = X87.flatMap(({ mem, reg }, k)=>[
    ...mem.map((entry, row)=>({ entry, second: row, memory: true })),
    ...Object.entries(reg).map(([second, entry])=>({ entry, second: Number(second),
        memory: false })),
].flatMap(({ entry, ...form })=>(entry
    ? [{ op: entry.op, escape: 0xd8 + k, ...form }] : [])));
const FORM_OPS = [...new Set(FORMS.map(({ op })=>op))];
/** The values a program's expressions keep on the stack from one to another. */
const HELD = 2;
/** What compiled code is mostly made of: else a stack of eight is seldom anything but wrong. */
const COMMON = ['fld', 'fld', 'fld', 'fild', 'fldz', 'fld1', 'fstp', 'fstp', 'fst', 'fistp', 'fxch',
    'fmul', 'fadd', 'fsub', 'faddp', 'fmulp', 'fsubrp', 'fdivp', 'fcomp', 'fcomi', 'fnstsw',
    'fldcw', 'fchs'];

/** Every form of an instruction of the decoder's maps: its prefix, the bytes before its ModRM, the
 * row it takes there or -1, and whether it is of memory, of registers or of either.
 * @typedef {{ op: string, forms: readonly string[], prefix: number[], bytes: number[], row: number,
 *     memory: boolean, register: boolean, immediate: boolean }} TableForm */
const PREFIXES = /** @type {const} */ ({ '': [], '66': [0x66], 'f3': [0xf3], 'f2': [0xf2] });

/** The forms under a place in the decoder's maps.
 * @param {any} entry @param {number[]} bytes @returns {Generator<TableForm>} */
function* formsOf(entry, bytes, { prefix = /** @type {number[]} */ ([]), row = -1, memory = true,
    register = true } = {})
{
    const under = { prefix, row, memory, register };
    if (entry instanceof Prefixed)
    {
        for (const [key, own] of Object.entries(PREFIXES))
        {
            yield* formsOf(/** @type {any} */ (entry).variants[key], bytes,
                { ...under, prefix: [...own] });
        }
    }
    else if (entry instanceof Group)
    {
        for (const [k, one] of entry.entries.entries())
        {
            yield* formsOf(one, bytes, { ...under, row: k });
        }
    }
    else if (entry instanceof ByMod)
    {
        yield* formsOf(entry.memory, bytes, { ...under, register: false });
        yield* formsOf(entry.register, bytes, { ...under, memory: false });
    }
    else if (entry?.op !== undefined)
    {
        const forms = /** @type {readonly string[]} */ (entry.forms ?? []);
        yield { op: entry.op, forms, prefix, bytes, row,
            memory: memory && forms.some(form=>/^[EMWQ]/.test(form)),
            register: register && !forms.some(form=>form[0] === 'M'),
            immediate: forms.includes('Ib') };
    }
}
/** Every form of the maps but the x87's, which `FORMS` has. */
export const TABLE_FORMS = /** @type {[any[], number[]][]} */ ([[ONE_BYTE, []], [TWO_BYTE, [0x0f]],
    [THREE_BYTE_38, [0x0f, 0x38]], [THREE_BYTE_3A, [0x0f, 0x3a]]])
    .flatMap(([map, escape])=>[...map].flatMap((entry, k)=>[...formsOf(entry, [...escape, k])]));

/** @param {TableForm} form */
const isMmx = ({ op, forms })=>op === 'emms' || forms.some(form=>/^[PQN]/.test(form));
/** @param {TableForm} form */
const isVector = ({ op, forms })=>/mxcsr$/.test(op) || forms.some(form=>/^[VWU]/.test(form));
const MMX_FORMS = TABLE_FORMS.filter(isMmx);
const VECTOR_FORMS = TABLE_FORMS.filter(form=>!isMmx(form) && isVector(form));
/** Of the rest any but the branches, which the programs write themselves. */
export const PLAIN_FORMS = TABLE_FORMS.filter(form=>!isMmx(form) && !isVector(form)
    && !/^(j.*|call|ret|loop.*)$/.test(form.op));
export const VECTOR_OPS = [...new Set(VECTOR_FORMS.map(({ op })=>op))];
export const MMX_OPS = [...new Set(MMX_FORMS.map(({ op })=>op))];
/** What compiled code is mostly made of, the low lanes' forms above all. */
const VECTOR_COMMON = ['movss', 'movss', 'movss', 'movsd', 'movsd', 'movaps', 'movaps', 'movdqa',
    'addss', 'mulss', 'subss', 'divss', 'addsd', 'mulsd', 'sqrtss', 'xorps', 'pxor', 'shufps',
    'cvtsi2ss', 'cvttss2si', 'cvtss2sd', 'cvtsd2ss', 'movd', 'maxss', 'minss'];
const COMPARES = ['comiss', 'ucomiss', 'comisd', 'ucomisd'];

const ALU = [0, 1, 2, 3, 4, 5, 6, 7];

/** @param {number} value */
const dword = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/**
 * One program's bytes, ending in `hlt`: `length` instructions, or as many as the seed says, the
 * shares of them that are the x87's, that compilers write less often, SSE's, MMX's, strings, and
 * any others of the decoder's tables under any prefix.
 *
 * @param {number} seed @param {number} [length] @param {number} [x87] @param {number} [rest]
 * @param {number} [vectors] @param {number} [mmx] @param {number} [strings] @param {number} [any]
 * @returns {Uint8Array}
 */
export function integerProgram(seed, length, x87 = 0, rest = 0, vectors = 0, mmx = 0,
    strings = 0, any = 0)
{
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
            // A bit tested for the branch after it, a move between them, the flags dead or not.
            ()=>[...prefix, 0x0f, ...next() < 0.5 ? [0xa3, ...either(written())]
                : [0xba, ...either(4), below(32)],
            ...next() < 0.3 ? [0x8b, ...memory(written())] : [],
            0x72 | below(2), 2, 0x89, 0xc0 | written() << 3 | written(),
            ...next() < 0.7 ? [0x85, 0xc0] : []],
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
    /** String instructions as they are written: any with any prefix, a repeated one after its
     * count, and the loops made of them, back to where they begin. @param {number} at */
    const stringItems = at=>{
        const form = [0xa4, 0xa5, 0xa6, 0xa7, 0xaa, 0xab, 0xac, 0xad, 0xae, 0xaf][below(10)];
        const word = (form & 1) === 1 && next() < 0.2 ? [0x66] : [];
        const back = { cc: 5, to: at, near: false };
        switch (below(6))
        {
            case 0: case 1:
                return [[...word, ...[[], [0xf3], [0xf2]][below(3)],
                    ...next() < 0.15 ? [[0x64], [0x3e]][below(2)] : [], form]];
            case 2:
                // mov ecx, count; maybe a load of esi, or a pcmpistri, whose answer is in ecx; rep
                // movs or stos
                return [[0xb9, ...dword(next() < 0.1 ? 0 : 1 + below(90))],
                    ...next() < 0.3 ? [[0x8b, ...memory(6)]] : [],
                    ...next() < 0.15
                        ? [[0x66, 0x0f, 0x3a, 0x63, 0xc0 | below(64), below(256)]] : [],
                    [...word, 0xf3, (next() < 0.5 ? 0xa4 : 0xaa) | form & 1]];
            case 3:
                // movs; cmp edi or esi with a register, either way round; jne
                return [[...word, 0xa4 | form & 1], [0x39, next() < 0.5
                    ? 0xc0 | written() << 3 | 6 + below(2) : 0xc0 | 6 + below(2) << 3 | written()],
                back];
            case 4:
                // The string instruction; dec ecx; jnz
                return [[...word, form], [0x49], back];
            default:
                // lods or scas; add or test; jne
                return [[...word, (next() < 0.5 ? 0xac : 0xae) | form & 1],
                    next() < 0.5 ? [0x01, 0xc3] : [0x85, 0xc0], back];
        }
    };
    /** An SSE instruction, of the operations given or any. @param {string[]} [among] */
    const vectorItem = (among = next() < 0.5 ? VECTOR_COMMON : VECTOR_OPS)=>{
        const op = among[below(among.length)];
        const forms = VECTOR_FORMS.filter(form=>form.op === op);
        const { prefix, bytes, row, memory: held, register, immediate }
            = forms[below(forms.length)];
        const reg = row >= 0 ? row : written();
        return [...prefix, ...bytes, ...held && (!register || next() < 0.4) ? memory(reg)
            : [0xc0 | reg << 3 | written()], ...immediate ? [below(256)] : []];
    };
    /** An MMX instruction, a twelfth of them `emms`: any of the eight registers. */
    const mmxItem = ()=>{
        const op = next() < 0.08 ? 'emms' : MMX_OPS[below(MMX_OPS.length)];
        const forms = MMX_FORMS.filter(form=>form.op === op);
        const { prefix, bytes, row, memory: held, register, immediate }
            = forms[below(forms.length)];
        const reg = row >= 0 ? row : below(8);
        return op === 'emms' ? bytes : [...prefix, ...bytes, ...held && (!register || next() < 0.4)
            ? memory(reg) : [0xc0 | reg << 3 | below(8)],
        ...immediate ? [next() < 0.8 ? below(20) : below(256)] : []];
    };
    /** Any other instruction, or a `loop` or `jecxz` back to one near it or past a `mov`.
     * @param {number} back  the bytes back to the instruction it may go to */
    const anyItem = back=>{
        if (next() < 0.15)
        {
            const near = [...next() < 0.2 ? [0x67] : [], 0xe0 | below(4)];
            return back < 100 && next() < 0.7 ? [...near, -(back + near.length + 1) & 0xff]
                : [...near, 5, 0xb8 | written(), ...dword(below(2 ** 32))];
        }
        const form = PLAIN_FORMS[below(PLAIN_FORMS.length)];
        const { prefix, bytes, row, memory: held, register, forms } = form;
        const word = next() < 0.1;
        const short = next() < 0.04;
        const own = [...word ? [0x66] : [], ...short ? [0x67] : [],
            ...next() < 0.08 ? [[0x26], [0x36], [0x3e], [0x64], [0x65], [0xf2], [0xf3]][below(7)]
                : []];
        const reg = row >= 0 ? row : written();
        const modrm = row < 0 && !forms.some(one=>/^[EGMSR]/.test(one)) ? []
            : held && (!register || next() < 0.5) ? short ? [0x40 | reg << 3 | below(8), below(64)]
                : memory(reg) : [0xc0 | reg << 3 | written()];
        const wide = word || prefix[0] === 0x66 ? 2 : 4;
        const most = forms.reduce((sum, one)=>sum + (/^Ibs?$/.test(one) ? 1 : one === 'Iw' ? 2
            : one[0] === 'I' ? wide : one[0] === 'O' ? short ? 2 : 4 : 0), 0);
        return [...own, ...prefix, ...bytes, ...modrm,
            ...Array.from({ length: most }, ()=>below(next() < 0.5 ? 4 : 256))];
    };
    /** x87 code that leaves the stack as deep as it was, past `HELD` values under it, as an
     * expression's is: floats loaded, moved, computed and stored. */
    const expression = ()=>{
        const out = [];
        let deep = HELD;
        const inside = ()=>below(deep);
        for (let left = 2 + below(8); left > 0 || deep > HELD; left--)
        {
            const closing = left <= 0;
            const operation = below(8);
            // The fields 2 and 3 are the compares.
            const row = operation === 2 || operation === 3 ? 1 : operation;
            const free = deep > HELD ? 11 : next() < 0.5 ? 1 : 8;
            switch (closing || deep > 6 ? 8 + below(3) : below(free))
            {
                case 0: case 1: out.push(0xd9, ...memory(0)); deep++; break;
                case 2: out.push(0xd9, next() < 0.5 ? 0xe8 : 0xee); deep++; break;
                case 3: out.push(0xd9, 0xc0 | inside()); deep++; break;
                case 4: out.push(0xd8, 0xc0 | row << 3 | inside()); break;
                case 5: out.push(0xdc, 0xc0 | row << 3 | inside()); break;
                case 6: out.push(0xd8, ...memory(row)); break;
                case 7: out.push(...[[0xd9, 0xe0], [0xd9, 0xe1], [0xd9, 0xfa],
                    [0xd9, 0xc8 | inside()], [0xdd, 0xd0 | inside()], [0xd9, ...memory(2)],
                ][below(6)]); break;
                case 8: out.push(0xd9, ...memory(3)); deep--; break;
                default: out.push(...deep > 1 && next() < 0.8
                    ? [0xde, 0xc0 | row << 3 | 1 + below(deep - 1)] : [0xdd, 0xd8]); deep--;
            }
        }
        return out;
    };
    /** @type {(number[] | { cc: number, to: number, near: boolean })[]} */
    const items = x87 > 0 && next() < 0.6
        ? [Array.from({ length: HELD }, ()=>[0xd9, ...memory(0)]).flat()] : [];
    const size = (/** @type {typeof items[0]} */ item)=>(Array.isArray(item) ? item.length
        : item.cc === 17 ? 5 : 6);
    const expressions = items.length > 0 ? 0.8 : 0.2;
    const count = length ?? 3 + below(next() < 0.2 ? 60 : 18);
    for (let i = 0; i < count; i++)
    {
        if (x87 > 0 && next() < x87)
        {
            items.push(next() < expressions ? expression() : x87Item());
            continue;
        }
        if (any > 0 && next() < any)
        {
            const from = Math.max(0, items.length - below(6));
            items.push(anyItem(items.slice(from).reduce((sum, item)=>sum + size(item), 0)));
            continue;
        }
        if (strings > 0 && next() < strings)
        {
            items.push(...stringItems(items.length));
            continue;
        }
        if (mmx > 0 && next() < mmx)
        {
            items.push(mmxItem());
            continue;
        }
        if (vectors > 0 && next() < vectors)
        {
            if (next() < 0.8)
            {
                items.push(vectorItem());
                continue;
            }
            // A compare and the branch it is for, with or without code of the block's between.
            items.push(vectorItem(COMPARES));
            for (let between = below(3); between > 0; between--)
            {
                items.push(vectorItem(VECTOR_COMMON));
            }
            items.push({ cc: below(16), to: below(count + 1), near: false });
            continue;
        }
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
 * @param {number} [x87]  the share of its instructions that are the x87's
 * @param {number} [mmx]  and MMX's
 * @returns {Uint8Array}  whole pages, the slots on the last
 */
export function hostedProgram(seed, base, x87 = 0, mmx = 0){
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
        const piece = integerProgram(below(2 ** 31), 1 + below(12), x87, 0.3, 0, mmx).slice(0, -1);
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

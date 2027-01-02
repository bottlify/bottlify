/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What each command of Shader Model 4 to 5 that computes answers, by the specification of
 * Direct3D 11.3 and not by another translator: for every command, every modifier of its sources
 * and saturation, a compute shader of that one command is translated by the core in Rust and run on
 * the GPU over values chosen for its edges, and each lane is held to the number worked out here.
 *
 * Then a shader of each form a command of textures or memory has, and of each system value
 * (`sm5-forms.mjs`): translated, and taken by the browser. What typed buffers and atomic operations
 * leave (`sm5-memory.mjs`), and what textures are read as (`sm5-texels.mjs`), is held to numbers
 * too.
 *
 *   node tools/gates/sm5-gate.mjs [--headed]
 *
 * Exits 1 on any difference, and on a command refused.
 */

import { assemble, dclTemps, dclThreadGroup, dclUavRaw, ishl, ldRaw, lu, modified, r, ret, storeRaw,
    u, vThreadID } from '../../modules/core/src/layers/graphics/d3d10/shader-fixtures.js';
// reference: the values the gate compares are worked out here, and no renderer is run
import { parseDxbc, SHADER_KIND } from '../../modules/core/src/layers/graphics/d3d10/dxbc.js';
import { MODIFIER, OPCODE, OPERAND } from '../../modules/core/src/layers/graphics/d3d10/sm4.js';
import { rustShaders } from
    '../../modules/core/src/layers/graphics/d3d10-core/rust-shaders.fixture.js';
import { isMain } from '../lib/common.mjs';
import { onGatePage } from './gate-page.mjs';
import { forms } from './sm5-forms.mjs';
import { differs, ELEMENTS, memoryRuns } from './sm5-memory.mjs';
import { misread, READS, textureReads } from './sm5-texels.mjs';

const held = new DataView(new ArrayBuffer(8));
/** @param {number} value */
const bitsOf = value=>(held.setFloat32(0, value), held.getUint32(0));
/** @param {number} bits */
const floatOf = bits=>(held.setUint32(0, bits >>> 0), held.getFloat32(0));
/** @param {number} low @param {number} high */
const doubleOf = (low, high)=>(held.setUint32(0, high >>> 0), held.setUint32(4, low >>> 0),
held.getFloat64(0));
/** @param {number} value @returns {[number, number]} */
const wordsOf = value=>(held.setFloat64(0, value), [held.getUint32(4), held.getUint32(0)]);

/** A denormal is nought to what computes, in and out. @param {number} value */
const flushed = value=>(Math.abs(value) < 2 ** -126 ? value * 0 : value);
const TRUE = 0xffffffff;
/** @param {number} value */
const roundEven = value=>{
    const low = Math.floor(value), part = value - low;
    return part < 0.5 || part === 0.5 && low % 2 === 0 ? low : low + 1;
};
/** @param {number} value @param {number} least @param {number} most */
const whole = (value, least, most)=>(Number.isNaN(value) ? 0
    : Math.min(Math.max(Math.trunc(value), least), most));
const INT = /** @type {const} */ ([-(2 ** 31), 2 ** 31 - 1]), UINT = /** @type {const} */ ([0,
    2 ** 32 - 1]);
/** A minimum and a maximum give the one that is a number.
 * @param {(a: number, b: number) => number} of */
const numbered = of=>(/** @type {number} */ a, /** @type {number} */ b)=>
    (Number.isNaN(a) ? b : Number.isNaN(b) ? a : of(a, b));
/** @param {number} bits  a half's */
const halfOf = bits=>{
    const [sign, e, f] = [bits >> 15 & 1 ? -1 : 1, bits >> 10 & 31, bits & 1023];
    return sign * (e === 31 ? f ? NaN : Infinity
        : e ? (1 + f / 1024) * 2 ** (e - 15) : f / 2 ** 24);
};
/** The halves a float may be made: the nearest, or the next to nought. @param {number} value */
const toHalves = value=>{
    if (Number.isNaN(value))
    {
        return null;
    }
    const sign = Object.is(value, -0) || value < 0 ? 0x8000 : 0, size = Math.abs(value);
    let low = 0;
    while (low < 0x7c00 && halfOf(low + 1) <= size)
    {
        low++;
    }
    return [low, Math.min(low + 1, 0x7c00)].map(half=>half | sign);
};
const big = (/** @type {number} */ value)=>BigInt(value >>> 0);
const signed = (/** @type {number} */ value)=>BigInt(value | 0);
const low32 = (/** @type {bigint} */ value)=>Number(BigInt.asUintN(32, value));
/** The place of the highest bit set, from the top; all ones of none. @param {number} value */
const firstHigh = value=>(value >>> 0 === 0 ? TRUE : Math.clz32(value));

/**
 * @typedef {Object} Command
 * @property {'f' | 'i' | 'd'} takes  what its sources are: floats, words, doubles
 * @property {(...sources: any[]) => any} of  what it gives, or a list for two destinations
 * @property {'f' | 'u' | 'd' | 'h'} gives
 * @property {number} [sources] @property {number} [results]
 * @property {number} [within]  units in the last place it may be off; exact without
 * @property {number} [near]  or so far off at most
 * @property {boolean} [saturates]  it may be held to nought and one
 * @property {boolean} [across]  its sources are whole vectors
 * @property {boolean} [halves]  its source is halves, whose own sign a modifier changes
 * @property {boolean} [negates]  its sources are integers that may be negated
 * @property {boolean} [chooses]  its first source is a test, the others floats with modifiers
 */
const f = (/** @type {Command['of']} */ of, sources = 2, more = {})=>
    ({ takes: 'f', gives: 'f', of, sources, saturates: true, ...more });
const i = (/** @type {Command['of']} */ of, sources = 2, more = {})=>
    ({ takes: 'i', gives: 'u', of, sources, ...more });
const test = (/** @type {(a: number, b: number) => boolean} */ of, takes = 'f')=>
    ({ takes, gives: 'u', sources: 2, of: (/** @type {number} */ a, /** @type {number} */ b)=>
        (of(a, b) ? TRUE : 0) });
const d = (/** @type {Command['of']} */ of, sources = 2, more = {})=>
    ({ takes: 'd', gives: 'd', of, sources, saturates: true, ...more });
const dot = (/** @type {number} */ lanes)=>f((a, b)=>a.slice(0, lanes).reduce(
    (/** @type {number} */ sum, /** @type {number} */ one, /** @type {number} */ at)=>
        sum + one * b[at], 0), 2, { across: true, within: 64 });

/** @type {Record<string, any>} */
const COMMANDS = {
    MOV: { takes: 'f', gives: 'f', of: (/** @type {number} */ a)=>a, sources: 1, saturates: true },
    ADD: f((a, b)=>a + b), MUL: f((a, b)=>a * b), DIV: f((a, b)=>a / b, 2, { within: 3 }),
    MAD: f((a, b, c)=>a * b + c, 3, { within: 2, mixed: true }),
    MIN: f(numbered(Math.min)), MAX: f(numbered(Math.max)),
    DP2: dot(2), DP3: dot(3), DP4: dot(4),
    EXP: f(a=>2 ** a, 1, { within: 40 }), LOG: f(a=>Math.log2(a), 1, { within: 8, near: 4e-7 }),
    FRC: f(a=>a - Math.floor(a), 1, { within: 1 }),
    RSQ: f(a=>1 / Math.sqrt(a), 1, { within: 3 }), SQRT: f(Math.sqrt, 1, { within: 3 }),
    RCP: f(a=>1 / a, 1, { within: 3 }),
    SINCOS: { takes: 'f', gives: 'f', sources: 1, results: 2, near: 8e-4, saturates: true,
        of: (/** @type {number} */ a)=>(Math.abs(a) > 100 * Math.PI ? null
            : [Math.sin(a), Math.cos(a)]) },
    ROUND_NE: f(roundEven, 1), ROUND_NI: f(Math.floor, 1), ROUND_PI: f(Math.ceil, 1),
    ROUND_Z: f(Math.trunc, 1),
    LT: test((a, b)=>a < b), GE: test((a, b)=>a >= b), EQ: test((a, b)=>a === b),
    NE: test((a, b)=>a !== b),
    FTOI: { takes: 'f', gives: 'u', sources: 1, of: (/** @type {number} */ a)=>whole(a, ...INT) },
    FTOU: { takes: 'f', gives: 'u', sources: 1, of: (/** @type {number} */ a)=>whole(a, ...UINT) },
    ITOF: { takes: 'i', gives: 'f', sources: 1, negates: true,
        of: (/** @type {number} */ a)=>a | 0 },
    UTOF: { takes: 'i', gives: 'f', sources: 1, of: (/** @type {number} */ a)=>a >>> 0, within: 1 },
    F32TOF16: { takes: 'f', gives: 'h', sources: 1, of: toHalves },
    F16TOF32: { takes: 'i', gives: 'f', sources: 1, denormal: true, halves: true,
        of: (/** @type {number} */ a)=>halfOf(a & 0xffff) },
    IADD: i((a, b)=>a + b, 2, { negates: true }), INEG: i(a=>-a, 1),
    IMAD: i((a, b, c)=>Math.imul(a, b) + c, 3, { negates: true }),
    UMAD: i((a, b, c)=>Math.imul(a, b) + c, 3),
    IMAX: i((a, b)=>Math.max(a | 0, b | 0), 2, { negates: true }),
    IMIN: i((a, b)=>Math.min(a | 0, b | 0), 2, { negates: true }),
    UMAX: i((a, b)=>Math.max(a >>> 0, b >>> 0)), UMIN: i((a, b)=>Math.min(a >>> 0, b >>> 0)),
    ISHL: i((a, b)=>a << b), ISHR: i((a, b)=>a >> b), USHR: i((a, b)=>a >>> b),
    AND: i((a, b)=>a & b), OR: i((a, b)=>a | b), XOR: i((a, b)=>a ^ b), NOT: i(a=>~a, 1),
    IEQ: test((a, b)=>a === b, 'i'), INE: test((a, b)=>a !== b, 'i'),
    IGE: test((a, b)=>(a | 0) >= (b | 0), 'i'), ILT: test((a, b)=>(a | 0) < (b | 0), 'i'),
    UGE: test((a, b)=>a >>> 0 >= b >>> 0, 'i'), ULT: test((a, b)=>a >>> 0 < b >>> 0, 'i'),
    IMUL: i((a, b)=>[low32(signed(a) * signed(b) >> 32n), Math.imul(a, b)], 2,
        { results: 2, negates: true }),
    UMUL: i((a, b)=>[low32(big(a) * big(b) >> 32n), Math.imul(a, b)], 2, { results: 2 }),
    UDIV: i((a, b)=>(b >>> 0 === 0 ? [TRUE, TRUE] : [Math.floor((a >>> 0) / (b >>> 0)),
        (a >>> 0) % (b >>> 0)]), 2, { results: 2 }),
    UADDC: i((a, b)=>[a + b, Number((a >>> 0) + (b >>> 0) > TRUE)], 2, { results: 2 }),
    USUBB: i((a, b)=>[a - b, Number(b >>> 0 > a >>> 0)], 2, { results: 2 }),
    MOVC: { takes: 'f', gives: 'f', sources: 3, saturates: true, chooses: true,
        of: (/** @type {number} */ a, /** @type {number} */ b, /** @type {number} */ c)=>
            (a !== 0 ? b : c) },
    SWAPC: i((a, b, c)=>(a >>> 0 !== 0 ? [c, b] : [b, c]), 3, { results: 2 }),
    COUNTBITS: i(a=>(a >>> 0).toString(2).replaceAll('0', '').length, 1),
    FIRSTBIT_HI: i(firstHigh, 1),
    FIRSTBIT_SHI: i(a=>firstHigh(a < 0 || a >>> 31 ? ~a : a), 1),
    FIRSTBIT_LO: i(a=>(a >>> 0 === 0 ? TRUE : 31 - Math.clz32(a & -a)), 1),
    BFREV: i(a=>parseInt([...(a >>> 0).toString(2).padStart(32, '0')].reverse().join(''), 2), 1),
    UBFE: i((width, offset, a)=>{
        const [w, o] = [width & 31, offset & 31];
        return w === 0 ? 0 : w + o < 32 ? a << 32 - (w + o) >>> 32 - w : a >>> o;
    }, 3),
    IBFE: i((width, offset, a)=>{
        const [w, o] = [width & 31, offset & 31];
        return w === 0 ? 0 : w + o < 32 ? a << 32 - (w + o) >> 32 - w : a >> o;
    }, 3),
    BFI: i((width, offset, a, b)=>{
        const mask = (1 << (width & 31)) - 1 << (offset & 31);
        return a << (offset & 31) & mask | b & ~mask;
    }, 4),
    // The reference, the source and the accumulator: a byte of the reference that is nought counts
    // for nothing, and the sum stays at the most there is.
    MSAD: i((reference, source, sum)=>{
        let all = sum >>> 0;
        for (const at of [0, 8, 16, 24])
        {
            const [own, other] = [reference >>> at & 255, source >>> at & 255];
            all += own === 0 ? 0 : Math.abs(own - other);
        }
        return Math.min(all, TRUE);
    }, 3),
    DMOV: d(a=>a, 1), DADD: d((a, b)=>a + b), DMUL: d((a, b)=>a * b), DDIV: d((a, b)=>a / b),
    DRCP: d(a=>1 / a, 1), DMIN: d(numbered(Math.min)), DMAX: d(numbered(Math.max)),
    DLT: test((a, b)=>a < b, 'd'), DGE: test((a, b)=>a >= b, 'd'), DEQ: test((a, b)=>a === b, 'd'),
    DNE: test((a, b)=>a !== b, 'd'),
    DTOF: { takes: 'd', gives: 'f', sources: 1, of: (/** @type {number} */ a)=>a, within: 1 },
    DTOI: { takes: 'd', gives: 'u', sources: 1, of: (/** @type {number} */ a)=>whole(a, ...INT) },
    DTOU: { takes: 'd', gives: 'u', sources: 1, of: (/** @type {number} */ a)=>whole(a, ...UINT) },
    FTOD: { takes: 'f', gives: 'd', sources: 1, of: (/** @type {number} */ a)=>a },
    ITOD: { takes: 'i', gives: 'd', sources: 1, negates: true,
        of: (/** @type {number} */ a)=>a | 0 },
    UTOD: { takes: 'i', gives: 'd', sources: 1, of: (/** @type {number} */ a)=>a >>> 0 },
};

/** The values commands are tried over: their edges, then a spread. */
const FLOATS = [0, -0, 1, -1, 0.5, -0.5, 1.5, 2.5, -2.5, 3, 0.1, 1e-3, 255.5, 65504, 65520, 1e10,
    -1e10, 2147483648, 4294967296, 16777217, 3.4e38, 1.2e-38, 1e-40, -1e-42, Infinity, -Infinity,
    NaN, 6.1e-5, 5.9e-8, Math.PI, 100.25, -7.75].map(bitsOf);
const WORDS = [0, 1, 2, 3, 5, 7, 8, 15, 16, 31, 32, 33, 63, 255, 256, 32767, 32768, 65535, 65536,
    0x7fffffff, 0x80000000, 0x80000001, TRUE, 0xfffffffe, 0x12345678, 0xdeadbeef, 0x00ff00ff,
    0x01020304, 0xf0f0f0f0, 0x3c00, 0x7c00, 0xfc01];
const DOUBLES = [0, -0, 1, -1, 0.5, 1.5, -2.5, 0.1, 3, 1e10, -1e10, 2147483648.5, 4294967295.9,
    1e300, 1e-300, 1e-38, Infinity, -Infinity, NaN, Math.PI, 1 / 3, 16777217, 123456789.123,
    2 ** 53 + 2];
const CASES = 96;

/** What a source's modifier makes of it. @type {[string, number, (value: number) => number][]} */
const MODIFIERS = [['', MODIFIER.NONE ?? 0, value=>value], ['-', MODIFIER.NEG, value=>-value],
    ['abs ', MODIFIER.ABS, Math.abs], ['-abs ', MODIFIER.ABSNEG, value=>-Math.abs(value)]];

/** @param {number} seed */
const rolled = seed=>()=>{
    seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
    return seed / 2 ** 32;
};

/**
 * The sources of each case, in words: four registers of four.
 *
 * @param {Command} command
 */
function inputs(command){
    const next = rolled(7), all = new Uint32Array(CASES * 16);
    const values = command.takes === 'f' ? FLOATS : command.takes === 'i' ? WORDS : null;
    for (let at = 0; at < CASES; at++)
    {
        for (let source = 0; source < 4; source++)
        {
            for (let lane = 0; lane < 4; lane++)
            {
                const place = at * 16 + source * 4 + lane;
                const turn = at * 4 + lane, pick = source === 0 ? turn : Math.floor(next() * 1e6);
                if (values)
                {
                    all[place] = at < 64 ? values[pick % values.length] : command.takes === 'f'
                        ? bitsOf((next() - 0.5) * 2 ** Math.floor(next() * 24 - 8))
                        : next() * 2 ** 32;
                }
                else if (lane % 2 === 0)
                {
                    const value = at < 64 ? DOUBLES[pick % DOUBLES.length]
                        : (next() - 0.5) * 2 ** Math.floor(next() * 60 - 20);
                    all.set(wordsOf(value), place);
                }
            }
        }
    }
    return all;
}

/** Every shader there is to run. */
function programs(){
    /** @type {{ name: string, command: any, code: string, entries: any[], refused: string[],
     *     input: Uint32Array, modifier: number, saturate: boolean }[]} */
    const all = [];
    for (const [name, command] of Object.entries(COMMANDS))
    {
        const modifiers = command.takes === 'i' ? MODIFIERS.slice(0, command.negates ? 2
            : command.halves ? 4 : 1)
            : MODIFIERS;
        for (const [modifier, [said, token]] of modifiers.entries())
        {
            for (const saturate of command.saturates ? [false, true] : [false])
            {
                const from = Array.from({ length: command.sources }, (_, at)=>(token
                    && !(command.chooses && at === 0) ? modified(r(1 + at), token) : r(1 + at)));
                const into = Array.from({ length: command.results ?? 1 }, (_, at)=>r(5 + at));
                const narrow = command.takes === 'd' && command.gives !== 'd';
                const bytes = assemble(/** @type {any} */ ({ kind: SHADER_KIND.COMPUTE, major: 5,
                    instructions: [dclUavRaw(0), dclUavRaw(1), dclTemps(8), dclThreadGroup(1, 1, 1),
                        ishl(r(0), vThreadID('xxxx'), lu(6)), ...[1, 2, 3, 4].flatMap(at=>[
                            { opcode: OPCODE.IADD, operands: [r(0, 'y'), r(0, 'xxxx'),
                                lu(at * 16 - 16)] }, ldRaw(r(at), r(0, 'yyyy'), u(0))]),
                        { opcode: OPCODE[/** @type {keyof typeof OPCODE} */ (name)],
                            operands: [...into.map(one=>(narrow ? { ...one, mask: 3,
                                swizzle: undefined, ...r(5, 'xy') } : command.takes !== 'd'
                                && command.gives === 'd' ? r(5) : one)), ...from],
                            destinations: into.length, ...saturate ? { saturate } : {} },
                        ...into.flatMap((_, at)=>[{ opcode: OPCODE.IADD, operands: [r(0, 'y'),
                            r(0, 'xxxx'), lu(at * 16)] }, storeRaw(u(1), r(0, 'yyyy'), r(5 + at))]),
                        ret()] }));
                const shader = rustShaders.translateShader(
                    /** @type {any} */ (parseDxbc(bytes)), {});
                const { code, entries } = rustShaders.linkCompute(shader);
                all.push({ name: `${saturate ? `${name}_SAT` : name} ${said}`.trim(), command, code,
                    entries, refused: shader.unsupported, input: inputs(command), modifier,
                    saturate });
            }
        }
    }
    return all;
}

/** How many elements a shader of written numbers works out, one after another. */
const WRITTEN = 8;
/**
 * The same commands over numbers written in the shader itself, one source at a time and all of
 * them: WGSL works out what it can of those as it reads the module, and refuses the whole of it for
 * an infinity, an overflow or a division by nought.
 */
function writtenPrograms(){
    /** @type {ReturnType<typeof programs>} */
    const all = [];
    for (const [name, command] of Object.entries(COMMANDS))
    {
        // A denormal is flushed or not as the compiler has it, which no program can count on.
        const input = inputs(command).slice(0, WRITTEN * 16).map(word=>(command.takes === 'f'
            && (word & 0x7f800000) === 0 ? word & 0x80000000 : word));
        const sources = Array.from({ length: command.sources }, (_, at)=>at);
        const wide = command.takes === 'd';
        for (const written of new Set([...sources.map(at=>[at]), sources,
            sources.slice(0, -1)].filter(one=>one.length).map(String)))
        {
            const of = written.split(',').map(Number);
            const instructions = Array.from({ length: WRITTEN }, (_, row)=>{
                const from = sources.map(at=>{
                    const place = row * 16 + at * 4;
                    const words = [...input.slice(place, place + 4)];
                    return !of.includes(at) ? r(1 + at) : wide
                        ? { type: OPERAND.IMMEDIATE64, indices: [], immediate: words }
                        : lu(...words);
                });
                const into = Array.from({ length: command.results ?? 1 }, (_one, at)=>(
                    wide && command.gives !== 'd' ? r(5, 'xy') : r(5 + at)));
                return [...sources.filter(at=>!of.includes(at)).map(at=>ldRaw(r(1 + at),
                    lu(row * 64 + at * 16), u(0))),
                { opcode: OPCODE[/** @type {keyof typeof OPCODE} */ (name)],
                    operands: [...into, ...from], destinations: into.length },
                ...into.map((_one, at)=>storeRaw(u(1), lu(row * 64 + at * 16), r(5 + at)))];
            }).flat();
            const shader = rustShaders.translateShader(/** @type {any} */ (parseDxbc(assemble(
                /** @type {any} */ ({ kind: SHADER_KIND.COMPUTE, major: 5, instructions: [
                    dclUavRaw(0), dclUavRaw(1), dclTemps(8), dclThreadGroup(1, 1, 1),
                    ...instructions, ret()] })))), {});
            const { code, entries } = rustShaders.linkCompute(shader);
            all.push({ name: `${name} with source ${written} written in it`, command, code, entries,
                refused: shader.unsupported, input, modifier: 0, saturate: false });
        }
    }
    return all;
}

/** What WGSL leaves to the card where a source or the answer is no finite number: a software one
 * answers otherwise than any card of Direct3D does, and nothing of ours is in it. */
const CARDS = new Set(['EXP', 'LOG', 'FRC'].map(name=>COMMANDS[name]));

/** How many floats apart. @param {number} a @param {number} b */
const apart = (a, b)=>{
    const place = (/** @type {number} */ value)=>{
        const bits = bitsOf(value) | 0;
        return bits < 0 ? -(bits & 0x7fffffff) : bits;
    };
    return Math.abs(place(a) - place(b));
};

/**
 * The first lane a command answered otherwise than the specification, in words; null for none.
 *
 * @param {ReturnType<typeof programs>[number]} program @param {number[]} output
 */
function wrong({ command, input, modifier, saturate }, output){
    const change = MODIFIERS[modifier][2];
    const { takes, gives, sources, results = 1, across, within = 0, near = 0, chooses } = command;
    /** @param {number} at @param {number} source @param {number} lane */
    const sourceOf = (at, source, lane)=>{
        const place = at * 16 + source * 4;
        if (command.halves)
        {
            return input[place + lane] & (modifier & 2 ? 0x7fff : 0xffff)
                ^ (modifier & 1 ? 0x8000 : 0);
        }
        if (takes === 'i')
        {
            return change(input[place + lane] | 0) | 0;
        }
        if (chooses && source === 0)
        {
            return input[place + lane];
        }
        return change(takes === 'f' ? floatOf(input[place + lane])
            : doubleOf(input[place + lane * 2], input[place + lane * 2 + 1]));
    };
    const moves = (command === COMMANDS.MOV || chooses) && modifier === 0 && !saturate;
    const flush = (/** @type {number} */ value)=>(takes === 'f' && !moves ? flushed(value) : value);
    for (let at = 0; at < input.length / 16; at++)
    {
        const lanes = across ? 1 : takes === 'd' || gives === 'd' ? 2 : 4;
        for (let lane = 0; lane < lanes; lane++)
        {
            const given = Array.from({ length: sources }, (_, source)=>(across
                ? [0, 1, 2, 3].map(one=>flush(sourceOf(at, source, one)))
                : flush(sourceOf(at, source, lane))));
            const answer = command.of(...given);
            if (answer === null)
            {
                continue;
            }
            if (CARDS.has(command) && !(Number.isFinite(given[0]) && Number.isFinite(answer)))
            {
                continue;
            }
            // What a compiler makes of a written NaN is its own; that it takes one is asked here.
            if (input.length < CASES * 16 && given.flat().some(Number.isNaN))
            {
                continue;
            }
            // WGSL leaves to the card the half of what is past the largest.
            if (gives === 'h' && Math.abs(Number(given[0])) >= 65520)
            {
                continue;
            }
            const all = results > 1 ? answer : [answer];
            for (let result = 0; result < results; result++)
            {
                let want = all[result];
                const place = at * 16 + result * 4;
                const said = (/** @type {any} */ got)=>`${given.map(one=>JSON.stringify(
                    typeof one === 'number' ? String(one) : one.map(String))).join(', ')}: ${
                    got} and not ${want}${results > 1 ? ` in result ${result}` : ''}`;
                if (gives === 'u' || gives === 'h')
                {
                    const got = output[place + lane] >>> 0;
                    if (gives === 'h' ? !answer.includes(got) : got !== Number(want) >>> 0)
                    {
                        return said(got);
                    }
                    continue;
                }
                if (gives === 'd')
                {
                    const got = doubleOf(output[place + lane * 2], output[place + lane * 2 + 1]);
                    if (saturate)
                    {
                        want = Number.isNaN(want) ? 0 : Math.min(Math.max(want, 0), 1);
                    }
                    if (got !== want && !(Number.isNaN(got) && Number.isNaN(want)))
                    {
                        return said(got);
                    }
                    continue;
                }
                if (saturate)
                {
                    want = Number.isNaN(want) ? 0 : Math.min(Math.max(want, 0), 1);
                }
                const exact = Math.fround(want);
                want = moves || command.denormal ? exact : flushed(exact);
                const got = output[place + lane], value = moves || command.denormal ? floatOf(got)
                    : flushed(floatOf(got));
                // What is summed of parts as large as each other is off by theirs.
                const scale = command.across || command.mixed
                    ? Math.max(...given.flat().map(Math.abs)) ** 2 * 2e-7 : 0;
                // A conversion to the larger of two as near is no error of the multiply's.
                if (!(value === want || Number.isNaN(value) && Number.isNaN(want)
                    || apart(value, want) <= within || Math.abs(value - want) <= near + scale
                    || command.mixed && !Number.isFinite(want) && !Number.isFinite(value)
                    || command.across && !Number.isFinite(want)))
                {
                    return said(value);
                }
            }
        }
    }
    return null;
}

/** In the page: a shader of commands over the words given, and the words it leaves. */
function runner(){
    /** @type {any} */
    let device = null;
    /** A device of all the adapter has. */
    const opened = async()=>{
        const adapter = /** @type {any} */ (await navigator.gpu.requestAdapter());
        device ??= await adapter.requestDevice({
            requiredFeatures: [...adapter.features].filter(name=>!/experimental/.test(name)) });
        return device;
    };
    /** Whether the browser takes a form: what it says against it. @param {any} form */
    const take = async form=>{
        const gpu = await opened();
        const module = (/** @type {string} */ code)=>gpu.createShaderModule({ code });
        const layout = (/** @type {any[][]} */ groups)=>gpu.createPipelineLayout({
            bindGroupLayouts: groups.map(entries=>gpu.createBindGroupLayout({ entries })) });
        gpu.pushErrorScope('validation');
        if (form.entries)
        {
            gpu.createComputePipeline({ layout: layout([form.entries]),
                compute: { module: module(form.code) } });
        }
        else
        {
            gpu.createRenderPipeline({ layout: layout(form.groups),
                vertex: { module: module(form.vertex), buffers: [{ arrayStride: 16,
                    attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }] }] },
                depthStencil: { format: 'depth32float', depthWriteEnabled: true,
                    depthCompare: 'always' },
                fragment: { module: module(form.code), targets: [{ format: 'rgba32float' }] } });
        }
        return (await gpu.popErrorScope())?.message ?? null;
    };
    /** @param {string} code @param {any[]} entries @param {number[]} input  the first view's
     * @param {number} groups @param {number[]} [before]  what the second holds: nought without
     * @param {number[]} [seen]  what the second is of: its format, first, count and stride
     * @param {any} [texture] @param {boolean} [compares]  what its sampler does */
    const run = async(code, entries, input, groups, before, seen, texture, compares)=>{
        before ??= Array(texture ? groups * 4 : input.length).fill(0);
        const [gpu, size] = [await opened(), before.length * 4];
        gpu.pushErrorScope('validation');
        const made = (/** @type {number} */ usage, /** @type {number[]} */ words)=>{
            const buffer = gpu.createBuffer({ size: words.length * 4, usage });
            gpu.queue.writeBuffer(buffer, 0, Uint32Array.from(words));
            return buffer;
        };
        const { STORAGE, UNIFORM, COPY_DST, COPY_SRC, MAP_READ } = GPUBufferUsage;
        const from = made(STORAGE | COPY_DST, input);
        const into = made(STORAGE | COPY_SRC | COPY_DST, before);
        // What the shader is told of each: where it begins and ends.
        const views = [[0, 0, input.length, 4], seen ?? [0, 0, before.length, 4]]
            .map(view=>made(UNIFORM | COPY_DST, view));
        const back = gpu.createBuffer({ size, usage: COPY_DST | MAP_READ });
        const layout = gpu.createBindGroupLayout({ entries });
        const pipeline = gpu.createComputePipeline({
            layout: gpu.createPipelineLayout({ bindGroupLayouts: [layout] }),
            compute: { module: gpu.createShaderModule({ code }) } });
        const [read, written] = entries.filter(entry=>entry.buffer?.type === 'storage')
            .map(entry=>entry.binding);
        const image = texture && filled(gpu, texture);
        const sampler = texture && gpu.createSampler(compares ? { compare: 'less' } : {});
        const told = entries.find(entry=>entry.buffer?.type === 'uniform')?.binding;
        const group = gpu.createBindGroup({ layout, entries: entries.map(entry=>{
            const { binding } = entry;
            return { binding, resource: entry.texture
                ? image.createView({ dimension: entry.texture.viewDimension })
                : entry.sampler ? sampler : { buffer: binding === read ? from
                    : binding === written ? into : views[binding === told ? 0 : 1] } };
        }) });
        const commands = gpu.createCommandEncoder();
        const pass = commands.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(groups);
        pass.end();
        commands.copyBufferToBuffer(into, 0, back, 0, size);
        gpu.queue.submit([commands.finish()]);
        const error = await gpu.popErrorScope();
        if (error)
        {
            return { error: error.message };
        }
        await back.mapAsync(GPUMapMode.READ);
        const words = [...new Uint32Array(back.getMappedRange())];
        [from, into, ...views, back, ...image ? [image] : []].forEach(one=>one.destroy());
        return { words };
    };
    /** A texture whose texels say where they are, as `sm5-texels.mjs` reckons them.
     * @param {any} gpu @param {any} of */
    const filled = (gpu, { format, width, height, deep, levels, volume })=>{
        const texture = gpu.createTexture({ size: [width, height, deep], mipLevelCount: levels,
            format, dimension: volume ? '3d' : '2d',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
        const depth = format === 'depth16unorm';
        const Texels = depth ? Uint16Array : format === 'rgba32uint' ? Uint32Array : Float32Array;
        for (let level = 0; level < levels; level++)
        {
            const [across, down] = [width >> level, Math.max(height >> level, 1)];
            const layers = volume ? deep >> level : deep;
            const channels = depth ? 1 : 4;
            const data = new Texels(across * down * layers * channels);
            data.forEach((_, at)=>{
                const [place, channel] = [Math.floor(at / channels), at % channels];
                const x = place % across, y = Math.floor(place / across) % down;
                const z = Math.floor(place / across / down);
                data[at] = depth ? (x * 7 + y * 13 + z * 5) % 16 * 4096
                    : x + y * 8 + z * 64 + level * 2048 + channel * 16384;
            });
            gpu.queue.writeTexture({ texture, mipLevel: level }, data,
                { bytesPerRow: across * channels * data.BYTES_PER_ELEMENT, rowsPerImage: down },
                [across, down, layers]);
        }
        return texture;
    };
    Object.assign(globalThis, { commandRun: run, formTake: take });
}

async function main(){
    const all = [...programs(), ...writtenPrograms()];
    const shapes = forms();
    const runs = memoryRuns(), reads = textureReads();
    let fine = 0, taken = 0, left = 0, seen = 0;
    await onGatePage([runner], async call=>{
        for (const program of all)
        {
            const { name, refused, code, entries, input } = program;
            const got = refused.length ? { error: `refused: ${refused.join()}` }
                : await call('commandRun', code, entries, [...input],
                    input.length === CASES * 16 ? CASES : 1);
            const said = got.error ?? wrong(program, got.words);
            fine += said ? 0 : 1;
            said && console.log(`${name}: ${said}`);
        }
        for (const one of runs)
        {
            const got = one.refused.length ? { error: `refused: ${one.refused.join()}` }
                : await call('commandRun', one.code, one.entries, one.input, ELEMENTS, one.before,
                    one.view);
            const said = got.error ?? differs(one, got.words);
            left += said ? 0 : 1;
            said && console.log(`${one.name}: ${said}`);
        }
        for (const one of reads)
        {
            const got = one.refused.length ? { error: `refused: ${one.refused.join()}` }
                : await call('commandRun', one.code, one.entries, one.input, READS, null, null,
                    one.texture, one.compares);
            const said = got.error ?? misread(one, got.words);
            seen += said ? 0 : 1;
            said && console.log(`${one.name}: ${said}`);
        }
        for (const form of shapes)
        {
            const said = form.refused.length ? `refused: ${form.refused.join()}`
                : await call('formTake', form);
            taken += said ? 0 : 1;
            said && console.log(`${form.name}: ${said}`);
        }
    });
    console.log(`${fine} of ${all.length} shaders of one command answer as the specification has`
        + ` them, over ${CASES * 4} values of each source, or ${WRITTEN * 4} written in it`);
    console.log(`${left} of ${runs.length} stores and atomic operations leave what the`
        + ' specification has');
    console.log(`${seen} of ${reads.length} reads of textures, over ${READS} places each, answer`
        + ' the texels the specification has');
    console.log(`${taken} of ${shapes.length} forms of textures, memory and system values are`
        + ' translated, and taken by the browser');
    process.exit(fine === all.length && left === runs.length
        && seen === reads.length && taken === shapes.length ? 0 : 1);
}

if (isMain(import.meta.url))
{
    await main();
}

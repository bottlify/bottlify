/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the commands of memory leave in it and answer, by the specification of Direct3D 11.3: an
 * element stored through a typed view of a buffer in each format a card stores, and each atomic
 * operation on a view. Each is run for many elements at once, neighbours of one word among them,
 * and every word of the buffer is held to what is worked out here (`sm5-gate.mjs`).
 */

import * as asm from '../../modules/core/src/layers/graphics/d3d10/shader-fixtures.js';
// reference: the values the gate compares are worked out here, and no renderer is run
import { parseDxbc, SHADER_KIND } from '../../modules/core/src/layers/graphics/d3d10/dxbc.js';
import { OPCODE, RESOURCE_DIMENSION, RETURN_TYPE } from
    '../../modules/core/src/layers/graphics/d3d10/sm4.js';
import { rustShaders } from
    '../../modules/core/src/layers/graphics/d3d10-core/rust-shaders.fixture.js';

const { lu, r, u } = asm;
/** @typedef {{ name: string, refused: string[], code: string, entries: any[], input: number[],
 *     before: number[], view: number[], wanted: number[], near?: number }} Run */

const held = new DataView(new ArrayBuffer(4));
/** @param {number} value */
const bitsOf = value=>(held.setFloat32(0, value), held.getUint32(0));
/** @param {number} bits */
const floatOf = bits=>(held.setUint32(0, bits), held.getFloat32(0));

const COUNT = 64;
/** The values stored: of floats, in and out of a format's range, and of integers. */
const FLOATS = [0, 1, -1, 0.5, 0.25, -0.25, 2, -3, 0.1, 0.999, 1e-3, 100, NaN, 0.75, -0.6, 7.5];
const WORDS = [0, 1, 2, 127, 128, 255, 256, 1023, 1024, 32767, 32768, 65535, 65536, 0x7fffffff,
    0x80000000, 0xffffffff, 0xffffff80, 0xffff8000];

/** @param {number} bits  a channel's @param {number} value */
const unorm = (bits, value)=>Math.round(Math.min(Math.max(Number.isNaN(value) ? 0 : value, 0), 1)
    * (2 ** bits - 1));
/** @param {number} bits @param {number} value */
const snorm = (bits, value)=>{
    const scaled = Math.min(Math.max(Number.isNaN(value) ? 0 : value, -1), 1)
        * (2 ** (bits - 1) - 1);
    return Math.sign(scaled) * Math.round(Math.abs(scaled)) & 2 ** bits - 1;
};
/** @param {number} bits @param {number} word */
const uint = (bits, word)=>Math.min(word, 2 ** bits - 1);
/** @param {number} bits @param {number} word */
const sint = (bits, word)=>(Math.min(Math.max(word | 0, -(2 ** (bits - 1))), 2 ** (bits - 1) - 1)
    & 2 ** bits - 1) >>> 0;
/** A float of five bits of exponent: its bits, by the nearest. @param {number} mantissa
 * @param {number} value */
const small = (mantissa, value)=>{
    const size = Math.abs(value);
    const least = 2 ** (-14 - mantissa);
    if (size < 2 ** -14)
    {
        return Math.round(size / least);
    }
    const power = Math.floor(Math.log2(size));
    return (power + 15) * 2 ** mantissa + Math.round((size / 2 ** power - 1) * 2 ** mantissa);
};
/** @param {number} value */
const half = value=>small(10, value) | (value < 0 || Object.is(value, -0) ? 0x8000 : 0);
/** An unsigned one has no sign: what is below nought is nought. @param {number} mantissa
 * @param {number} value */
const unsigned = (mantissa, value)=>(value > 0 ? small(mantissa, value) : 0);

/** Each format a typed view of a buffer stores: its number, what its shader declares, and its
 * channels from the lowest bit, each of so many bits by a rule.
 * @type {[string, number, number, [number, (bits: number, value: number) => number][]][]} */
const FORMATS = (()=>{
    const { FLOAT, UNORM, SNORM, UINT, SINT } = RETURN_TYPE;
    const whole = (/** @type {number} */ _, /** @type {number} */ word)=>word >>> 0;
    /** @param {number} count @param {number} bits @param {any} rule */
    const of = (count, bits, rule)=>Array.from({ length: count }, ()=>/** @type {any} */ (
        [bits, rule]));
    const halves = (/** @type {number} */ _, /** @type {number} */ value)=>half(value);
    /** @type {any[]} */
    const all = [['R11G11B10_FLOAT', 26, FLOAT, [
        [11, (/** @type {number} */ _, /** @type {number} */ value)=>unsigned(6, value)],
        [11, (/** @type {number} */ _, /** @type {number} */ value)=>unsigned(6, value)],
        [10, (/** @type {number} */ _, /** @type {number} */ value)=>unsigned(5, value)]]],
    ['R10G10B10A2_UNORM', 24, UNORM, [...of(3, 10, unorm), [2, unorm]]],
    ['R10G10B10A2_UINT', 25, UINT, [...of(3, 10, uint), [2, uint]]]];
    for (const [count, name, float, unormal, unsignedOne, snormal, signedOne] of
        /** @type {[number, string, number, number, number, number, number][]} */ ([
            [4, 'R16G16B16A16', 10, 11, 12, 13, 14], [2, 'R16G16', 34, 35, 36, 37, 38],
            [1, 'R16', 54, 56, 57, 58, 59]]))
    {
        all.push([`${name}_FLOAT`, float, FLOAT, of(count, 16, halves)],
            [`${name}_UNORM`, unormal, UNORM, of(count, 16, unorm)],
            [`${name}_UINT`, unsignedOne, UINT, of(count, 16, uint)],
            [`${name}_SNORM`, snormal, SNORM, of(count, 16, snorm)],
            [`${name}_SINT`, signedOne, SINT, of(count, 16, sint)]);
    }
    for (const [count, name, unormal, unsignedOne, snormal, signedOne] of
        /** @type {[number, string, number, number, number, number][]} */ ([
            [4, 'R8G8B8A8', 28, 30, 31, 32], [2, 'R8G8', 49, 50, 51, 52],
            [1, 'R8', 61, 62, 63, 64]]))
    {
        all.push([`${name}_UNORM`, unormal, UNORM, of(count, 8, unorm)],
            [`${name}_UINT`, unsignedOne, UINT, of(count, 8, uint)],
            [`${name}_SNORM`, snormal, SNORM, of(count, 8, snorm)],
            [`${name}_SINT`, signedOne, SINT, of(count, 8, sint)]);
    }
    for (const [count, name, first] of /** @type {[number, string, number][]} */ ([
        [4, 'R32G32B32A32', 2], [3, 'R32G32B32', 6], [2, 'R32G32', 16], [1, 'R32', 41]]))
    {
        all.push([`${name}_FLOAT`, first, FLOAT, of(count, 32, whole)],
            [`${name}_UINT`, first + 1, UINT, of(count, 32, whole)],
            [`${name}_SINT`, first + 2, SINT, of(count, 32, whole)]);
    }
    return all;
})();

/** The names the core knows the formats by it packs a shader's own way. */
const PACKED = /** @type {Record<number, string>} */ ({ 24: 'rgb10a2unorm', 25: 'rgb10a2uint',
    26: 'rg11b10ufloat', 35: 'rg16unorm', 37: 'rg16snorm', 49: 'rg8unorm', 50: 'rg8uint',
    51: 'rg8snorm', 52: 'rg8sint', 54: 'r16float', 56: 'r16unorm', 57: 'r16uint', 58: 'r16snorm',
    59: 'r16sint', 61: 'r8unorm', 62: 'r8uint', 63: 'r8snorm', 64: 'r8sint' });

/** A compute shader and how it is run. @param {any[]} instructions @param {any} [options] */
function shaderOf(instructions, options = {}){
    const shader = rustShaders.translateShader(/** @type {any} */ (parseDxbc(asm.assemble({
        kind: SHADER_KIND.COMPUTE, major: 5, instructions }))), options);
    const { code, entries } = rustShaders.linkCompute(shader);
    return { refused: shader.unsupported, code, entries };
}

/** Each format stored, from an element no word begins with where its words have several.
 * @returns {Run[]} */
function stores(){
    return FORMATS.map(([name, format, type, channels])=>{
        const float = type === RETURN_TYPE.FLOAT || type === RETURN_TYPE.UNORM
            || type === RETURN_TYPE.SNORM;
        const values = float ? FLOATS : WORDS;
        // A float kept whole is its bits; one made smaller is a number, and within its range.
        const wide = channels[0][0] === 32;
        const input = Array.from({ length: COUNT * 4 }, (_, at)=>{
            const value = values[(at * 7 + (at >> 4)) % values.length];
            return float ? bitsOf(/FLOAT/.test(name) && !wide && Number.isNaN(value) ? 0.3 : value)
                : value;
        });
        const bytes = channels.reduce((sum, [bits])=>sum + bits, 0) / 8;
        const first = 3;
        const before = Array.from({ length: COUNT * 4 + 16 }, (_, at)=>0x5a000000 + at);
        const wanted = Uint32Array.from(before);
        const memory = new Uint8Array(wanted.buffer);
        for (let at = 0; at < COUNT; at++)
        {
            let all = 0n, place = 0n;
            channels.forEach(([bits, rule], channel)=>{
                const word = input[at * 4 + channel];
                all |= BigInt(rule(bits, float && !wide ? floatOf(word) : word) >>> 0) << place;
                place += BigInt(bits);
            });
            for (let byte = 0; byte < bytes; byte++)
            {
                memory[(first + at) * bytes + byte] = Number(all >> BigInt(byte * 8) & 255n);
            }
        }
        const shader = shaderOf([asm.dclUavRaw(0),
            asm.dclUavTyped(1, RESOURCE_DIMENSION.BUFFER, type), asm.dclTemps(2),
            asm.dclThreadGroup(1, 1, 1), asm.ishl(r(0), asm.vThreadID('xxxx'), lu(4)),
            asm.ldRaw(r(1), r(0, 'x'), u(0)),
            asm.storeUavTyped(u(1), asm.vThreadID('xxxx'), r(1)), asm.ret()],
        { uavFormats: PACKED[format] ? { 1: PACKED[format] } : {} });
        return { name: `a store in ${name}`, ...shader, input, before,
            view: [format, first, COUNT, bytes], wanted: [...wanted] };
    });
}

const signed = (/** @type {number} */ word)=>word | 0;
/** What each operation leaves of what was there and what is given.
 * @type {Record<string, (was: number, given: number, compared: number) => number>} */
const ATOMICS = {
    AND: (was, given)=>was & given, OR: (was, given)=>was | given, XOR: (was, given)=>was ^ given,
    IADD: (was, given)=>was + given, EXCH: (_, given)=>given,
    IMAX: (was, given)=>Math.max(signed(was), signed(given)),
    IMIN: (was, given)=>Math.min(signed(was), signed(given)),
    UMAX: (was, given)=>Math.max(was, given), UMIN: (was, given)=>Math.min(was, given),
    CMP_EXCH: (was, given, compared)=>(was === compared ? given : was),
    CMP_STORE: (was, given, compared)=>(was === compared ? given : was),
};
/** Each memory an atomic operation is made on: how it is declared, and its address of an element.
 * @type {[string, any, any, number, any[]][]} */
const MEMORIES = [
    ['a raw view', asm.dclUavRaw(1), u(1), 4, [asm.ishl(r(2), asm.vThreadID('xxxx'), lu(3))]],
    ['a structured view', asm.dclUavStructured(1, 8), u(1), 8, [asm.mov(r(2), lu(0, 0, 0, 0)),
        asm.mov(r(2, 'x'), asm.vThreadID('xxxx'))]],
    ['a typed view', asm.dclUavTyped(1, RESOURCE_DIMENSION.BUFFER, RETURN_TYPE.UINT), u(1), 4,
        [asm.ishl(r(2), asm.vThreadID('xxxx'), lu(1))]],
];

/** @returns {Run[]} */
function atomics(){
    const input = Array.from({ length: COUNT * 4 }, (_, at)=>WORDS[(at * 5 + (at >> 3))
        % WORDS.length]);
    const before = Array.from({ length: COUNT * 2 }, (_, at)=>(at % 6 === 0 ? input[at * 2]
        : WORDS[at * 11 % WORDS.length]));
    return MEMORIES.flatMap(([said, declared, memory, stride, address])=>
        Object.entries(ATOMICS).flatMap(([name, of])=>['', 'IMM_'].flatMap(form=>{
            const opcode = OPCODE[/** @type {keyof typeof OPCODE} */ (`${form}ATOMIC_${name}`)];
            if (opcode === undefined)
            {
                return [];
            }
            const compares = name.startsWith('CMP');
            const wanted = [...before];
            for (let at = 0; at < COUNT; at++)
            {
                const was = before[at * 2];
                wanted[at * 2] = of(was, input[at * 4], input[at * 4 + 1]) >>> 0;
                // What was there is put beside, where the operation answers it.
                wanted[at * 2 + 1] = form ? was : before[at * 2 + 1];
            }
            const answer = form ? [asm.ishl(r(3), asm.vThreadID('xxxx'), lu(3)),
                { opcode: OPCODE.IADD, operands: [r(3), r(3), lu(4, 4, 4, 4)] }] : [];
            /** @type {any[]} */
            const put = !form ? [] : said === 'a raw view' ? [asm.storeRaw(u(1, 'x'), r(3, 'x'),
                r(4))] : said === 'a structured view' ? [asm.storeStructured(u(1, 'x'), r(2, 'x'),
                lu(4), r(4))] : [{ opcode: OPCODE.IADD, operands: [r(2), r(2), lu(1, 1, 1, 1)] },
                asm.storeUavTyped(u(1), r(2), r(4))];
            return [{ name: `${form}ATOMIC_${name} on ${said}`, ...shaderOf([asm.dclUavRaw(0),
                declared, asm.dclTemps(5), asm.dclThreadGroup(1, 1, 1),
                asm.ishl(r(0), asm.vThreadID('xxxx'), lu(4)), asm.ldRaw(r(1), r(0, 'x'), u(0)),
                ...address, ...answer,
                { opcode, operands: [...form ? [r(4)] : [], memory, r(2),
                    ...compares ? [r(1, 'y')] : [], r(1, 'x')] }, ...put, asm.ret()]),
            input, before, view: [42, 0, COUNT * 8 / stride, stride], wanted }];
        })));
}

/** @returns {Run[]} */
export const memoryRuns = ()=>[...stores(), ...atomics()];
/** How many elements each is run for. */
export const ELEMENTS = COUNT;

/** The first word otherwise than wanted, in words; null for none.
 * @param {Run} run @param {number[]} words */
export function differs(run, words){
    const at = run.wanted.findIndex((word, place)=>word !== words[place]);
    return at < 0 ? null : `word ${at}: 0x${words[at]?.toString(16)} and not 0x${
        run.wanted[at].toString(16)}`;
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * nan-cases - instructions given a NaN, and the bits a processor answers with: the NaN
 * operand's own, quieted, and of two the x87's choice. An engine may put a NaN of its own in
 * place of one that a JavaScript number carried (JavaScriptCore does until its code is hot),
 * so nothing here is made or compared as a number.
 */

import { CORPUS_LAYOUT, imageOfDouble, outcomeOf } from './x86-corpus.js';

const { CODE_AT, DATA_AT } = CORPUS_LAYOUT;
/** Quiet and signalling, of either sign, with a payload and without. */
const SINGLES = [0x7fc00000, 0xffc00000, 0xffffffff, 0x7f800001, 0xffa12345];
const DOUBLES = [0x7ff8000000000000n, 0xfff8000000000000n, 0xffffffffffffffffn,
    0x7ff0000000000001n, 0xfff4000012345678n, 0x7ffabcde12345678n];
const QUIET = 1n << 51n;
const FRACTION = QUIET * 2n - 1n;
const ONE_AND_HALF = 0x3ff8000000000000n;
const INFINITY = 0x7ff0000000000000n;
const INDEFINITE = 0xfff8000000000000n;

/** @param {number} single @returns {bigint} */
const widened = single=>BigInt(single >>> 31) << 63n | 0x7ff8000000000000n
    | BigInt(single & 0x7fffff) << 29n;
/** @param {bigint} double */
const narrowed = double=>Number(double >> 63n << 31n | 0x7fc00000n | (double & FRACTION) >> 29n);
/** Of two NaNs the x87's: a quiet one, then the larger significand, then the positive.
 * @param {bigint} a @param {bigint} c */
const chosen = (a, c)=>{
    const rank = (/** @type {bigint} */ v)=>(v & FRACTION) << 1n | (v >> 63n ^ 1n);
    return (rank(a) > rank(c) ? a : c) | QUIET;
};

/** So many bytes of the data. @typedef {{ at: number, size: 4 | 8, bits: bigint }} Held */

/**
 * `st`, `xmm1` (its low half) and `memory` before it; `left` (the x87 stack), `xmm0` and
 * `stored` after it, a double's bits each, the stacks from ST(0). `precise`: answered so by
 * such code alone - which of two NaNs goes on, a signalling one quieted as it is moved.
 * `tier: false`: an instruction the wasm tier leaves to the model.
 *
 * @typedef {{ name: string, code: number[], st: bigint[], xmm1?: bigint, memory?: Held,
 *     left?: bigint[], xmm0?: bigint, stored?: Held, precise?: boolean,
 *     tier?: boolean }} NanCase
 */

const absolute = [DATA_AT & 0xff, DATA_AT >>> 8 & 0xff, DATA_AT >>> 16 & 0xff, 0];

/** The x87's: what a function of the host's computes among them. @returns {NanCase[]} */
export function x87Cases(){
    /** @type {NanCase[]} */
    const cases = [];
    const hex = (/** @type {bigint | number} */ v)=>v.toString(16);
    for (const nan of DOUBLES)
    {
        const quiet = nan | QUIET;
        for (const [name, code] of /** @type {[string, number][]} */ ([['f2xm1', 0xf0],
            ['fsqrt', 0xfa], ['frndint', 0xfc], ['fsin', 0xfe], ['fcos', 0xff]]))
        {
            cases.push({ name: `${name} of ${hex(nan)}`, code: [0xd9, code], st: [nan],
                left: [quiet] });
        }
        for (const [name, code] of /** @type {[string, number][]} */ ([['fsincos', 0xfb],
            ['fptan', 0xf2]]))
        {
            cases.push({ name: `${name} of ${hex(nan)}`, code: [0xd9, code], st: [nan],
                left: [quiet, quiet] });
        }
        for (const [name, code] of /** @type {[string, number][]} */ ([['fpatan', 0xf3],
            ['fyl2x', 0xf1], ['fyl2xp1', 0xf9], ['fscale', 0xfd]]))
        {
            for (const st of [[nan, ONE_AND_HALF], [ONE_AND_HALF, nan]])
            {
                cases.push({ name: `${name} of ${st.map(hex)}`, code: [0xd9, code], st,
                    left: [quiet] });
            }
            for (const other of DOUBLES)
            {
                cases.push({ name: `${name} of ${hex(nan)},${hex(other)}`, code: [0xd9, code],
                    st: [nan, other], left: [chosen(nan, other)], precise: true });
            }
        }
        cases.push({ name: `fstp dword of ${hex(nan)}`, code: [0xd9, 0x1d, ...absolute],
            st: [nan], stored: { at: 0, size: 4, bits: BigInt(narrowed(nan)) } });
        cases.push({ name: `fstp qword of ${hex(nan)}`, code: [0xdd, 0x1d, ...absolute],
            st: [nan], stored: { at: 0, size: 8, bits: quiet }, precise: nan !== quiet });
        cases.push({ name: `fld qword of ${hex(nan)}`, code: [0xdd, 0x05, ...absolute], st: [],
            memory: { at: 0, size: 8, bits: nan }, left: [quiet] });
        // Quieted as it was loaded, whichever way it leaves with no arithmetic between.
        const load = [0xdd, 0x05, ...absolute], store = [0xdd, 0x1d, ...absolute];
        for (const [way, code, stored] of /** @type {[string, number[], Held][]} */ ([
            ['fstp qword', store, { at: 0, size: 8, bits: quiet }],
            ['fxch and fstp qword', [0xd9, 0xe8, 0xd9, 0xc9, ...store],
                { at: 0, size: 8, bits: quiet }],
            ['fld st(0) and fstp qword', [0xd9, 0xc0, ...store], { at: 0, size: 8, bits: quiet }],
            ['fchs and fstp qword', [0xd9, 0xe0, ...store],
                { at: 0, size: 8, bits: quiet ^ 1n << 63n }],
            // An 80-bit one's significand: the bit before the fraction, and eleven after it.
            ['fstp tbyte', [0xdb, 0x3d, ...absolute],
                { at: 0, size: 8, bits: 1n << 63n | (quiet & FRACTION) << 11n }],
            ['fnsave', [0xdd, 0x35, ...absolute],
                { at: 28, size: 8, bits: 1n << 63n | (quiet & FRACTION) << 11n }]]))
        {
            cases.push({ name: `fld qword of ${hex(nan)}, ${way}`, code: [...load, ...code],
                st: [], memory: { at: 0, size: 8, bits: nan }, stored, tier: way !== 'fnsave' });
        }
        cases.push({ name: `fadd qword of ${hex(nan)}`, code: [0xdc, 0x05, ...absolute],
            st: [ONE_AND_HALF], memory: { at: 0, size: 8, bits: nan }, left: [quiet] });
    }
    // Of an infinity they are invalid, and the indefinite.
    for (const [name, code] of /** @type {[string, number][]} */ ([['fsin', 0xfe],
        ['fcos', 0xff], ['fsincos', 0xfb], ['fptan', 0xf2]]))
    {
        cases.push({ name: `${name} of infinity`, code: [0xd9, code], st: [INFINITY],
            left: code < 0xfe ? [INDEFINITE, INDEFINITE] : [INDEFINITE] });
    }
    // An empty register is stored as the indefinite.
    cases.push({ name: 'fstp dword of nothing', code: [0xd9, 0x1d, ...absolute], st: [],
        stored: { at: 0, size: 4, bits: 0xffc00000n } });
    cases.push({ name: 'fstp qword of nothing', code: [0xdd, 0x1d, ...absolute], st: [],
        stored: { at: 0, size: 8, bits: INDEFINITE } });
    for (const nan of SINGLES)
    {
        cases.push({ name: `fadd dword of ${hex(nan)}`, code: [0xd8, 0x05, ...absolute],
            st: [ONE_AND_HALF], memory: { at: 0, size: 4, bits: BigInt(nan) },
            left: [widened(nan)] });
        cases.push({ name: `fld dword of ${hex(nan)}`, code: [0xd9, 0x05, ...absolute], st: [],
            memory: { at: 0, size: 4, bits: BigInt(nan) }, left: [widened(nan)] });
    }
    return cases;
}

/** SSE's conversions between the widths. @returns {NanCase[]} */
export function sseCases(){
    /** @type {NanCase[]} */
    const cases = [];
    SINGLES.forEach((nan, k)=>{
        const xmm1 = BigInt(SINGLES[(k + 1) % SINGLES.length]) << 32n | BigInt(nan);
        for (const [name, code] of /** @type {[string, number[]][]} */ ([
            ['cvtps2pd', [0x0f, 0x5a, 0xc1]], ['cvtss2sd', [0xf3, 0x0f, 0x5a, 0xc1]]]))
        {
            cases.push({ name: `${name} of ${nan.toString(16)}`, code, st: [], xmm1,
                xmm0: widened(nan) });
        }
    });
    for (const nan of DOUBLES)
    {
        // The other half of the packed one's result is the zero the case starts with, as the
        // scalar one leaves it.
        for (const [name, code] of /** @type {[string, number[]][]} */ ([
            ['cvtpd2ps', [0x66, 0x0f, 0x5a, 0xc1]], ['cvtsd2ss', [0xf2, 0x0f, 0x5a, 0xc1]]]))
        {
            cases.push({ name: `${name} of ${nan.toString(16)}`, code, st: [], xmm1: nan,
                xmm0: BigInt(narrowed(nan)) });
        }
    }
    return cases;
}

/** The case as the corpus has its own, for `placeCase`. @param {NanCase} one */
export function placed({ code, st, xmm1 = 0n, memory }){
    const data = new Uint8Array(CORPUS_LAYOUT.DATA_SIZE);
    const view = new DataView(data.buffer);
    if (memory)
    {
        memory.size === 8 ? view.setBigUint64(memory.at, memory.bits, true)
            : view.setUint32(memory.at, Number(memory.bits), true);
    }
    const top = (8 - st.length) & 7;
    const images = Array(8).fill(0n);
    st.forEach((bits, i)=>{
        images[top + i] = imageOfDouble(bits);
    });
    const xmm = new Uint32Array(32);
    xmm[4] = Number(xmm1 & 0xffffffffn);
    xmm[5] = Number(xmm1 >> 32n);
    return /** @type {any} */ ({ kind: 'x87', code: Uint8Array.from([...code, 0xf4]), start: {
        regs: new Uint32Array(8), eflags: 2, mxcsr: 0x1f80, xmm, data,
        x87: { control: 0x37f, status: 0, top, empty: st.length === 0 ? 0xff
            : (1 << top) - 1, st: images } } });
}

/**
 * What differs from the processor's answer, by name; '' where nothing does.
 *
 * @param {NanCase} one @param {DataView} view
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 */
export function differs(one, view, layout){
    const got = outcomeOf(view, layout, { fault: null, halted: true });
    const data = new DataView(got.data.buffer);
    /** @type {[string, bigint, bigint][]} */
    const pairs = (one.left ?? []).map((want, i)=>
        [`ST(${i})`, want, got.x87.bits[(got.x87.top + i) & 7]]);
    if (one.xmm0 !== undefined)
    {
        pairs.push(['xmm0', one.xmm0, BigInt(got.xmm[1]) << 32n | BigInt(got.xmm[0])]);
    }
    if (one.stored)
    {
        const { at, size, bits } = one.stored;
        pairs.push(['stored', bits, size === 8 ? data.getBigUint64(at, true)
            : BigInt(data.getUint32(at, true))]);
    }
    return pairs.filter(([, want, had])=>want !== had).map(([what, want, had])=>
        `${one.name}: ${what} ${had.toString(16)}, not ${want.toString(16)}`).join('; ');
}

export { CODE_AT };

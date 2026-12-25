/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * x87-helpers - the x87's functions of the module every region imports (`helpers.js`): a NaN's
 * invalid operation, the remainder, the control word's rounding and the 80-bit and decimal forms.
 */

import { helperMemory } from './bases.js';
import { I32 } from './flags.js';
import { NanRecord } from '../runtime/nan-record.js';
import { Body, EMPTY, ValType } from '../wasm/encoder.js';
/** f64 and conversion opcodes. */
export const F64 = Object.freeze({
    eq: 0x61, ne: 0x62, lt: 0x63, gt: 0x64, le: 0x65, ge: 0x66,
    abs: 0x99, neg: 0x9a, ceil: 0x9b, floor: 0x9c, trunc: 0x9d, nearest: 0x9e, sqrt: 0x9f,
    add: 0xa0, sub: 0xa1, mul: 0xa2, div: 0xa3, max: 0xa5, copysign: 0xa6,
    convertI32S: 0xb7, convertI64S: 0xb9, convertI64U: 0xba, promoteF32: 0xbb,
    reinterpretI64: 0xbf,
});
export const I64 = Object.freeze({
    eqz: 0x50, eq: 0x51, ne: 0x52, ltS: 0x53, ltU: 0x54, gtS: 0x55, gtU: 0x56, add: 0x7c,
    sub: 0x7d,
    mul: 0x7e, divU: 0x80, and: 0x83, or: 0x84, shl: 0x86, shrU: 0x88, clz: 0x79, wrap: 0xa7,
    extendS: 0xac, extendU: 0xad, reinterpretF64: 0xbd,
});

/** Status word bits. */
export const Status = Object.freeze({
    IE: 0x1, ZE: 0x4, UE: 0x10, SF: 0x40, C0: 0x100, C1: 0x200, C2: 0x400, C3: 0x4000,
    CONDITION: 0x100 | 0x200 | 0x400 | 0x4000,
});

/**
 * Pushes whether the f64 in a local is a signalling NaN: its magnitude's bits
 * past the infinity's and below the first quiet NaN's, one subtraction and an
 * unsigned compare. A register's value keeps its bits in a local; only an
 * arithmetic quiets them.
 *
 * @param {Body} b @param {number} local
 */
export function signallingLocal(b, local){
    b.localGet(local).op(I64.reinterpretF64).i64const(0x7fffffffffffffffn).op(I64.and)
        .i64const(0x7ff0000000000001n).op(I64.sub).i64const(0x0007ffffffffffffn).op(I64.ltU);
}

/**
 * The invalid-operation helper: `x87Invalid(a, c, address, size) -> IE`, for
 * an arithmetic whose result is a NaN. IE when the NaN was made from operands
 * that were not NaNs, when `a` or `c` is a signalling NaN, or when the memory
 * operand (`size` 4 or 8 at the wasm address, its frame's delta added: `placedAddress`;
 * 0 for none) holds one; 0
 * otherwise. A NaN made is
 * noted at `layout.nanFirst`, the asking instruction's address read from
 * past the record, where the region stored it.
 *
 * @param {import('../wasm/encoder.js').ModuleBuilder} m
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 */
export function addInvalidHelper(m, layout){
    const type = m.type({
        params: [ValType.f64, ValType.f64, placeType(layout), ValType.i32], results: [ValType.i32],
    });
    const b = new Body();
    /** @type {number[]} */
    const locals = [];
    b.memory64 = helperMemory(layout, locals, 4);
    const at = layout.nanFirst ?? -1;
    b.localGet(0).localGet(0).op(F64.eq).localGet(1).localGet(1).op(F64.eq).op(I32.and);
    b.if(EMPTY);
    if (at >= 0)
    {
        // A NaN hunt's record: how many, and the first one's instruction and operands.
        b.i32const(0).i32const(0).loadAt('i32', at + NanRecord.MADE + 4).i32const(1)
            .op(I32.add).storeAt('i32', at + NanRecord.MADE + 4);
        b.i32const(0).loadAt('i32', at + NanRecord.MADE + 4).i32const(1).op(I32.eq);
        b.if(EMPTY);
        b.i32const(0).i32const(0).loadAt('i32', at + NanRecord.ASKER)
            .storeAt('i32', at + NanRecord.MADE);
        b.i32const(0).localGet(0).storeAt('f64', at + NanRecord.MADE_A);
        b.i32const(0).localGet(1).storeAt('f64', at + NanRecord.MADE_C);
        b.i32const(0).i32const(0).loadAt('i32', at + NanRecord.ORDER).i32const(1)
            .op(I32.add).storeAt('i32', at + NanRecord.ORDER);
        b.i32const(0).i32const(0).loadAt('i32', at + NanRecord.ORDER)
            .storeAt('i32', at + NanRecord.orderOf[NanRecord.MADE]);
        b.end();
    }
    b.i32const(Status.IE).op(0x0f); // return
    b.end();
    // A register operand that held a signalling NaN, its bits as they were.
    signallingLocal(b, 0);
    signallingLocal(b, 1);
    b.op(I32.or);
    b.if(EMPTY);
    b.i32const(Status.IE).op(0x0f);
    b.end();
    b.localGet(3).i32const(4).op(I32.eq);
    b.if(EMPTY);
    b.localGet(2).load('i32', { place: true }).i32const(0x7fc00000).op(I32.and)
        .i32const(0x7f800000).op(I32.eq);
    b.localGet(2).load('i32', { place: true }).i32const(0x3fffff).op(I32.and)
        .i32const(0).op(I32.ne).op(I32.and);
    b.op(0x0f);
    b.end();
    b.localGet(3).i32const(8).op(I32.eq);
    b.if(EMPTY);
    b.localGet(2).load('i64', { place: true }).i64const(0x7ff8000000000000n).op(I64.and)
        .i64const(0x7ff0000000000000n).op(I64.eq);
    b.localGet(2).load('i64', { place: true }).i64const(0x0007ffffffffffffn).op(I64.and)
        .i64const(0n).op(I64.ne).op(I32.and);
    b.op(0x0f);
    b.end();
    b.i32const(0);
    return m.function(type, locals, b);
}

/**
 * The partial remainder helper a module carries: `remainder(a, c, nearest) ->
 * (value, bits)` is `fprem` (`nearest` 0) or `fprem1` of a finite `a` by a
 * nonzero `c` that is not a NaN, the value exact and `bits` the condition
 * bits it leaves -- C2 for a partial reduction, otherwise the quotient's low
 * three bits in C0, C3 and C1 -- the model's `remainder` (`ir-x87.js`) bit for
 * bit, in integers rather than through two calls into the host.
 *
 * The significands, a subnormal's normalised, are divided the way the
 * processor's long division goes: the dividend's shifted left by the exponent
 * difference d, eleven bits a step so the partial remainder (below the
 * divisor's 2^53) stays below 2^64, the quotient's low bits carried along.
 * Past a difference of 63 the reduction is partial, as `remainder` has it: by
 * the divisor times a power of two that leaves 32 plus d mod 32 of it. The
 * result is the integer remainder times the divisor's unit, a power of two
 * applied in two steps since it may lie below a double's normal range (the
 * remainder is always a double exactly, so neither step rounds).
 *
 * @param {import('../wasm/encoder.js').ModuleBuilder} m
 * @returns {number} the function index
 */
export function addRemainderHelper(m){
    const { f64, i32, i64 } = ValType;
    const type = m.type({ params: [f64, f64, i32], results: [f64, i32] });
    const A = 0; const C = 1; const NEAREST = 2;
    // locals: the significands (the dividend's the partial remainder once
    // divided), the exponents (the divisor's the result's scale once known),
    // the bits left to divide, the quotient's low bits, a step, a partial
    // reduction's flag, a step's quotient
    const MA = 3; const MC = 4; const EA = 5; const EC = 6; const N = 7; const Q = 8;
    const K = 9; const PARTIAL = 10; const STEP = 11;
    const b = new Body();
    // A zero dividend or an infinite divisor: the dividend, and a quotient of 0.
    b.localGet(A).f64const(0).op(F64.eq);
    b.localGet(C).op(F64.abs).f64const(Infinity).op(F64.eq).op(I32.or);
    b.if(EMPTY);
    b.localGet(A).i32const(0).return();
    b.end();
    for (const [value, significand, exponent] of [[A, MA, EA], [C, MC, EC]])
    {
        b.localGet(value).op(I64.reinterpretF64).localTee(significand).i64const(52n)
            .op(I64.shrU).op(I64.wrap).i32const(0x7ff).op(I32.and).localSet(exponent);
        b.localGet(significand).i64const(0xfffffffffffffn).op(I64.and).localSet(significand);
        b.localGet(exponent).op(I32.eqz);
        b.if(EMPTY);
        // A subnormal's leading bit moved to bit 52, its exponent below -1022.
        b.localGet(significand).op(I64.clz).op(I64.wrap).i32const(11).op(I32.sub).localSet(K);
        b.localGet(significand).localGet(K).op(I64.extendU).op(I64.shl).localSet(significand);
        b.i32const(-1022).localGet(K).op(I32.sub).localSet(exponent);
        b.else();
        b.localGet(significand).i64const(1n << 52n).op(I64.or).localSet(significand);
        b.localGet(exponent).i32const(1023).op(I32.sub).localSet(exponent);
        b.end();
    }
    b.localGet(EA).localGet(EC).op(I32.sub).localSet(N);
    b.localGet(N).i32const(0).op(I32.ltS);
    b.if(EMPTY);
    // Below the divisor: the dividend and a quotient of 0 -- but fprem1's
    // quotient of a dividend past half the divisor (a difference of -1) rounds
    // to 1, which leaves the difference of the two, exact within a factor of two.
    b.localGet(NEAREST).localGet(N).i32const(-1).op(I32.eq).op(I32.and);
    b.localGet(A).op(F64.abs).f64const(2).op(F64.mul).localGet(C).op(F64.abs).op(F64.gt)
        .op(I32.and);
    b.if(EMPTY);
    b.localGet(A).localGet(C).op(F64.abs).localGet(A).op(F64.copysign).op(F64.sub)
        .i32const(Status.C1).return();
    b.end();
    b.localGet(A).i32const(0).return();
    b.end();
    b.localGet(N).i32const(64).op(I32.geS).localTee(PARTIAL);
    b.if(EMPTY);
    b.localGet(N).i32const(31).op(I32.and).i32const(32).op(I32.add).localSet(N);
    b.end();
    // The unit of the divisor the reduction is by: 2^(ea - d - 52).
    b.localGet(EA).localGet(N).op(I32.sub).i32const(52).op(I32.sub).localSet(EC);
    b.i32const(0).localSet(Q);
    b.loop(EMPTY);
    // k = min(n, 11); r = r << k; q = q << k + r / c; r = r mod c
    b.localGet(N).i32const(11).localGet(N).i32const(11).op(I32.ltS).select().localSet(K);
    b.localGet(MA).localGet(K).op(I64.extendU).op(I64.shl).localTee(MA).localGet(MC)
        .op(I64.divU).localTee(STEP);
    b.op(I64.wrap).localGet(Q).localGet(K).op(I32.shl).op(I32.add).i32const(7).op(I32.and)
        .localSet(Q);
    b.localGet(MA).localGet(STEP).localGet(MC).op(I64.mul).op(I64.sub).localSet(MA);
    b.localGet(N).localGet(K).op(I32.sub).localTee(N).i32const(0).op(I32.gtS).brIf(0);
    b.end();
    // fprem1: past half the divisor, or at half with an odd quotient, the
    // quotient one more and the remainder the divisor's less it, of the other sign.
    b.localGet(NEAREST).localGet(PARTIAL).op(I32.eqz).op(I32.and);
    b.if(EMPTY);
    b.localGet(MA).i64const(1n).op(I64.shl).localGet(MC).op(I64.gtU);
    b.localGet(MA).i64const(1n).op(I64.shl).localGet(MC).op(I64.eq)
        .localGet(Q).i32const(1).op(I32.and).op(I32.and);
    b.op(I32.or);
    b.if(EMPTY);
    b.localGet(MC).localGet(MA).op(I64.sub).localSet(MA);
    b.localGet(Q).i32const(1).op(I32.add).i32const(7).op(I32.and).localSet(Q);
    b.localGet(A).op(F64.neg).localSet(A);
    b.end();
    b.end();
    // r * 2^e: first by 2^max(e, -1022), which leaves r (at least 1) normal,
    // then by what remains of e, at most 104 below.
    b.localGet(EC).i32const(-1022).localGet(EC).i32const(-1022).op(I32.gtS).select().localSet(K);
    b.localGet(MA).op(F64.convertI64U);
    b.localGet(K).i32const(1023).op(I32.add).op(I64.extendU).i64const(52n).op(I64.shl)
        .op(F64.reinterpretI64).op(F64.mul);
    b.localGet(EC).localGet(K).op(I32.sub).i32const(1023).op(I32.add).op(I64.extendU)
        .i64const(52n).op(I64.shl).op(F64.reinterpretI64).op(F64.mul);
    b.localGet(A).op(F64.copysign);
    b.localGet(PARTIAL);
    b.if(i32);
    b.i32const(Status.C2);
    b.else();
    b.localGet(Q).i32const(4).op(I32.and).i32const(6).op(I32.shl);
    b.localGet(Q).i32const(2).op(I32.and).i32const(13).op(I32.shl).op(I32.or);
    b.localGet(Q).i32const(1).op(I32.and).i32const(9).op(I32.shl).op(I32.or);
    b.end();
    return m.function(type, [i64, i64, i32, i32, i32, i32, i32, i32, i64], b);
}

/**
 * The rounding helper a module carries: `round(value, control) -> f64`
 * rounds to an integer by the control word's rounding control: nearest
 * (even), down, up, toward zero.
 *
 * @param {import('../wasm/encoder.js').ModuleBuilder} m
 * @returns {number} the function index
 */
export function addRoundHelper(m){
    const type = m.type({ params: [ValType.f64, ValType.i32], results: [ValType.f64] });
    const b = new Body();
    // locals: 0 value, 1 control, 2 rc
    b.localGet(1).i32const(10).op(I32.shrU).i32const(3).op(I32.and).localSet(2);
    // select keeps the first value when the condition holds: the value so far
    // unless the mode is the one just pushed.
    b.localGet(0).op(F64.nearest);
    b.localGet(0).op(0x9c); // f64.floor
    b.localGet(2).i32const(1).op(I32.ne);
    b.select();
    b.localGet(0).op(0x9b); // f64.ceil
    b.localGet(2).i32const(2).op(I32.ne);
    b.select();
    b.localGet(0).op(F64.trunc);
    b.localGet(2).i32const(3).op(I32.ne);
    b.select();
    return m.function(type, [ValType.i32], b);
}

/**
 * The two conversion helpers a module carries: `f80ToF64(wasmAddress) ->
 * f64` reads a ten-byte extended value; `f64ToF80(value, wasmAddress)`
 * writes one. The mantissa's low eleven bits have no place in a double
 * and go with the rounding of the conversion.
 *
 * @param {import('../wasm/encoder.js').ModuleBuilder} m
 * @param {{ address?: 'i32' | 'i64' }} [layout]  a memory64's: its places i64
 * @returns {{ f80ToF64: number, f64ToF80: number }}
 */
export function addF80Helpers(m, layout = {}){
    const address = placeType(layout);
    const f80ToF64 = (()=>{
        const type = m.type({ params: [address], results: [ValType.f64] });
        // locals: 0 address; 1 mantissa (i64); 2 signExponent (i32); 3 value (f64); 4 e (i32)
        const b = new Body();
        b.memory64 = placesOnly(layout);
        b.localGet(0).loadAt('i64', 0).localSet(1);
        b.localGet(0).loadAt('i32_16u', 8).localSet(2);
        b.block(EMPTY);
        // infinity or NaN
        b.localGet(2).i32const(0x7fff).op(I32.and).i32const(0x7fff).op(I32.eq);
        b.if(EMPTY);
        b.localGet(1).i64const(1n).op(I64.shl).op(I64.eqz);
        b.if(EMPTY);
        b.f64const(Infinity).localSet(3);
        b.else();
        // A NaN keeps its payload's top 52 bits, by its lowest when they are all clear.
        b.localGet(1).i64const(11n).op(I64.shrU).i64const(0xfffffffffffffn).op(I64.and)
            .localTee(1).localGet(1).op(I64.eqz).op(I64.extendU).op(I64.or)
            .i64const(0x7ff0000000000000n).op(I64.or).op(F64.reinterpretI64).localSet(3);
        b.end();
        b.br(1);
        b.end();
        // zero
        b.localGet(1).op(I64.eqz);
        b.if(EMPTY);
        b.f64const(0).localSet(3);
        b.br(1);
        b.end();
        // mantissa as f64 (rounded to 53 bits) times 2^(exponent - 16383 - 63), in two scalings
        b.localGet(1).op(F64.convertI64U).localSet(3);
        b.localGet(2).i32const(0x7fff).op(I32.and).i32const(16446).op(I32.sub).localSet(4);
        for (let pass = 0; pass < 2; pass++)
        {
            // k = clamp(e, -1022, 1023); value *= 2^k; e -= k
            b.i32const(-1022).localGet(4).localGet(4).i32const(-1022).op(0x4c).select(); // i32.le_s
            b.localSet(5);
            b.i32const(1023).localGet(5).localGet(5).i32const(1023).op(0x4e).select(); // i32.ge_s
            b.localSet(5);
            b.localGet(3).localGet(5).i32const(1023).op(I32.add).op(I64.extendU)
                .i64const(52n).op(I64.shl).op(F64.reinterpretI64).op(F64.mul).localSet(3);
            b.localGet(4).localGet(5).op(I32.sub).localSet(4);
        }
        b.end();
        // the sign
        b.localGet(2).i32const(0x8000).op(I32.and);
        b.if(EMPTY);
        b.localGet(3).op(F64.neg).localSet(3);
        b.end();
        b.localGet(3);
        return m.function(type, [ValType.i64, ValType.i32, ValType.f64, ValType.i32, ValType.i32],
            b);
    })();
    const f64ToF80 = (()=>{
        const type = m.type({ params: [ValType.f64, address], results: [] });
        // locals: 0 value; 1 address; 2 bits (i64); 3 fraction (i64); 4 e (i32); 5 mantissa (i64);
        // 6 signExponent (i32); 7 lz (i32)
        const b = new Body();
        b.memory64 = placesOnly(layout);
        b.localGet(0).op(I64.reinterpretF64).localSet(2);
        b.localGet(2).i64const(0xfffffffffffffn).op(I64.and).localSet(3);
        b.localGet(2).i64const(52n).op(I64.shrU).op(I64.wrap).i32const(0x7ff).op(I32.and)
            .localSet(4);
        b.localGet(2).i64const(63n).op(I64.shrU).op(I64.wrap).i32const(15).op(I32.shl).localSet(6);
        b.block(EMPTY);
        // infinity or NaN: the explicit leading bit, the fraction, exponent all ones
        b.localGet(4).i32const(0x7ff).op(I32.eq);
        b.if(EMPTY);
        b.localGet(3).i64const(11n).op(I64.shl).i64const(-0x8000000000000000n).op(I64.or)
            .localSet(5);
        b.localGet(6).i32const(0x7fff).op(I32.or).localSet(6);
        b.br(1);
        b.end();
        // zero
        b.localGet(4).op(I32.eqz).localGet(3).op(I64.eqz).op(I32.and);
        b.if(EMPTY);
        b.i64const(0n).localSet(5);
        b.br(1);
        b.end();
        // subnormal: the leading bit found by the count of leading zeros
        b.localGet(4).op(I32.eqz);
        b.if(EMPTY);
        b.localGet(3).op(I64.clz).op(I64.wrap).localSet(7);
        b.localGet(3).localGet(7).op(I64.extendU).op(I64.shl).localSet(5);
        b.localGet(6).i32const(15372).localGet(7).op(I32.sub).op(I32.or).localSet(6);
        b.br(1);
        b.end();
        // normal
        b.localGet(3).i64const(11n).op(I64.shl).i64const(-0x8000000000000000n).op(I64.or)
            .localSet(5);
        b.localGet(6).localGet(4).i32const(15360).op(I32.add).op(I32.or).localSet(6);
        b.end();
        b.localGet(1).localGet(5).storeAt('i64', 0);
        b.localGet(1).localGet(6).storeAt('i32_16', 8);
        return m.function(type, [ValType.i64, ValType.i64, ValType.i32, ValType.i64, ValType.i32,
            ValType.i32], b);
    })();
    return { f80ToF64, f64ToF80 };
}

/**
 * The BCD store helper a module carries: `f64ToBcd(value, wasmAddress)`
 * writes the ten bytes `fbstp` writes -- an 18-digit packed BCD integer,
 * least significant digit first, the sign byte 0x80 for a negative value --
 * and the 80-bit integer indefinite for a NaN or a value past 18 digits. The
 * value is already rounded by the control word by the caller.
 *
 * @param {import('../wasm/encoder.js').ModuleBuilder} m
 * @param {{ address?: 'i32' | 'i64' }} [layout]  a memory64's: its places i64
 * @returns {number} the function index
 */
export function addBcdHelper(m, layout = {}){
    const type = m.type({ params: [ValType.f64, placeType(layout)], results: [] });
    // locals: 0 value, 1 address, 2 bits (i64), 3 sign (i32), 4 magnitude (f64),
    // 5 rest (i64), 6 packed (i64), 7 index (i32), 8 digit (i64), 9 high (i64)
    const b = new Body();
    b.memory64 = placesOnly(layout);
    b.localGet(0).op(I64.reinterpretF64).localSet(2);
    b.localGet(2).i64const(63n).op(I64.shrU).op(I64.wrap).i32const(1).op(I32.and)
        .localSet(3);
    b.localGet(0).op(F64.abs).localSet(4);
    // A NaN or a value at or past 10^18 stores the integer indefinite.
    b.localGet(4).f64const(1e18).op(F64.ge);
    b.localGet(4).localGet(4).op(F64.ne);
    b.op(I32.or);
    b.if(EMPTY);
    b.localGet(1).i64const(0n).storeAt('i64', 0);
    b.localGet(1).i32const(0xc0).storeAt('i32_8', 7);
    b.localGet(1).i32const(0xff).storeAt('i32_8', 8);
    b.localGet(1).i32const(0xff).storeAt('i32_8', 9);
    b.return();
    b.end();
    b.localGet(4).op(0xb0).localSet(5); // i64.trunc_f64_s
    b.i64const(0n).localSet(6);
    b.i64const(0n).localSet(9);
    b.i32const(0).localSet(7);
    b.block(EMPTY);
    b.loop(EMPTY);
    b.localGet(7).i32const(18).op(I32.eq).brIf(1);
    b.localGet(5).i64const(10n).op(0x82).localSet(8); // i64.rem_u
    b.localGet(5).i64const(10n).op(0x80).localSet(5); // i64.div_u
    b.localGet(7).i32const(16).op(I32.ltU);
    b.if(EMPTY);
    b.localGet(6).localGet(8).localGet(7).i32const(4).op(I32.mul).op(I64.extendU)
        .op(I64.shl).op(I64.or).localSet(6);
    b.else();
    b.localGet(9).localGet(8).localGet(7).i32const(16).op(I32.sub).i32const(4)
        .op(I32.mul).op(I64.extendU).op(I64.shl).op(I64.or).localSet(9);
    b.end();
    b.localGet(7).i32const(1).op(I32.add).localSet(7);
    b.br(0);
    b.end();
    b.end();
    b.localGet(1).localGet(6).storeAt('i64', 0);
    b.localGet(1).localGet(9).op(I64.wrap).storeAt('i32_8', 8);
    b.localGet(1).localGet(3).i32const(7).op(I32.shl).storeAt('i32_8', 9);
    return m.function(type,
        [ValType.i64, ValType.i32, ValType.f64, ValType.i64, ValType.i64, ValType.i32,
            ValType.i64, ValType.i64], b);
}

/** The type of a place a helper is handed: a memory64's i64. @param {{ address?: 'i32' | 'i64' }} layout */
const placeType = layout=>(layout.address === 'i64' ? ValType.i64 : ValType.i32);

/**
 * A helper's memory64 mode where every address it takes is a place handed it (`Body.memory64`).
 *
 * @param {{ address?: 'i32' | 'i64' }} layout
 */
const placesOnly = layout=>(layout.address === 'i64'
    ? { ranged: false, scratch: ()=>{
        throw new Error('emit: a helper of places widens nothing');
    }, place: true } : null);

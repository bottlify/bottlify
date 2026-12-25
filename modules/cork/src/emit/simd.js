/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * SSE and MMX: the XMM registers as `v128` locals, the MMX registers as
 * `i64` locals that alias the x87 registers' low eight bytes.
 *
 * Most instructions are one wasm SIMD operation. Where the two differ the
 * difference is spelled out: `minps`/`maxps` return their second operand
 * when either lane is a NaN or both are zero (a compare and a select, not
 * wasm's min); a float-to-integer conversion answers the "integer
 * indefinite" 0x80000000 for a NaN or a value out of range (a saturating
 * conversion and a fix-up); `rsqrtps` and `rcpps` are computed exactly, as
 * the interpreter computes them (`ir-simd.js`), within the processor's own
 * estimate's error, and the two tiers agree bit for bit. MXCSR is read by the
 * conversions that round
 * alone: the arithmetic rounds to nearest, keeps denormals (no FTZ, no DAZ)
 * and raises no flag, as the host's f32 and f64 lanes do. MMX operations run
 * in the low lane of a `v128` and come back as an `i64`; an MMX instruction
 * also marks the x87 stack as it does on the processor (top at zero, every
 * register held), which the region's exit writes out when one ran.
 */

import { LONG_WIDE, registerLocal } from './width.js';
import { CF, OF, PF, SF, ZF, AF } from '../decode/table.js';
import { EMPTY } from '../wasm/encoder.js';
import { SIMD } from '../wasm/simd.js';
import { I32, I64 } from './flags.js';
import { Exit, Local, MMX_HELD, MMX_TOP, MMX_WRITTEN_SHIFT, keepsFlags } from './region.js';
import { STORE_ONLY, THROUGH, accessAddress, beginWrite, finishWrite, prepare, readOp, writeReg }
    from './integer.js';
import { checkAccess, noteStore, ram, ramAt, RARE } from './memory.js';
import { x87Forget, x87FromMmx, x87TopZero } from './x87.js';
import { hasMm } from './x87-stack.js';
import { atState } from './bases.js';

const F32 = Object.freeze({
    eq: 0x5b, ne: 0x5c, lt: 0x5d, gt: 0x5e, le: 0x5f, ge: 0x60, add: 0x92, sub: 0x93, mul: 0x94,
    div: 0x95, sqrt: 0x91, nearest: 0x90, trunc: 0x8f, ceil: 0x8d, floor: 0x8e,
    convertI32S: 0xb2, demoteF64: 0xb6,
    truncSatI32S: 0xfc00, reinterpretI32: 0xbe,
});
const F64 = Object.freeze({
    eq: 0x61, ne: 0x62, lt: 0x63, gt: 0x64,
    add: 0xa0, sub: 0xa1, mul: 0xa2, div: 0xa3, sqrt: 0x9f, nearest: 0x9e, trunc: 0x9d,
    ceil: 0x9b, floor: 0x9c, convertI32S: 0xb7, promoteF32: 0xbb, truncSatI32S: 0xfc02,
    reinterpretI64: 0xbf,
});

/**
 * @typedef {import('./region.js').RegionEmitter} E
 * @typedef {import('../decode/decoder.js').Instruction} Instruction
 * @typedef {import('../decode/decoder.js').Operand} Operand
 */

/** The processor's default NaN in every lane: sign set, quiet bit set. */
const DEFAULT_NAN_32 = [0, 0, 0xc0, 0xff, 0, 0, 0xc0, 0xff, 0, 0, 0xc0, 0xff, 0, 0, 0xc0, 0xff];
const DEFAULT_NAN_64 = [0, 0, 0, 0, 0, 0, 0xf8, 0xff, 0, 0, 0, 0, 0, 0, 0xf8, 0xff];
/** A lane-0 mask: the low eight bytes set. */
const LANE0_64 = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0];
/**
 * The shuffles that take the low dword (qword) of their first operand and the rest of
 * their second: a scalar form's merge into its destination, one blend where the mask
 * constant and a bitselect were four operations and a constant built in registers. The
 * operation itself stays packed: TurboFan swaps a scalar add's or multiply's operands,
 * and the NaN kept when both are NaNs would be the source's rather than the destination's.
 */
const LOW_LANE_32 = [0, 1, 2, 3, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31];
const LOW_LANE_64 = [0, 1, 2, 3, 4, 5, 6, 7, 24, 25, 26, 27, 28, 29, 30, 31];

const LOW_QUAD_TWICE = [0, 1, 2, 3, 4, 5, 6, 7, 0, 1, 2, 3, 4, 5, 6, 7];
/** movlhps and movhlps: the first operand's low half with the second's, its high with its. */
const LOW_HALVES = [0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23];
const HIGH_HALVES = [24, 25, 26, 27, 28, 29, 30, 31, 8, 9, 10, 11, 12, 13, 14, 15];
/** The odd lanes of the second operand among the even ones of the first. */
const ODD_LANES_32 = [0, 1, 2, 3, 20, 21, 22, 23, 8, 9, 10, 11, 28, 29, 30, 31];
/** The low lane of the second operand over the first's. */
const OVER_LOW_32 = [16, 17, 18, 19, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
const OVER_LOW_64 = [16, 17, 18, 19, 20, 21, 22, 23, 8, 9, 10, 11, 12, 13, 14, 15];
/** Two narrowed halves of four bytes brought together. */
const BYTE_HALVES = [0, 1, 2, 3, 8, 9, 10, 11, 0, 0, 0, 0, 0, 0, 0, 0];
const EVEN_DWORDS = [0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0];
const EVEN_BYTES = [0xff, 0, 0xff, 0, 0xff, 0, 0xff, 0, 0xff, 0, 0xff, 0, 0xff, 0, 0xff, 0];
const LEAST_WORDS = [0, 0x80, 0, 0x80, 0, 0x80, 0, 0x80, 0, 0x80, 0, 0x80, 0, 0x80, 0, 0x80];
const ZERO = new Array(16).fill(0);

/** The sixteen bytes a pattern is worked out into, a shuffle's or a constant's: written over by
 * the next, as the body has read it by then. */
const PATTERN = new Array(16).fill(0);

/** The packed integer forms that are one wasm operation. @type {Record<string, number>} */
const PACKED = {
    paddb: SIMD.i8x16Add, paddw: SIMD.i16x8Add, paddd: SIMD.i32x4Add,
    paddq: SIMD.i64x2Add,
    paddsb: SIMD.i8x16AddSatS, paddsw: SIMD.i16x8AddSatS,
    paddusb: SIMD.i8x16AddSatU, paddusw: SIMD.i16x8AddSatU,
    psubb: SIMD.i8x16Sub, psubw: SIMD.i16x8Sub, psubd: SIMD.i32x4Sub,
    psubq: SIMD.i64x2Sub,
    psubsb: SIMD.i8x16SubSatS, psubsw: SIMD.i16x8SubSatS,
    psubusb: SIMD.i8x16SubSatU, psubusw: SIMD.i16x8SubSatU,
    pcmpeqb: SIMD.i8x16Eq, pcmpeqw: SIMD.i16x8Eq, pcmpeqd: SIMD.i32x4Eq,
    pcmpgtb: SIMD.i8x16GtS, pcmpgtw: SIMD.i16x8GtS, pcmpgtd: SIMD.i32x4GtS,
    pmullw: SIMD.i16x8Mul, pminub: SIMD.i8x16MinU, pmaxub: SIMD.i8x16MaxU,
    pminsw: SIMD.i16x8MinS, pmaxsw: SIMD.i16x8MaxS, pavgb: SIMD.i8x16AvgrU,
    pavgw: SIMD.i16x8AvgrU, pmaddwd: SIMD.i32x4DotI16x8S,
    pcmpeqq: SIMD.i64x2Eq, pcmpgtq: SIMD.i64x2GtS, packusdw: SIMD.i16x8NarrowI32x4U,
    pminsb: SIMD.i8x16MinS, pminsd: SIMD.i32x4MinS, pminuw: SIMD.i16x8MinU,
    pminud: SIMD.i32x4MinU, pmaxsb: SIMD.i8x16MaxS, pmaxsd: SIMD.i32x4MaxS,
    pmaxuw: SIMD.i16x8MaxU, pmaxud: SIMD.i32x4MaxU, pmulld: SIMD.i32x4Mul,
};
/** The packed float ones, by their op less its width. @type {Record<string, number>} */
const PACKED_F32 = { add: SIMD.f32x4Add, sub: SIMD.f32x4Sub, mul: SIMD.f32x4Mul,
    div: SIMD.f32x4Div };
/** @type {Record<string, number>} */
const PACKED_F64 = { add: SIMD.f64x2Add, sub: SIMD.f64x2Sub, mul: SIMD.f64x2Mul,
    div: SIMD.f64x2Div };

/** The shuffle that picks four dwords out of two operands (0..3 first, 4..7 second).
 * @param {number} a @param {number} b @param {number} c @param {number} d */
function dwords(a, b, c, d){
    for (let k = 0; k < 4; k++)
    {
        PATTERN[k] = a * 4 + k;
        PATTERN[4 + k] = b * 4 + k;
        PATTERN[8 + k] = c * 4 + k;
        PATTERN[12 + k] = d * 4 + k;
    }
    return PATTERN;
}

/** The same for the low four words, the high ones the first operand's low.
 * @param {number} a @param {number} b @param {number} c @param {number} d */
function lowWords(a, b, c, d){
    PATTERN.fill(0);
    for (let k = 0; k < 2; k++)
    {
        PATTERN[k] = a * 2 + k;
        PATTERN[2 + k] = b * 2 + k;
        PATTERN[4 + k] = c * 2 + k;
        PATTERN[6 + k] = d * 2 + k;
        PATTERN[8 + k] = PATTERN[10 + k] = PATTERN[12 + k] = PATTERN[14 + k] = k;
    }
    return PATTERN;
}

/** Lane `at` of `size` bytes of the pattern: lane `from` of the two operands'.
 * @param {number} size @param {number} at @param {number} from */
function pickLane(size, at, from){
    for (let k = 0; k < size; k++)
    {
        PATTERN[at * size + k] = from * size + k;
    }
}

/** Each lane of `size` bytes, its number's bits flipped by `flip`. @param {number} size
 * @param {number} flip */
function flippedLanes(size, flip){
    for (let at = 0; at < 16 / size; at++)
    {
        pickLane(size, at, at ^ flip);
    }
    return PATTERN;
}

/** All ones in each lane of `size` bytes whose bit of `bits` is set, zero in the rest.
 * @param {number} bits @param {number} size */
function laneMask(bits, size){
    for (let at = 0; at < 16; at++)
    {
        PATTERN[at] = (bits >> Math.floor(at / size) & 1) !== 0 ? 0xff : 0;
    }
    return PATTERN;
}

/** @param {import('../wasm/encoder.js').Body} b @param {readonly number[]} bytes */
function shuffled(b, bytes){
    b.byte(0xfd).byte(SIMD.shuffle);
    for (let k = 0; k < 16; k++)
    {
        b.byte(bytes[k]);
    }
    return b;
}

/** A vector access's memarg: one record for them all, as `ramAt`'s. @type {{ guest: boolean,
 *     offset: number, align: number, lane: number | undefined }} */
const VECTOR = { guest: true, offset: 0, align: 0, lane: undefined };
/** @param {E} e @param {number} align  its log2 @param {number} [lane]  of a lane's form */
function vectorAt(e, align, lane = undefined){
    VECTOR.offset = e.layout.ramBase;
    VECTOR.align = align;
    VECTOR.lane = lane;
    return VECTOR;
}

/**
 * Emits an SSE or MMX instruction. Answers false when it is not one this
 * file translates.
 *
 * An MMX instruction -- one with an mm operand, whichever end the register
 * is at, a read or a store into memory included -- puts the x87 stack in the
 * MMX state, as on the processor: the top at zero and every register held,
 * which the region's exit writes out. The rule sits here, where every form
 * passes through, rather than in the forms' own lowering, so a form added
 * later cannot forget it and a form the file refuses cannot claim it.
 *
 * @param {E} e
 * @param {Instruction} instruction
 * @param {boolean} flagsLive
 * @returns {boolean}
 */
export function emitSimd(e, instruction, flagsLive){
    if (e.pendingLows.size > 0 && !owes(instruction))
    {
        // A form that reads or writes its registers whole: their owed lanes
        // put back before it, on the block's straight line.
        for (let k = 0; k < instruction.operands.length; k++)
        {
            const { kind, reg } = instruction.operands[k];
            if (kind === 'xmm')
            {
                e.settleLow(/** @type {number} */ (reg), true);
            }
        }
    }
    const done = emitForm(e, instruction, flagsLive);
    if (done && hasMm(instruction.operands))
    {
        if (e.x87.active)
        {
            // The region keeps the x87 stack in its own locals, so the MMX state
            // goes there rather than into the exit's mark: the top at zero and
            // every register held, as the processor leaves it and as the x87
            // after this instruction is compiled (the tracker's top) and run
            // (the empty mask) for. The registers' values and forms were
            // reconciled by the write's own lowering (`x87FromMmx`).
            x87Forget(e);
            e.b.i32const(0).localSet(Local.x87Top);
            e.b.i32const(0).localSet(Local.x87Empty);
            x87TopZero(e);
        }
        else
        {
            markMmx(e);
        }
    }
    return done;
}


/**
 * One form's lowering.
 *
 * @param {E} e
 * @param {Instruction} instruction
 * @param {boolean} flagsLive
 * @returns {boolean}
 */
function emitForm(e, instruction, flagsLive){
    const { b } = e;
    const { op, operands } = instruction;
    const dst = operands[0], src = operands[1], imm = operands[2];
    if (!e.context.features.simd)
    {
        return false;
    }

    const isMm = dst?.kind === 'mm' || src?.kind === 'mm';

    switch (op)
    {
        // --- moves ---
        case 'movaps': case 'movups': case 'movapd': case 'movupd': case 'movdqa': case 'movdqu':
        case 'lddqu': case 'movntps': case 'movntpd': case 'movntdq':
            if (dst.kind === 'xmm' && src.kind === 'xmm' && MOVES.has(op)
                && e.lows.has(/** @type {number} */ (src.reg))
                && e.controls.length === e.blockDepth)
            {
                copyHeld(e, /** @type {number} */ (dst.reg), /** @type {number} */ (src.reg));
                return true;
            }
            beginV(e, dst);
            readV(e, src, 16);
            finishV(e, dst);
            return true;
        case 'movss': case 'movsd':
        {
            const width = op === 'movss' ? 4 : 8;
            const double = width === 8;
            if (e.controls.length === e.blockDepth)
            {
                // The low lane in a local, the vector's owed (`pendingLows`).
                if (dst.kind === 'xmm')
                {
                    const reg = /** @type {number} */ (dst.reg);
                    if (src.kind === 'xmm')
                    {
                        oweOtherWidth(e, reg, double);
                        pushLow(e, src, double);
                        const low = e.lowLocal(reg, double);
                        b.localSet(low);
                        oweLow(e, reg, low, double, 'replace');
                        return true;
                    }
                    // A load: the other lanes zero, whatever was owed.
                    e.pendingLows.delete(reg);
                    e.lows.delete(reg);
                    if (!owesLoads(e))
                    {
                        beginV(e, dst);
                        readV(e, src, width);
                        finishV(e, dst);
                        return true;
                    }
                    prepareAddress(e, src, false, true);
                    b.load(double ? 'f64' : 'f32', ramAt(accessAddress(e, src)));
                    const low = e.lowLocal(reg, double);
                    b.localSet(low);
                    oweLow(e, reg, low, double, 'zero');
                    return true;
                }
                const held = e.lows.get(/** @type {number} */ (src.reg));
                if (held !== undefined && held.double === double)
                {
                    prepareAddress(e, dst, true, true);
                    noteStore(e, width);
                    const offset = accessAddress(e, dst);
                    b.localGet(held.local).store(double ? 'f64' : 'f32', ramAt(offset));
                    return true;
                }
            }
            if (dst.kind === 'xmm' && src.kind === 'xmm')
            {
                // The low lane from the source, the rest kept.
                readV(e, src, 16);
                readV(e, dst, 16);
                shuffled(b, width === 4 ? LOW_LANE_32 : LOW_LANE_64);
                writeV(e, dst);
                return true;
            }
            if (dst.kind === 'xmm')
            {
                // A load clears the upper lanes.
                beginV(e, dst);
                readV(e, src, width);
                finishV(e, dst);
                return true;
            }
            beginV(e, dst, width);
            readV(e, src, 16);
            finishV(e, dst, width);
            return true;
        }
        case 'movlps': case 'movlpd': case 'movhps': case 'movhpd':
        {
            const high = op === 'movhps' || op === 'movhpd';
            if (dst.kind === 'mem')
            {
                prepareAddress(e, dst, true);
                noteStore(e, 8);
                b.localGet(Local.addr);
                readV(e, src, 16);
                b.simdMem(SIMD.store64Lane,
                    vectorAt(e, 3, high ? 1 : 0));
                return true;
            }
            if (src.kind === 'mem')
            {
                prepareAddress(e, src);
                b.localGet(Local.addr);
                readV(e, dst, 16);
                b.simdMem(SIMD.load64Lane,
                    vectorAt(e, 3, high ? 1 : 0));
                writeV(e, dst);
                return true;
            }
            // Register forms: movhlps (0f 12) and movlhps (0f 16).
            readV(e, dst, 16);
            readV(e, src, 16);
            // movlhps: the high half from the source's low; movhlps: the low
            // half from the source's high.
            shuffled(b, high ? LOW_HALVES : HIGH_HALVES);
            writeV(e, dst);
            return true;
        }
        case 'movd':
            if (dst.size === 8 && dst.kind !== 'mm' || src.size === 8 && src.kind !== 'mm')
            {
                // Long mode's movq to or from a general register or a quadword of memory.
                moveQuad(e, dst, src);
                return true;
            }
            prepareAddress(e, src);
            if (dst.kind === 'xmm')
            {
                b.v128const(ZERO);
                readOp(e, src);
                b.simd(SIMD.i32x4ReplaceLane).byte(0);
                writeV(e, dst);
                return true;
            }
            if (dst.kind === 'mm')
            {
                readOp(e, src);
                b.op(0xad); // i64.extend_i32_u
                writeM(e, dst);
                return true;
            }
            // r/m32 <- the low dword of an xmm or mm.
            prepareAddress(e, dst);
            return writeLow(e, dst, src);
        case 'movntq':
            beginM(e, dst);
            readM(e, src);
            finishM(e, dst);
            return true;
        case 'movddup':
            // Both lanes from the source's low qword.
            beginV(e, dst);
            readV(e, src, src.kind === 'mem' ? 8 : 16);
            b.localTee(vecTemp(e)).localGet(vecTemp(e));
            shuffled(b, LOW_QUAD_TWICE);
            finishV(e, dst);
            return true;
        case 'movsldup': case 'movshdup':
            beginV(e, dst);
            readV(e, src, 16);
            b.localTee(vecTemp(e)).localGet(vecTemp(e));
            shuffled(b, op === 'movsldup' ? dwords(0, 0, 2, 2) : dwords(1, 1, 3, 3));
            finishV(e, dst);
            return true;
        case 'haddps': case 'hsubps': case 'haddpd': case 'hsubpd':
        {
            // Pairs within each operand: the even lanes gathered against the
            // odd ones, destination first.
            const double = op.endsWith('pd');
            const add = op.startsWith('hadd');
            readV(e, dst, 16);
            b.localSet(vecTemp(e));
            readV(e, src, 16);
            b.localSet(vecTemp2(e));
            b.localGet(vecTemp(e)).localGet(vecTemp2(e));
            shuffled(b, double ? dwords(0, 1, 4, 5) : dwords(0, 2, 4, 6));
            b.localGet(vecTemp(e)).localGet(vecTemp2(e));
            shuffled(b, double ? dwords(2, 3, 6, 7) : dwords(1, 3, 5, 7));
            b.simd(double
                ? (add ? SIMD.f64x2Add : SIMD.f64x2Sub)
                : (add ? SIMD.f32x4Add : SIMD.f32x4Sub));
            writeV(e, dst);
            return true;
        }
        case 'addsubps': case 'addsubpd':
        {
            // Alternating subtract and add: the even lanes from a - b, the
            // odd from a + b, picked out of the two results by a shuffle.
            const double = op.endsWith('pd');
            const difference = e.vecTempLocal(2);
            readV(e, dst, 16);
            b.localSet(vecTemp(e));
            readV(e, src, 16);
            b.localSet(vecTemp2(e));
            b.localGet(vecTemp(e)).localGet(vecTemp2(e));
            b.simd(double ? SIMD.f64x2Sub : SIMD.f32x4Sub).localSet(difference);
            b.localGet(vecTemp(e)).localGet(vecTemp2(e));
            b.simd(double ? SIMD.f64x2Add : SIMD.f32x4Add).localSet(vecTemp2(e));
            b.localGet(difference).localGet(vecTemp2(e));
            shuffled(b, double ? LOW_LANE_64 : ODD_LANES_32);
            writeV(e, dst);
            return true;
        }
        case 'cvtpd2pi': case 'cvttpd2pi':
        {
            // Two doubles to two dwords in an MMX register, each through the
            // scalar conversion with its indefinite.
            prepareAddress(e, src);
            readV(e, src, 16);
            b.localSet(vecTemp(e));
            for (const lane of [0, 1])
            {
                b.localGet(vecTemp(e));
                b.simd(SIMD.f64x2ExtractLane).byte(lane);
                b.localSet(Local.d0);
                if (op === 'cvtpd2pi')
                {
                    roundByMxcsr(e, Local.d0, F64_ROUND, false);
                }
                scalarToInt(e, true);
                b.localSet(lane === 0 ? Local.t1 : Local.t2);
            }
            beginM(e, dst);
            b.localGet(Local.t2).op(0xad); // i64.extend_i32_u
            b.i64const(32n).op(0x86);      // i64.shl
            b.localGet(Local.t1).op(0xad);
            b.op(0x84);                     // i64.or
            finishM(e, dst);
            return true;
        }
        case 'stmxcsr':
            prepareAddress(e, dst, true);
            noteStore(e, 4);
            b.localGet(Local.addr);
            atState(e.context, b).loadAt('i32', e.layout.mxcsr);
            b.store('i32', ram(e));
            return true;
        case 'ldmxcsr':
            prepareAddress(e, dst);
            atState(e.context, b);
            b.localGet(Local.addr).load('i32', ram(e));
            b.storeAt('i32', e.layout.mxcsr);
            return true;
        case 'movq':
            if (dst.kind === 'mm' || (dst.kind === 'mem' && src.kind === 'mm'))
            {
                beginM(e, dst);
                readM(e, src);
                finishM(e, dst);
                return true;
            }
            if (dst.kind === 'xmm')
            {
                // Zero-extended from a memory qword or an xmm's low lane.
                beginV(e, dst);
                if (src.kind === 'xmm')
                {
                    readV(e, src, 16);
                    b.v128const(LANE0_64);
                    b.simd(SIMD.and);
                }
                else
                {
                    readV(e, src, 8);
                }
                finishV(e, dst);
                return true;
            }
            beginV(e, dst, 8);
            readV(e, src, 16);
            finishV(e, dst, 8);
            return true;
        case 'movq2dq':
            beginV(e, dst);
            readM(e, src);
            b.simd(SIMD.i64x2Splat);
            b.v128const(LANE0_64);
            b.simd(SIMD.and);
            finishV(e, dst);
            return true;
        case 'movdq2q':
            readV(e, src, 16);
            b.simd(SIMD.i64x2ExtractLane).byte(0);
            writeM(e, dst);
            return true;
        case 'maskmovq': case 'maskmovdqu':
        {
            // Bytes of the first operand whose mask byte has its sign set are
            // stored at [edi]; the rest of the line is left as it was, which a
            // read of the line, a bitselect and a store of the line achieves.
            if (instruction.prefixes.segment >= 0)
            {
                return false;
            }
            const whole = op === 'maskmovdqu';
            b.localGet(registerLocal(e, 7)).localSet(Local.addr);
            checkAccess(e, whole ? 16 : 8);
            noteStore(e, whole ? 16 : 8);
            b.localGet(Local.addr);
            readV(e, dst, 16);
            b.localGet(Local.addr);
            if (whole)
            {
                b.simdMem(SIMD.load, vectorAt(e, 4));
            }
            else
            {
                b.simdMem(SIMD.load64Zero, vectorAt(e, 3));
            }
            readV(e, src, 16);
            b.i32const(7);
            b.simd(SIMD.i8x16ShrS);
            b.simd(SIMD.bitselect);
            if (whole)
            {
                b.simdMem(SIMD.store, vectorAt(e, 4));
            }
            else
            {
                b.simdMem(SIMD.store64Lane, vectorAt(e, 3, 0));
            }
            return true;
        }
        case 'emms':
            // Every register empty again -- into the empty mask the region
            // keeps when the x87 registers are in its own locals, since its
            // exit writes that mask back over anything written straight into
            // the state block, and into the state block otherwise. The
            // run's hold is released too, or the exit would hold every
            // register right after. The top goes to zero, as the SDM's table
            // of the MMX instructions' effects on the x87 state has it.
            if (e.x87.active)
            {
                x87Forget(e);
                b.i32const(0xff).localSet(Local.x87Empty);
                b.i32const(0).localSet(Local.x87Top);
                // The x87 after it is compiled for that top (the tracker's, `step`).
                x87TopZero(e);
            }
            else
            {
                atState(e.context, b).i32const(0xff).storeAt('i32_8',
                    e.layout.x87Empty);
                atState(e.context, b).i32const(0).storeAt('i32_8',
                    e.layout.x87Top);
            }
            b.localGet(e.mmxTouchedLocal()).i32const(~MMX_HELD).op(I32.and)
                .localSet(e.mmxTouchedLocal());
            return true;

        // --- packed and scalar float arithmetic ---
        case 'addps': case 'subps': case 'mulps': case 'divps':
        case 'addpd': case 'subpd': case 'mulpd': case 'divpd':
        case 'addss': case 'subss': case 'mulss': case 'divss':
        case 'addsd': case 'subsd': case 'mulsd': case 'divsd':
        {
            const base = /** @type {'add' | 'sub' | 'mul' | 'div'} */ (op.slice(0, 3));
            const double = op.endsWith('pd') || op.endsWith('sd');
            const scalar = op.endsWith('ss') || op.endsWith('sd');
            if (scalar)
            {
                scalarFloat(e, dst, src, double ? F64[base] : F32[base], double);
                return true;
            }
            const opcode = (double ? PACKED_F64 : PACKED_F32)[base];
            beginBinary(e, dst, src, scalar ? (double ? 8 : 4) : 0, double ? 8 : 4);
            b.simd(opcode);
            finishBinary(e, dst, scalar ? (double ? 8 : 4) : 0, double ? 8 : 4);
            return true;
        }
        case 'sqrtps': case 'sqrtpd': case 'sqrtss': case 'sqrtsd':
        {
            const double = op.endsWith('pd') || op.endsWith('sd');
            const scalar = op.endsWith('ss') || op.endsWith('sd');
            if (scalar)
            {
                scalarFloat(e, dst, src, double ? F64.sqrt : F32.sqrt, double, true);
                return true;
            }
            beginUnary(e, src, scalar ? (double ? 8 : 4) : 0, double ? 8 : 4);
            b.simd(double ? SIMD.f64x2Sqrt : SIMD.f32x4Sqrt);
            finishUnary(e, dst, scalar ? (double ? 8 : 4) : 0, double ? 8 : 4);
            return true;
        }
        case 'rsqrtps': case 'rsqrtss': case 'rcpps': case 'rcpss':
            beginUnary(e, src, op.endsWith('ss') ? 4 : 0, 4);
            // 1 / sqrt(x) and 1 / x, exactly.
            b.localSet(vecTemp2(e));
            b.f32const(1);
            b.simd(SIMD.f32x4Splat);
            b.localGet(vecTemp2(e));
            if (op.startsWith('rsqrt'))
            {
                b.simd(SIMD.f32x4Sqrt);
            }
            b.simd(SIMD.f32x4Div);
            finishUnary(e, dst, op.endsWith('ss') ? 4 : 0, 4);
            return true;
        case 'minps': case 'maxps': case 'minss': case 'maxss':
        case 'minpd': case 'maxpd': case 'minsd': case 'maxsd':
        {
            const double = op.endsWith('pd') || op.endsWith('sd');
            const scalar = op.endsWith('ss') || op.endsWith('sd');
            const min = op.startsWith('min');
            // (a < b) ? a : b for min, (a > b) ? a : b for max: the second
            // operand whenever the compare is false, NaN and zeros included.
            if (scalar)
            {
                scalarSelect(e, dst, src, double, min);
                return true;
            }
            beginBinary(e, dst, src, scalar ? (double ? 8 : 4) : 0);
            // stack: a b
            b.localSet(vecTemp(e));   // b
            b.localSet(vecTemp2(e));  // a
            b.localGet(vecTemp2(e)).localGet(vecTemp(e));
            b.localGet(vecTemp2(e)).localGet(vecTemp(e));
            b.simd(double
                ? (min ? SIMD.f64x2Lt : SIMD.f64x2Gt)
                : (min ? SIMD.f32x4Lt : SIMD.f32x4Gt));
            b.simd(SIMD.bitselect);
            finishBinary(e, dst, scalar ? (double ? 8 : 4) : 0);
            return true;
        }
        case 'andps': case 'andpd': case 'pand':
            bitwise(e, dst, src, isMm, SIMD.and);
            return true;
        case 'orps': case 'orpd': case 'por':
            bitwise(e, dst, src, isMm, SIMD.or);
            return true;
        case 'xorps': case 'xorpd': case 'pxor':
            bitwise(e, dst, src, isMm, SIMD.xor);
            return true;
        case 'andnps': case 'andnpd': case 'pandn':
            // ~dst & src: wasm's andnot is x & ~y, so the operands swap.
            if (isMm)
            {
                return andnotMm(e, dst, src);
            }
            readV(e, src, 16);
            readV(e, dst, 16);
            b.simd(SIMD.andnot);
            writeV(e, dst);
            return true;
        case 'cmpps': case 'cmppd': case 'cmpss': case 'cmpsd':
        {
            const double = op.endsWith('pd') || op.endsWith('sd');
            const scalar = op.endsWith('ss') || op.endsWith('sd');
            const predicate = /** @type {number} */ (imm.value) & 7;
            beginBinary(e, dst, src, scalar ? (double ? 8 : 4) : 0);
            compare(e, predicate, double);
            finishBinary(e, dst, scalar ? (double ? 8 : 4) : 0);
            return true;
        }
        case 'comiss': case 'ucomiss': case 'comisd': case 'ucomisd':
            comparison(e, dst, src, op.endsWith('sd'), flagsLive);
            return true;
        case 'shufps':
        {
            const s = /** @type {number} */ (imm.value);
            readV(e, dst, 16);
            readV(e, src, 16);
            shuffled(b, dwords(s & 3, s >> 2 & 3, 4 + (s >> 4 & 3), 4 + (s >> 6 & 3)));
            writeV(e, dst);
            return true;
        }
        case 'shufpd':
        {
            const s = /** @type {number} */ (imm.value);
            readV(e, dst, 16);
            readV(e, src, 16);
            const low = (s & 1) * 2, high = 4 + (s >> 1 & 1) * 2;
            shuffled(b, dwords(low, low + 1, high, high + 1));
            writeV(e, dst);
            return true;
        }
        case 'unpcklps': case 'unpckhps': case 'unpcklpd': case 'unpckhpd':
        {
            const high = op.startsWith('unpckh');
            const double = op.endsWith('pd');
            readV(e, dst, 16);
            readV(e, src, 16);
            if (double)
            {
                shuffled(b, high ? dwords(2, 3, 6, 7) : dwords(0, 1, 4, 5));
            }
            else
            {
                shuffled(b, high ? dwords(2, 6, 3, 7) : dwords(0, 4, 1, 5));
            }
            writeV(e, dst);
            return true;
        }
        case 'movmskps': case 'movmskpd':
            readV(e, src, 16);
            if (op === 'movmskpd')
            {
                // The two sign bits, as bits 0 and 1: move them into lanes 0 and 1.
                b.localTee(vecTemp(e)).localGet(vecTemp(e));
                shuffled(b, dwords(1, 3, 1, 3));
                b.simd(SIMD.i32x4Bitmask);
                b.i32const(3).op(I32.and);
            }
            else
            {
                b.simd(SIMD.i32x4Bitmask);
            }
            writeReg(e, /** @type {number} */ (dst.reg), 4, false);
            return true;

        // --- conversions ---
        case 'cvtsi2ss': case 'cvtsi2sd':
        {
            const double = op === 'cvtsi2sd';
            if (src.size === 8)
            {
                // A quadword rounds by MXCSR's rounding control, which wasm's
                // conversion does not read: nearest here, any other mode the
                // interpreter's.
                atState(e.context, b).loadAt('i32', e.layout.mxcsr).i32const(0x6000)
                    .op(I32.and);
                e.openGuard('rounded', EMPTY);
                e.exitBefore(e.current.eip, Exit.UNTRANSLATED, RARE);
                e.close();
            }
            prepareAddress(e, src);
            readV(e, dst, 16);
            readOp(e, src);
            if (src.size === 8)
            {
                b.op(double ? 0xb9 : 0xb4); // f64/f32.convert_i64_s
            }
            else
            {
                b.op(double ? F64.convertI32S : F32.convertI32S);
            }
            b.simd(double ? SIMD.f64x2ReplaceLane : SIMD.f32x4ReplaceLane).byte(0);
            writeV(e, dst);
            return true;
        }
        case 'cvttss2si': case 'cvtss2si': case 'cvttsd2si': case 'cvtsd2si':
        {
            const double = op.endsWith('sd2si');
            const truncate = op.startsWith('cvtt');
            prepareAddress(e, src);
            pushLow(e, src, double, true);
            b.localSet(double ? Local.d0 : Local.f0);
            if (!truncate)
            {
                roundByMxcsr(e, double ? Local.d0 : Local.f0, double ? F64_ROUND : F32_ROUND,
                    false);
            }
            if (dst.size === 8)
            {
                scalarToQuad(e, double);
                writeReg(e, /** @type {number} */ (dst.reg), 8, false);
                return true;
            }
            scalarToInt(e, double);
            writeReg(e, /** @type {number} */ (dst.reg), 4, false);
            return true;
        }
        case 'cvtdq2ps':
            beginUnary(e, src, 0);
            b.simd(SIMD.f32x4ConvertI32x4S);
            finishUnary(e, dst, 0);
            return true;
        case 'cvttps2dq': case 'cvtps2dq':
            beginUnary(e, src, 0);
            if (op === 'cvtps2dq')
            {
                b.localSet(vecTemp2(e));
                roundByMxcsr(e, vecTemp2(e), F32X4_ROUND, true);
                b.localGet(vecTemp2(e));
            }
            packedToInt(e);
            finishUnary(e, dst, 0);
            return true;
        case 'cvtps2pd':
            beginUnary(e, src, 0);
            b.simd(SIMD.f64x2PromoteLowF32x4);
            finishUnary(e, dst, 0);
            return true;
        case 'cvtpd2ps':
            beginUnary(e, src, 0);
            b.simd(SIMD.f32x4DemoteF64x2Zero);
            finishUnary(e, dst, 0);
            return true;
        case 'cvtss2sd': case 'cvtsd2ss':
            if (e.controls.length === e.blockDepth)
            {
                // The low lane converted into the destination's local, its vector's owed.
                const wide = op === 'cvtss2sd';
                const reg = /** @type {number} */ (dst.reg);
                pushLow(e, src, !wide);
                b.op(wide ? F64.promoteF32 : F32.demoteF64);
                oweOtherWidth(e, reg, wide);
                const low = e.lowLocal(reg, wide);
                b.localSet(low);
                oweLow(e, reg, low, wide, 'replace');
                return true;
            }
            if (op === 'cvtsd2ss')
            {
                readV(e, dst, 16);
                prepareAddress(e, src);
                readV(e, src, 8);
                b.simd(SIMD.f64x2ExtractLane).byte(0);
                b.op(F32.demoteF64);
                b.simd(SIMD.f32x4ReplaceLane).byte(0);
                writeV(e, dst);
                return true;
            }
            readV(e, dst, 16);
            prepareAddress(e, src);
            readV(e, src, 4);
            b.simd(SIMD.f32x4ExtractLane).byte(0);
            b.op(F64.promoteF32);
            b.simd(SIMD.f64x2ReplaceLane).byte(0);
            writeV(e, dst);
            return true;
        case 'cvtdq2pd':
            beginUnary(e, src, 0);
            b.simd(SIMD.f64x2ConvertLowI32x4S);
            finishUnary(e, dst, 0);
            return true;
        case 'cvttpd2dq': case 'cvtpd2dq':
            beginUnary(e, src, 0);
            b.localSet(vecTemp(e));
            if (op === 'cvtpd2dq')
            {
                roundByMxcsr(e, vecTemp(e), F64X2_ROUND, true);
            }
            // The bad lanes -- NaN or out of range -- as f64-wide masks, then
            // their low dwords brought into lanes 0 and 1 (zeros elsewhere).
            b.localGet(vecTemp(e)).localGet(vecTemp(e));
            b.simd(SIMD.f64x2Ne);
            b.localGet(vecTemp(e));
            b.f64const(2147483648);
            b.simd(SIMD.f64x2Splat);
            b.simd(SIMD.f64x2Ge);
            b.simd(SIMD.or);
            b.localGet(vecTemp(e));
            b.f64const(-2147483649);
            b.simd(SIMD.f64x2Splat);
            b.simd(SIMD.f64x2Le);
            b.simd(SIMD.or);
            b.v128const(ZERO);
            shuffled(b, dwords(0, 2, 4, 4));
            b.localSet(vecTemp2(e));
            b.i32const(-0x80000000);
            b.simd(SIMD.i32x4Splat);
            b.localGet(vecTemp(e));
            b.simd(SIMD.i32x4TruncSatF64x2SZero);
            b.localGet(vecTemp2(e));
            b.simd(SIMD.bitselect);
            finishUnary(e, dst, 0);
            return true;
        case 'cvtpi2ps': case 'cvtpi2pd':
        {
            const double = op === 'cvtpi2pd';
            readM(e, src);
            b.simd(SIMD.i64x2Splat);
            if (double)
            {
                b.simd(SIMD.f64x2ConvertLowI32x4S);
                writeV(e, dst);
                return true;
            }
            b.simd(SIMD.f32x4ConvertI32x4S);
            // The low two lanes from the conversion, the high two kept.
            readV(e, dst, 16);
            b.v128const(LANE0_64);
            b.simd(SIMD.bitselect);
            writeV(e, dst);
            return true;
        }
        case 'cvttps2pi': case 'cvtps2pi':
            prepareAddress(e, src);
            readV(e, src, 8);
            if (op === 'cvtps2pi')
            {
                b.localSet(vecTemp2(e));
                roundByMxcsr(e, vecTemp2(e), F32X4_ROUND, true);
                b.localGet(vecTemp2(e));
            }
            packedToInt(e);
            b.simd(SIMD.i64x2ExtractLane).byte(0);
            writeM(e, dst);
            return true;

        // --- packed integer ---
        case 'paddb': case 'paddw': case 'paddd': case 'paddq': case 'paddsb': case 'paddsw':
        case 'paddusb': case 'paddusw': case 'psubb': case 'psubw': case 'psubd': case 'psubq':
        case 'psubsb': case 'psubsw': case 'psubusb': case 'psubusw':
        case 'pcmpeqb': case 'pcmpeqw': case 'pcmpeqd':
        case 'pcmpgtb': case 'pcmpgtw': case 'pcmpgtd':
        case 'pmullw': case 'pminub': case 'pmaxub': case 'pminsw': case 'pmaxsw':
        case 'pavgb': case 'pavgw':
        case 'pmaddwd':
            beginPacked(e, dst, src, isMm);
            b.simd(PACKED[op]);
            finishPacked(e, dst, isMm);
            return true;
        case 'pmulhw': case 'pmulhuw':
            beginPacked(e, dst, src, isMm);
            // The high halves of the sixteen-bit products: widen, shift, narrow.
            b.localSet(vecTemp(e));
            b.localSet(vecTemp2(e));
            b.localGet(vecTemp2(e)).localGet(vecTemp(e));
            b.simd(op === 'pmulhw' ? SIMD.i32x4ExtmulLowI16x8S : SIMD.i32x4ExtmulLowI16x8U);
            b.i32const(16);
            b.simd(SIMD.i32x4ShrS);
            b.localGet(vecTemp2(e)).localGet(vecTemp(e));
            b.simd(op === 'pmulhw' ? SIMD.i32x4ExtmulHighI16x8S : SIMD.i32x4ExtmulHighI16x8U);
            b.i32const(16);
            b.simd(SIMD.i32x4ShrS);
            b.simd(SIMD.i16x8NarrowI32x4S);
            finishPacked(e, dst, isMm);
            return true;
        case 'pmuludq':
            beginPacked(e, dst, src, isMm);
            // Lanes 0 and 2 as unsigned dwords, multiplied to qwords.
            b.localSet(vecTemp(e));
            b.localSet(vecTemp2(e));
            b.localGet(vecTemp2(e)).localGet(vecTemp2(e));
            shuffled(b, dwords(0, 2, 0, 2));
            b.localGet(vecTemp(e)).localGet(vecTemp(e));
            shuffled(b, dwords(0, 2, 0, 2));
            b.simd(SIMD.i64x2ExtmulLowI32x4U);
            finishPacked(e, dst, isMm);
            return true;
        case 'psadbw':
            beginPacked(e, dst, src, isMm);
            // |a - b| per byte as max - min, summed per eight bytes.
            b.localSet(vecTemp(e));
            b.localSet(vecTemp2(e));
            b.localGet(vecTemp2(e)).localGet(vecTemp(e));
            b.simd(SIMD.i8x16MaxU);
            b.localGet(vecTemp2(e)).localGet(vecTemp(e));
            b.simd(SIMD.i8x16MinU);
            b.simd(SIMD.i8x16Sub);
            b.simd(SIMD.i16x8ExtaddPairwiseI8x16U);
            b.simd(SIMD.i32x4ExtaddPairwiseI16x8U);
            b.localSet(vecTemp(e));
            // Sum lanes 0+1 into lane 0 and 2+3 into lane 2, zeros in 1 and 3.
            b.localGet(vecTemp(e));
            b.localGet(vecTemp(e));
            b.v128const(ZERO);
            shuffled(b, dwords(1, 4, 3, 4));
            b.simd(SIMD.i32x4Add);
            b.v128const(EVEN_DWORDS);
            b.simd(SIMD.and);
            finishPacked(e, dst, isMm);
            return true;
        case 'punpcklbw': case 'punpcklwd': case 'punpckldq': case 'punpcklqdq':
        case 'punpckhbw': case 'punpckhwd': case 'punpckhdq': case 'punpckhqdq':
            beginPacked(e, dst, src, isMm);
            shuffled(b, unpackPattern(op, isMm));
            finishPacked(e, dst, isMm);
            return true;
        case 'packsswb': case 'packuswb': case 'packssdw':
            beginPacked(e, dst, src, isMm);
            if (isMm)
            {
                // Each MMX operand's four (or two) lanes sit in the low half;
                // the narrow of the two low halves interleaved is what MMX
                // gives: [a-lanes, b-lanes] = narrow(a, b) then compact.
                b.localSet(vecTemp(e));
                b.localSet(vecTemp2(e));
                b.localGet(vecTemp2(e)).localGet(vecTemp(e));
                b.simd(op === 'packsswb' ? SIMD.i8x16NarrowI16x8S
                    : op === 'packuswb' ? SIMD.i8x16NarrowI16x8U : SIMD.i16x8NarrowI32x4S);
                // a's lanes are bytes 0..3 (or words 0..1), b's at 8..11 (4..5):
                // compact them, shuffling the result against itself.
                b.localTee(vecTemp(e)).localGet(vecTemp(e));
                if (op === 'packssdw')
                {
                    shuffled(b, lowWords(0, 1, 4, 5));
                }
                else
                {
                    shuffled(b, BYTE_HALVES);
                }
            }
            else
            {
                b.simd(op === 'packsswb' ? SIMD.i8x16NarrowI16x8S
                    : op === 'packuswb' ? SIMD.i8x16NarrowI16x8U : SIMD.i16x8NarrowI32x4S);
            }
            finishPacked(e, dst, isMm);
            return true;
        case 'psllw': case 'pslld': case 'psllq': case 'psrlw': case 'psrld': case 'psrlq':
        case 'psraw': case 'psrad':
            return packedShift(e, instruction, isMm);
        case 'pslldq': case 'psrldq':
        {
            const n = Math.min(/** @type {number} */ (src.value), 16);
            readV(e, dst, 16);
            b.v128const(ZERO);
            for (let i = 0; i < 16; i++)
            {
                PATTERN[i] = op === 'pslldq' ? i < n ? 16 : i - n : i + n < 16 ? i + n : 16;
            }
            shuffled(b, PATTERN);
            writeV(e, dst);
            return true;
        }
        case 'pmovmskb':
            if (isMm)
            {
                readM(e, src);
                b.simd(SIMD.i64x2Splat);
                b.simd(SIMD.i8x16Bitmask);
                b.i32const(0xff).op(I32.and);
            }
            else
            {
                readV(e, src, 16);
                b.simd(SIMD.i8x16Bitmask);
            }
            writeReg(e, /** @type {number} */ (dst.reg), 4, false);
            return true;
        case 'pextrw':
        {
            if (dst.kind === 'mem')
            {
                // SSE4.1's form into memory (0F 3A 15).
                return emitExtension(e, instruction, flagsLive);
            }
            const lane = /** @type {number} */ (imm.value) & (isMm ? 3 : 7);
            if (isMm)
            {
                readM(e, src);
                b.simd(SIMD.i64x2Splat);
            }
            else
            {
                readV(e, src, 16);
            }
            b.simd(SIMD.i16x8ExtractLaneU).byte(lane);
            writeReg(e, /** @type {number} */ (dst.reg), 4, false);
            return true;
        }
        case 'pinsrw':
        {
            const lane = /** @type {number} */ (imm.value) & (isMm ? 3 : 7);
            prepareAddress(e, src);
            if (isMm)
            {
                readM(e, dst);
                b.simd(SIMD.i64x2Splat);
                readOp(e, src);
                b.simd(SIMD.i16x8ReplaceLane).byte(lane);
                b.simd(SIMD.i64x2ExtractLane).byte(0);
                writeM(e, dst);
                return true;
            }
            readV(e, dst, 16);
            readOp(e, src);
            b.simd(SIMD.i16x8ReplaceLane).byte(lane);
            writeV(e, dst);
            return true;
        }
        case 'pshufw':
        {
            const s = /** @type {number} */ (imm.value);
            readM(e, src);
            b.simd(SIMD.i64x2Splat);
            b.localSet(vecTemp(e));
            b.localGet(vecTemp(e)).localGet(vecTemp(e));
            shuffled(b, lowWords(s & 3, s >> 2 & 3, s >> 4 & 3, s >> 6 & 3));
            b.simd(SIMD.i64x2ExtractLane).byte(0);
            writeM(e, dst);
            return true;
        }
        case 'pshufd':
        {
            const s = /** @type {number} */ (imm.value);
            readV(e, src, 16);
            b.localSet(vecTemp(e));
            b.localGet(vecTemp(e)).localGet(vecTemp(e));
            shuffled(b, dwords(s & 3, s >> 2 & 3, s >> 4 & 3, s >> 6 & 3));
            writeV(e, dst);
            return true;
        }
        case 'pshuflw': case 'pshufhw':
        {
            const s = /** @type {number} */ (imm.value);
            const base = op === 'pshuflw' ? 0 : 4;
            readV(e, src, 16);
            b.localSet(vecTemp(e));
            b.localGet(vecTemp(e)).localGet(vecTemp(e));
            for (let i = 0; i < 4; i++)
            {
                pickLane(2, base + i, base + (s >> (i * 2) & 3));
                pickLane(2, 4 - base + i, 4 - base + i);
            }
            shuffled(b, PATTERN);
            writeV(e, dst);
            return true;
        }
        default:
            return emitExtension(e, instruction, flagsLive);
    }
}

/**
 * phaddw's and its kin's shuffle: the destination's pairs then the source's, the first element of
 * each, or with `odd` 1 the second.
 *
 * @param {number} size  an element's bytes @param {boolean} mm @param {number} odd
 */
function pairs(size, mm, odd){
    const lanes = (mm ? 8 : 16) / size;
    const second = mm ? 16 / size : lanes;
    for (let at = 0; at < 16 / size; at++)
    {
        pickLane(size, at, (at < lanes / 2 ? 2 * at : second + 2 * (at - lanes / 2)) % (32 / size)
            + odd);
    }
    return PATTERN;
}

/**
 * SSSE3, SSE4.1 and SSE4.2 (the three-byte maps): each the wasm SIMD the SDM's
 * operation comes to, as `ir-simd.js` models it. MMX's SSSE3 forms run in the
 * low lane, as every MMX form here does (`packedBinary`).
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 * @returns {boolean}
 */
function emitExtension(e, instruction, flagsLive){
    const { b } = e;
    const { op, operands } = instruction;
    const dst = operands[0], src = operands[1], imm = operands[2];
    const isMm = dst?.kind === 'mm' || src?.kind === 'mm';
    const t0 = vecTemp(e);
    const t1 = vecTemp2(e);
    const t2 = e.vecTempLocal(2);
    switch (op)
    {
        case 'pshufb':
            beginPacked(e, dst, src, isMm);
            // An index with its top bit set is a zero; wasm's swizzle gives one
            // for any index past 15. MMX's index takes its low three bits.
            b.v128const(PATTERN.fill(isMm ? 0x87 : 0x8f));
            b.simd(SIMD.and);
            b.simd(SIMD.swizzle);
            finishPacked(e, dst, isMm);
            return true;
        case 'phaddw': case 'phaddd': case 'phaddsw': case 'phsubw': case 'phsubd': case 'phsubsw':
        {
            const dword = op.endsWith('d');
            const size = dword ? 4 : 2;
            beginPacked(e, dst, src, isMm);
            {
                b.localSet(t1).localSet(t0);
                b.localGet(t0).localGet(t1);
                shuffled(b, pairs(size, isMm, 0));
                b.localGet(t0).localGet(t1);
                shuffled(b, pairs(size, isMm, 1));
                const subtract = op.startsWith('phsub');
                b.simd(dword ? (subtract ? SIMD.i32x4Sub : SIMD.i32x4Add)
                    : op.endsWith('sw') ? (subtract ? SIMD.i16x8SubSatS : SIMD.i16x8AddSatS)
                        : subtract ? SIMD.i16x8Sub : SIMD.i16x8Add);
            }
            finishPacked(e, dst, isMm);
            return true;
        }
        case 'pmaddubsw':
            beginPacked(e, dst, src, isMm);
            // Unsigned bytes of the destination by signed bytes of the source,
            // each pair of products summed with signed saturation.
            b.localSet(t1).localSet(t0);
            b.localGet(t0).v128const(EVEN_BYTES);
            b.simd(SIMD.and);
            b.localGet(t1).i32const(8);
            b.simd(SIMD.i16x8Shl);
            b.i32const(8);
            b.simd(SIMD.i16x8ShrS);
            b.simd(SIMD.i16x8Mul);
            b.localGet(t0).i32const(8);
            b.simd(SIMD.i16x8ShrU);
            b.localGet(t1).i32const(8);
            b.simd(SIMD.i16x8ShrS);
            b.simd(SIMD.i16x8Mul);
            b.simd(SIMD.i16x8AddSatS);
            finishPacked(e, dst, isMm);
            return true;
        case 'psignb': case 'psignw': case 'psignd':
        {
            const [neg, lt, eq] = op === 'psignb' ? [SIMD.i8x16Neg, SIMD.i8x16LtS, SIMD.i8x16Eq]
                : op === 'psignw' ? [SIMD.i16x8Neg, SIMD.i16x8LtS, SIMD.i16x8Eq]
                    : [SIMD.i32x4Neg, SIMD.i32x4LtS, SIMD.i32x4Eq];
            beginPacked(e, dst, src, isMm);
            b.localSet(t1).localSet(t0);
            // Negated where the source is negative, zero where it is zero.
            b.localGet(t0);
            b.simd(neg);
            b.localGet(t0);
            b.localGet(t1).v128const(ZERO);
            b.simd(lt);
            b.simd(SIMD.bitselect);
            b.localGet(t1).v128const(ZERO);
            b.simd(eq);
            b.simd(SIMD.andnot);
            finishPacked(e, dst, isMm);
            return true;
        }
        case 'pmulhrsw':
            beginPacked(e, dst, src, isMm);
            // (a * b + 0x4000) >> 15, which wasm saturates where the processor
            // does not: -32768 * -32768 is 0x8000 there, 0x7fff here.
            b.localSet(t1).localSet(t0);
            b.localGet(t0).localGet(t1);
            b.simd(SIMD.i16x8Q15mulrSatS);
            b.localGet(t0).v128const(LEAST_WORDS);
            b.simd(SIMD.i16x8Eq);
            b.localGet(t1).v128const(LEAST_WORDS);
            b.simd(SIMD.i16x8Eq);
            b.simd(SIMD.and);
            b.simd(SIMD.xor);
            finishPacked(e, dst, isMm);
            return true;
        case 'pabsb': case 'pabsw': case 'pabsd':
        {
            const opcode = op === 'pabsb' ? SIMD.i8x16Abs : op === 'pabsw' ? SIMD.i16x8Abs
                : SIMD.i32x4Abs;
            beginPacked(e, dst, src, isMm);
            b.localSet(t1);
            b.drop();
            b.localGet(t1);
            b.simd(opcode);
            finishPacked(e, dst, isMm);
            return true;
        }
        case 'palignr':
        {
            // The destination above the source, shifted right by the immediate's bytes.
            const shift = /** @type {number} */ (imm.value) & 0xff;
            const width = isMm ? 8 : 16;
            beginPacked(e, dst, src, isMm);
            b.localSet(t1).localSet(t0);
            b.localGet(t1).localGet(t0);
            for (let i = 0; i < 16; i++)
            {
                const at = i + shift;
                PATTERN[i] = at < width ? at : at < 2 * width ? 16 + at - width : 0;
            }
            shuffled(b, PATTERN);
            for (let i = 0; i < 16; i++)
            {
                PATTERN[i] = i + shift < 2 * width ? 0xff : 0;
            }
            b.v128const(PATTERN);
            b.simd(SIMD.and);
            finishPacked(e, dst, isMm);
            return true;
        }
        case 'pblendvb': case 'blendvps': case 'blendvpd':
            readV(e, src, 16);
            readV(e, dst, 16);
            readV(e, operands[2], 16);
            if (op === 'pblendvb')
            {
                b.v128const(ZERO);
                b.simd(SIMD.i8x16LtS);
            }
            else
            {
                b.i32const(op === 'blendvps' ? 31 : 63);
                b.simd(op === 'blendvps' ? SIMD.i32x4ShrS : SIMD.i64x2ShrS);
            }
            b.simd(SIMD.bitselect);
            writeV(e, dst);
            return true;
        case 'blendps': case 'blendpd': case 'pblendw':
        {
            const size = op === 'pblendw' ? 2 : op === 'blendpd' ? 8 : 4;
            const selector = /** @type {number} */ (imm.value);
            readV(e, dst, 16);
            readV(e, src, 16);
            for (let i = 0; i < 16 / size; i++)
            {
                pickLane(size, i, (selector >> i & 1) !== 0 ? 16 / size + i : i);
            }
            shuffled(b, PATTERN);
            writeV(e, dst);
            return true;
        }
        case 'ptest':
            readV(e, dst, 16);
            b.localSet(t0);
            readV(e, src, 16);
            b.localSet(t1);
            if (!flagsLive)
            {
                return true;
            }
            e.eagerWrite(CF | PF | AF | ZF | SF | OF);
            b.localGet(t0).localGet(t1);
            b.simd(SIMD.and);
            b.simd(SIMD.anyTrue);
            b.op(I32.eqz);
            e.orFlag(ZF);
            b.localGet(t1).localGet(t0);
            b.simd(SIMD.andnot);
            b.simd(SIMD.anyTrue);
            b.op(I32.eqz);
            e.orFlag(CF);
            return true;
        case 'pmovsxbw': case 'pmovsxbd': case 'pmovsxbq': case 'pmovsxwd': case 'pmovsxwq':
        case 'pmovsxdq': case 'pmovzxbw': case 'pmovzxbd': case 'pmovzxbq': case 'pmovzxwd':
        case 'pmovzxwq': case 'pmovzxdq':
        {
            const signed = op[4] === 's';
            const sizes = /** @type {Record<string, number>} */ ({ b: 1, w: 2, d: 4, q: 8 });
            const from = sizes[op[6]];
            const to = sizes[op[7]];
            beginV(e, dst);
            readV(e, src, (16 / to) * from);
            for (let width = from; width < to; width *= 2)
            {
                b.simd(width === 1
                    ? (signed ? SIMD.i16x8ExtendLowI8x16S : SIMD.i16x8ExtendLowI8x16U)
                    : width === 2 ? (signed ? SIMD.i32x4ExtendLowI16x8S
                        : SIMD.i32x4ExtendLowI16x8U)
                        : signed ? SIMD.i64x2ExtendLowI32x4S : SIMD.i64x2ExtendLowI32x4U);
            }
            finishV(e, dst);
            return true;
        }
        case 'pmuldq':
            beginPacked(e, dst, src, false);
            b.localSet(t1).localSet(t0);
            b.localGet(t0).localGet(t0);
            shuffled(b, dwords(0, 2, 0, 2));
            b.localGet(t1).localGet(t1);
            shuffled(b, dwords(0, 2, 0, 2));
            b.simd(SIMD.i64x2ExtmulLowI32x4S);
            finishPacked(e, dst, false);
            return true;
        case 'pcmpeqq': case 'pcmpgtq': case 'packusdw': case 'pminsb': case 'pminsd':
        case 'pminuw': case 'pminud': case 'pmaxsb': case 'pmaxsd': case 'pmaxuw': case 'pmaxud':
        case 'pmulld':
            beginPacked(e, dst, src, false);
            b.simd(PACKED[op]);
            finishPacked(e, dst, false);
            return true;
        case 'phminposuw':
            beginV(e, dst);
            // The least word by halving the vector against itself three
            // times; its index the first lane equal to it.
            readV(e, src, 16);
            b.localSet(t0);
            b.localGet(t0);
            for (let half = 4; half > 0; half >>= 1)
            {
                b.localTee(t1).localGet(t1).localGet(t1);
                for (let at = 0; at < 8; at++)
                {
                    pickLane(2, at, (at ^ half) & 2 * half - 1);
                }
                shuffled(b, PATTERN);
                b.simd(SIMD.i16x8MinU);
            }
            b.simd(SIMD.i16x8ExtractLaneU).byte(0);
            b.localSet(Local.t1);
            b.localGet(t0).localGet(Local.t1);
            b.simd(SIMD.i16x8Splat);
            b.simd(SIMD.i16x8Eq);
            b.simd(SIMD.i16x8Bitmask);
            b.op(0x68); // i32.ctz
            b.i32const(16).op(I32.shl).localGet(Local.t1).op(I32.or).localSet(Local.t1);
            b.v128const(ZERO).localGet(Local.t1);
            b.simd(SIMD.i32x4ReplaceLane).byte(0);
            finishV(e, dst);
            return true;
        case 'movntdqa':
            beginV(e, dst);
            readV(e, src, 16);
            finishV(e, dst);
            return true;
        case 'roundps': case 'roundpd': case 'roundss': case 'roundsd':
        {
            const double = op.endsWith('pd') || op.endsWith('sd');
            const scalar = op.endsWith('ss') || op.endsWith('sd');
            const how = /** @type {number} */ (imm.value);
            const ops = double ? F64X2_ROUND : F32X4_ROUND;
            readV(e, src, scalar ? (double ? 8 : 4) : 16);
            b.localSet(t2);
            if ((how & 4) !== 0)
            {
                roundByMxcsr(e, t2, ops, true);
            }
            else
            {
                b.localGet(t2);
                b.simd((how & 3) === 0 ? ops.nearest : (how & 3) === 1 ? ops.floor
                    : (how & 3) === 2 ? ops.ceil : ops.trunc);
                b.localSet(t2);
            }
            if (scalar)
            {
                // The low lane rounded, the rest the destination's.
                readV(e, dst, 16);
                b.localGet(t2);
                shuffled(b, double ? OVER_LOW_64 : OVER_LOW_32);
                writeV(e, dst);
                return true;
            }
            beginV(e, dst);
            b.localGet(t2);
            finishV(e, dst);
            return true;
        }
        case 'dpps': case 'dppd':
        {
            const double = op === 'dppd';
            const size = double ? 8 : 4;
            const how = /** @type {number} */ (imm.value);
            const lanes = 16 / size;
            beginV(e, dst);
            // The products the high bits pick, +0 elsewhere; each lane's sum its
            // own reduction, as the processor's: (p[i^1] + p[i]) + (p[i^3] +
            // p[i^2]) for single precision, p[i] + p[i^1] for double.
            readV(e, dst, 16);
            readV(e, src, 16);
            b.simd(double ? SIMD.f64x2Mul : SIMD.f32x4Mul);
            b.v128const(laneMask(how >> 4 & (lanes === 4 ? 0xf : 3), size));
            b.simd(SIMD.and);
            b.localSet(t0);
            if (double)
            {
                b.localGet(t0).localGet(t0).localGet(t0);
                shuffled(b, flippedLanes(8, 1));
                b.simd(SIMD.f64x2Add);
            }
            else
            {
                b.localGet(t0).localGet(t0);
                shuffled(b, flippedLanes(4, 1));
                b.localGet(t0);
                b.simd(SIMD.f32x4Add);
                b.localTee(t1).localGet(t1).localGet(t1);
                shuffled(b, flippedLanes(4, 2));
                b.simd(SIMD.f32x4Add);
            }
            b.v128const(laneMask(how & (lanes === 4 ? 0xf : 3), size));
            b.simd(SIMD.and);
            finishV(e, dst);
            return true;
        }
        case 'mpsadbw':
        {
            const how = /** @type {number} */ (imm.value);
            const from = (how >> 2 & 1) * 4;
            const block = (how & 3) * 4;
            beginV(e, dst);
            readV(e, dst, 16);
            b.localSet(t0);
            readV(e, src, 16);
            b.localSet(t1);
            for (let j = 0; j < 4; j++)
            {
                // |d[from + i + j] - s[block + j]| in eight words, as max - min,
                // summed over j.
                b.localGet(t0).localGet(t0);
                for (let i = 0; i < 16; i++)
                {
                    PATTERN[i] = i < 8 ? from + i + j : 0;
                }
                shuffled(b, PATTERN);
                b.simd(SIMD.i16x8ExtendLowI8x16U);
                b.localSet(t2);
                b.localGet(t2);
                // The source's byte in every word.
                b.localGet(t1).simd(SIMD.i8x16ExtractLaneU).byte(block + j).simd(SIMD.i16x8Splat);
                b.simd(SIMD.i16x8MaxU);
                b.localGet(t2);
                b.localGet(t1).simd(SIMD.i8x16ExtractLaneU).byte(block + j).simd(SIMD.i16x8Splat);
                b.simd(SIMD.i16x8MinU);
                b.simd(SIMD.i16x8Sub);
                if (j > 0)
                {
                    b.simd(SIMD.i16x8Add);
                }
            }
            finishV(e, dst);
            return true;
        }
        case 'pextrb': case 'pextrw': case 'pextrd': case 'extractps':
        {
            // pextrd of a quadword is pextrq, as pinsrd below is pinsrq.
            const size = op === 'pextrb' ? 1 : op === 'pextrw' ? 2
                : op === 'pextrd' ? dst.size : 4;
            const lane = /** @type {number} */ (imm.value) & (16 / size - 1);
            const extract = size === 1 ? SIMD.i8x16ExtractLaneU : size === 2
                ? SIMD.i16x8ExtractLaneU : size === 8 ? SIMD.i64x2ExtractLane
                    : SIMD.i32x4ExtractLane;
            if (dst.kind === 'reg')
            {
                readV(e, src, 16);
                b.simd(extract).byte(lane);
                writeReg(e, /** @type {number} */ (dst.reg), size === 8 ? 8 : 4, false);
                return true;
            }
            prepareAddress(e, dst, true);
            noteStore(e, size);
            b.localGet(Local.addr);
            readV(e, src, 16);
            b.simdMem(size === 1 ? SIMD.store8Lane : size === 2 ? SIMD.store16Lane
                : size === 8 ? SIMD.store64Lane : SIMD.store32Lane,
            vectorAt(e, 0, lane));
            return true;
        }
        case 'pinsrb': case 'pinsrd':
        {
            const size = op === 'pinsrb' ? 1 : src.size;
            const lane = /** @type {number} */ (imm.value) & (16 / size - 1);
            prepareAddress(e, src);
            readV(e, dst, 16);
            readOp(e, src);
            b.simd(size === 1 ? SIMD.i8x16ReplaceLane : size === 8 ? SIMD.i64x2ReplaceLane
                : SIMD.i32x4ReplaceLane).byte(lane);
            writeV(e, dst);
            return true;
        }
        case 'insertps':
        {
            const how = /** @type {number} */ (imm.value);
            readV(e, dst, 16);
            if (src.kind === 'mem')
            {
                prepareAddress(e, src);
                b.localGet(Local.addr).load('i32', ram(e));
            }
            else
            {
                readV(e, src, 16);
                b.simd(SIMD.i32x4ExtractLane).byte(how >> 6 & 3);
            }
            b.simd(SIMD.i32x4ReplaceLane).byte(how >> 4 & 3);
            if ((how & 0xf) !== 0)
            {
                b.v128const(laneMask(~how, 4));
                b.simd(SIMD.and);
            }
            writeV(e, dst);
            return true;
        }
        case 'pcmpestri': case 'pcmpestrm': case 'pcmpistri': case 'pcmpistrm':
            stringCompare(e, instruction, flagsLive);
            return true;
        default:
            return false;
    }
}

/**
 * The string compares (`pcmpestri` and the rest), as `ir-simd.js` models the
 * SDM's PCMPxSTRx: the immediate is known here, so its format, aggregation,
 * polarity and output are chosen now, and each comparison of elements is a
 * vector compare of an element spread over a vector against the other operand,
 * its bits gathered by a bitmask. Masks are of elements, low bit first, in i32
 * locals: the valid elements of each operand (t0, t1), IntRes1 then IntRes2
 * (t2).
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} flagsLive
 */
function stringCompare(e, instruction, flagsLive){
    const { b } = e;
    const { op, operands } = instruction;
    const dst = operands[0], src = operands[1], imm = operands[2];
    const how = /** @type {number} */ (imm.value);
    const words = (how & 1) !== 0;
    const signed = (how & 2) !== 0;
    const aggregation = how >> 2 & 3;
    const polarity = how >> 4 & 3;
    const n = words ? 8 : 16;
    const all = (1 << n) - 1;
    const left = vecTemp(e);
    const right = vecTemp2(e);
    const eq = words ? SIMD.i16x8Eq : SIMD.i8x16Eq;
    const bitmask = words ? SIMD.i16x8Bitmask : SIMD.i8x16Bitmask;
    readV(e, dst, 16);
    b.localSet(left);
    readV(e, src, 16);
    b.localSet(right);
    validElements(e, instruction, words, left, 0, Local.t0);
    validElements(e, instruction, words, right, 2, Local.t1);
    if (aggregation === 0)
    {
        // Equal any: b's element j equal to any valid element of a.
        b.i32const(0).localSet(Local.t2);
        for (let i = 0; i < n; i++)
        {
            // The mask of b's elements equal to a's element i.
            spreadElement(b, left, i, words);
            b.localGet(right).simd(eq).simd(bitmask);
            b.i32const(0);
            b.localGet(Local.t0).i32const(i).op(I32.shrU).i32const(1).op(I32.and); // a's bit i
            b.select();
            b.localGet(Local.t2).op(I32.or).localSet(Local.t2);
        }
        b.localGet(Local.t2).localGet(Local.t1).op(I32.and).localSet(Local.t2);
    }
    else if (aggregation === 1)
    {
        // Ranges: b's element j within any valid pair of a's, low <= b <= high.
        const [ge, le] = words ? (signed ? [SIMD.i16x8GeS, SIMD.i16x8LeS]
            : [SIMD.i16x8GeU, SIMD.i16x8LeU])
            : signed ? [SIMD.i8x16GeS, SIMD.i8x16LeS] : [SIMD.i8x16GeU, SIMD.i8x16LeU];
        b.i32const(0).localSet(Local.t2);
        for (let k = 0; k < n; k += 2)
        {
            b.localGet(right);
            spreadElement(b, left, k, words);
            b.simd(ge);
            b.localGet(right);
            spreadElement(b, left, k + 1, words);
            b.simd(le);
            b.simd(SIMD.and);
            b.simd(bitmask);
            b.i32const(0);
            b.localGet(Local.t0).i32const(k).op(I32.shrU).i32const(3).op(I32.and).i32const(3)
                .op(I32.eq);
            b.select();
            b.localGet(Local.t2).op(I32.or).localSet(Local.t2);
        }
        b.localGet(Local.t2).localGet(Local.t1).op(I32.and).localSet(Local.t2);
    }
    else if (aggregation === 2)
    {
        // Equal each: element j against element j, both invalid counting as equal.
        b.localGet(left).localGet(right);
        b.simd(eq);
        b.simd(bitmask);
        b.localGet(Local.t0).op(I32.and).localGet(Local.t1).op(I32.and);
        b.localGet(Local.t0).localGet(Local.t1).op(I32.or).i32const(all).op(I32.xor);
        b.op(I32.or).localSet(Local.t2);
    }
    else
    {
        // Equal ordered: a, from its start, found in b at element j: every valid
        // element i of a equal to b's j + i, an invalid one of a matching anything,
        // one of b past its end matching nothing.
        b.i32const(all).localSet(Local.t2);
        for (let i = 0; i < n; i++)
        {
            // The mask of b's elements equal to a's element i.
            spreadElement(b, left, i, words);
            b.localGet(right).simd(eq).simd(bitmask);
            b.localGet(Local.t1).op(I32.and);
            if (i > 0)
            {
                b.i32const(i).op(I32.shrU).i32const(all & ~((1 << (n - i)) - 1)).op(I32.or);
            }
            b.i32const(all);
            b.localGet(Local.t0).i32const(i).op(I32.shrU).i32const(1).op(I32.and); // a's bit i
            b.select();
            b.localGet(Local.t2).op(I32.and).localSet(Local.t2);
        }
    }
    if (polarity === 1)
    {
        b.localGet(Local.t2).i32const(all).op(I32.xor).localSet(Local.t2);
    }
    else if (polarity === 3)
    {
        b.localGet(Local.t2).localGet(Local.t1).op(I32.xor).localSet(Local.t2);
    }
    if (flagsLive)
    {
        // CF IntRes2 not zero, ZF b shorter than n, SF a shorter, OF IntRes2's bit 0,
        // before the output, whose writes may take the locals.
        e.eagerWrite(CF | PF | AF | ZF | SF | OF);
        b.localGet(Local.t2).i32const(0).op(I32.ne);
        e.orFlag(CF);
        b.localGet(Local.t1).i32const(all).op(I32.ne);
        e.orFlag(ZF);
        b.localGet(Local.t0).i32const(all).op(I32.ne);
        e.orFlag(SF);
        b.localGet(Local.t2).i32const(1).op(I32.and);
        e.orFlag(OF);
    }
    if (op.endsWith('i'))
    {
        // The index of the least significant bit set, or the most's; n for none.
        b.i32const(n);
        if ((how & 0x40) !== 0)
        {
            b.i32const(31).localGet(Local.t2).op(0x67).op(I32.sub); // i32.clz
        }
        else
        {
            b.localGet(Local.t2).op(0x68); // i32.ctz
        }
        b.localGet(Local.t2).op(I32.eqz);
        b.select();
        writeReg(e, 1, 4, false);
    }
    else if ((how & 0x40) !== 0)
    {
        // A mask of elements: each bit spread over its element.
        b.localGet(Local.t2);
        b.simd(SIMD.i16x8Splat);
        if (!words)
        {
            // Bytes 0..7 from the low byte of the mask, 8..15 from the high one.
            b.localTee(left).localGet(left);
            for (let at = 0; at < 16; at++)
            {
                PATTERN[at] = at < 8 ? 0 : 1;
            }
            shuffled(b, PATTERN);
        }
        b.v128const(elementBits(words));
        b.simd(SIMD.and);
        b.v128const(elementBits(words));
        b.simd(words ? SIMD.i16x8Eq : SIMD.i8x16Eq);
        b.localSet(e.xmmLocal(0, true));
    }
    else
    {
        b.v128const(ZERO).localGet(Local.t2);
        b.simd(SIMD.i32x4ReplaceLane).byte(0);
        b.localSet(e.xmmLocal(0, true));
    }
}

/** Element i of the vector in a local in every lane of one. @param {import('../wasm/encoder.js').Body} b
 * @param {number} vector @param {number} i @param {boolean} words  elements of two bytes */
function spreadElement(b, vector, i, words){
    b.localGet(vector).localGet(vector);
    for (let at = 0; at < 16; at++)
    {
        PATTERN[at] = words ? 2 * i + (at & 1) : i;
    }
    shuffled(b, PATTERN);
}

/** In each element the bit of its own place. @param {boolean} words */
function elementBits(words){
    for (let at = 0; at < 16; at++)
    {
        PATTERN[at] = !words ? 1 << (at & 7) : (at & 1) === 0 ? 1 << (at >> 1) : 0;
    }
    return PATTERN;
}

/**
 * An operand's valid elements, as a mask, into `into`.
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} words  as `stringCompare`'s
 * @param {number} vector @param {number} length  the register of its explicit length
 * @param {number} into
 */
function validElements(e, instruction, words, vector, length, into){
    const { b } = e;
    const n = words ? 8 : 16;
    if (instruction.op.startsWith('pcmpe'))
    {
        // |length| saturated to the element count: |INT_MIN| is past any count.
        // In long mode the register is a quadword: its dword, or with REX.W
        // the whole of it held to a dword's range, which saturates alike.
        const reg = registerLocal(e, length);
        if (e.width.bits === 64)
        {
            if (((instruction.prefixes.rex ?? 0) & 8) !== 0)
            {
                b.localGet(reg).i64const(-(2n ** 31n)).localGet(reg).i64const(-(2n ** 31n))
                    .op(I64.gtS).select();
                b.localTee(LONG_WIDE).i64const(2n ** 31n - 1n).localGet(LONG_WIDE)
                    .i64const(2n ** 31n - 1n).op(I64.ltS).select();
            }
            else
            {
                b.localGet(reg);
            }
            b.op(I64.wrap).localSet(into);
        }
        else
        {
            b.localGet(reg).localSet(into);
        }
        b.localGet(into).localGet(into).i32const(31).op(I32.shrS).op(I32.xor)
            .localGet(into).i32const(31).op(I32.shrS).op(I32.sub).localSet(into);
        b.localGet(into).i32const(n).localGet(into).i32const(n).op(0x4d) // i32.le_u
            .select();
        b.localSet(into);
        b.i32const(1).localGet(into).op(I32.shl).i32const(1).op(I32.sub).localSet(into);
        return;
    }
    // The elements below the first null: the lowest bit of the nulls' mask, or
    // of n past them, less one.
    b.localGet(vector).v128const(ZERO);
    b.simd(words ? SIMD.i16x8Eq : SIMD.i8x16Eq);
    b.simd(words ? SIMD.i16x8Bitmask : SIMD.i8x16Bitmask);
    b.i32const(1 << n).op(I32.or).localTee(into);
    b.i32const(0).localGet(into).op(I32.sub).op(I32.and).i32const(1).op(I32.sub)
        .localSet(into);
}

// --- operand access ---

const STORED = Object.freeze({ store: true }), READ = Object.freeze({ store: false });
/** The SSE instructions whose 16-byte memory operand need not be aligned. */
const UNALIGNED = new Set(['movups', 'movupd', 'movdqu', 'lddqu', 'pcmpestri', 'pcmpestrm',
    'pcmpistri', 'pcmpistrm']);

/**
 * Computes a memory operand's address into `addr` (`prepare`, long mode's
 * window included); nothing for a register.
 * `store` when the operand is only written and `noteStore` follows at once:
 * the page test then covers code too, one test rather than two.
 *
 * @param {E} e @param {Operand} operand @param {boolean} [store]
 * @param {boolean} [through]  every access by `accessAddress` (`prepare`)
 */
function prepareAddress(e, operand, store = false, through = false){
    prepare(e, operand, through ? store ? STORE_ONLY : THROUGH
        : store ? STORED : READ);
    if (operand.kind === 'mem' && operand.size === 16 && e.width.bits === 64
        && !UNALIGNED.has(e.current.op))
    {
        // Long mode's reference is the processor's: a legacy SSE instruction's
        // 16-byte operand misaligned is #GP (the 32-bit emitter lets it through).
        e.b.localGet(Local.addr).i32const(15).op(I32.and);
        e.openGuard('misaligned', EMPTY);
        e.exitBefore(e.current.eip, Exit.FAULT, 13);
        e.close();
    }
}

/**
 * Pushes an xmm operand as a v128: the register's local, or `width` bytes
 * from memory zero-extended (16 for the whole register).
 *
 * @param {E} e @param {Operand} operand @param {number} width
 */
function readV(e, operand, width){
    const { b } = e;
    if (operand.kind === 'xmm')
    {
        b.localGet(e.xmmLocal(/** @type {number} */ (operand.reg)));
        return;
    }
    if (operand.kind === 'mm')
    {
        readM(e, operand);
        b.simd(SIMD.i64x2Splat);
        return;
    }
    prepareAddress(e, operand);
    // `addr` whole: an x64 host's vector load adds an offset to the memory's base in an
    // instruction of its own.
    b.localGet(Local.addr);
    if (width === 16)
    {
        b.simdMem(SIMD.load, vectorAt(e, 4));
    }
    else if (width === 8)
    {
        b.simdMem(SIMD.load64Zero, vectorAt(e, 3));
    }
    else if (width === 2)
    {
        // A word into a zero vector's first lane (pmovsxbq's and pmovzxbq's source).
        b.v128const(ZERO);
        b.simdMem(SIMD.load16Lane, vectorAt(e, 1, 0));
    }
    else
    {
        b.simdMem(SIMD.load32Zero, vectorAt(e, 2));
    }
}

/**
 * Before a v128 is pushed that `finishV` writes to an xmm operand: to memory, `width` bytes of
 * it, its address first.
 *
 * @param {E} e @param {Operand} operand @param {number} [width]
 */
function beginV(e, operand, width = 16){
    if (operand.kind === 'xmm')
    {
        return;
    }
    prepareAddress(e, operand, true);
    noteStore(e, width);
    e.b.localGet(Local.addr);
}

/**
 * Writes the v128 pushed since `beginV`.
 *
 * @param {E} e @param {Operand} operand @param {number} [width]
 */
function finishV(e, operand, width = 16){
    const { b } = e;
    if (operand.kind === 'xmm')
    {
        b.localSet(e.xmmLocal(/** @type {number} */ (operand.reg), true));
    }
    else if (width === 16)
    {
        b.simdMem(SIMD.store, vectorAt(e, 4));
    }
    else if (width === 8)
    {
        b.simdMem(SIMD.store64Lane, vectorAt(e, 3, 0));
    }
    else
    {
        b.simdMem(SIMD.store32Lane, vectorAt(e, 2, 0));
    }
}

/** Writes the v128 on the stack to an xmm operand. @param {E} e @param {Operand} operand */
function writeV(e, operand){
    if (operand.kind !== 'xmm')
    {
        e.b.localSet(vecTemp(e));
        beginV(e, operand);
        e.b.localGet(vecTemp(e));
    }
    finishV(e, operand);
}

/** Pushes an MMX operand as an i64. @param {E} e @param {Operand} operand */
function readM(e, operand){
    const { b } = e;
    if (operand.kind === 'mm')
    {
        b.localGet(e.mmLocal(/** @type {number} */ (operand.reg)));
        return;
    }
    prepareAddress(e, operand);
    b.localGet(Local.addr).load('i64', ram(e));
}

/** Before an i64 is pushed that `finishM` writes to an MMX operand. @param {E} e @param {Operand} operand */
function beginM(e, operand){
    if (operand.kind === 'mm')
    {
        // Written from here on: what is pushed reads the register as it was.
        e.mmLocal(/** @type {number} */ (operand.reg), true);
        return;
    }
    prepareAddress(e, operand, true);
    noteStore(e, 8);
    e.b.localGet(Local.addr);
}

/** Writes the i64 pushed since `beginM`. @param {E} e @param {Operand} operand */
function finishM(e, operand){
    const { b } = e;
    if (operand.kind !== 'mm')
    {
        b.store('i64', ram(e));
        return;
    }
    const physical = /** @type {number} */ (operand.reg);
    const mm = e.mmLocal(physical, true);
    b.localSet(mm);
    // Which registers this run wrote, for the exit (`MMX_WRITTEN_SHIFT`).
    b.localGet(e.mmxTouchedLocal()).i32const(1 << MMX_WRITTEN_SHIFT + physical).op(I32.or)
        .localSet(e.mmxTouchedLocal());
    // The register's x87 view follows its MMX view, so the two agree where
    // they meet again later in the region (see `x87FromMmx`).
    x87FromMmx(e, physical, mm);
}

/** Writes the i64 on the stack to an MMX operand. @param {E} e @param {Operand} operand */
function writeM(e, operand){
    if (operand.kind !== 'mm')
    {
        e.b.localSet(Local.t64);
        beginM(e, operand);
        e.b.localGet(Local.t64);
    }
    finishM(e, operand);
}

/**
 * An MMX instruction ran: the region's exit puts the x87 stack in the MMX
 * state, the top at zero and every register held. Both bits, and not a set
 * of the hold alone: an `emms` later in the run releases the hold, and the
 * top is then still the zero this instruction put there.
 *
 * @param {E} e
 */
function markMmx(e){
    e.b.localGet(e.mmxTouchedLocal()).i32const(MMX_HELD | MMX_TOP).op(I32.or)
        .localSet(e.mmxTouchedLocal());
}

/** A v128 scratch local. @param {E} e */
const vecTemp = e=>e.vecTempLocal(0);
/** A second one. @param {E} e */
const vecTemp2 = e=>e.vecTempLocal(1);

/** @param {import('../wasm/encoder.js').Body} b @param {number} local @param {number} opcode
 * @param {boolean} vector */
function roundLocal(b, local, opcode, vector){
    b.localGet(local);
    vector ? b.simd(opcode) : b.op(opcode);
    b.localSet(local);
}

/**
 * Rounds the value held in a local by the SSE control word's rounding
 * control: nearest, down, up or toward zero. The conversions that round
 * (the ones without the extra t) read it at run time, as the processor
 * does; a program that sets the mode with `ldmxcsr` gets the mode.
 *
 * @param {E} e @param {number} local
 * @param {{ nearest: number, floor: number, ceil: number, trunc: number }} ops
 * @param {boolean} vector  the ops are v128 ones
 */
function roundByMxcsr(e, local, ops, vector){
    const { b } = e;
    // The mode in `count`, a local no conversion holds anything in.
    atState(e.context, b).loadAt('i32', e.layout.mxcsr).i32const(13).op(I32.shrU)
        .i32const(3).op(I32.and).localSet(Local.count);
    b.localGet(Local.count).op(I32.eqz);
    e.openIf('nearest', EMPTY);
    roundLocal(b, local, ops.nearest, vector);
    b.op(0x05);
    b.localGet(Local.count).i32const(1).op(I32.eq);
    e.openIf('down', EMPTY);
    roundLocal(b, local, ops.floor, vector);
    b.op(0x05);
    b.localGet(Local.count).i32const(2).op(I32.eq);
    e.openIf('up', EMPTY);
    roundLocal(b, local, ops.ceil, vector);
    b.op(0x05);
    roundLocal(b, local, ops.trunc, vector);
    e.close();
    e.close();
    e.close();
}

const F32_ROUND = { nearest: F32.nearest, floor: F32.floor, ceil: F32.ceil, trunc: F32.trunc };
const F64_ROUND = { nearest: F64.nearest, floor: F64.floor, ceil: F64.ceil, trunc: F64.trunc };
const F32X4_ROUND = {
    nearest: SIMD.f32x4Nearest, floor: SIMD.f32x4Floor, ceil: SIMD.f32x4Ceil,
    trunc: SIMD.f32x4Trunc,
};
const F64X2_ROUND = {
    nearest: SIMD.f64x2Nearest, floor: SIMD.f64x2Floor, ceil: SIMD.f64x2Ceil,
    trunc: SIMD.f64x2Trunc,
};

// --- forms ---

/**
 * Pushes the low lane of an xmm operand, or the float of a scalar form's memory
 * operand, as an f32 or an f64. `again`: the operand was read before in this
 * instruction, its address left in `addr` and its page tested.
 *
 * @param {E} e @param {Operand} operand @param {boolean} double @param {boolean} [again]
 */
function pushLow(e, operand, double, again = false){
    const { b } = e;
    if (operand.kind === 'xmm')
    {
        const low = e.lows.get(/** @type {number} */ (operand.reg));
        if (low !== undefined && low.double === double)
        {
            b.localGet(low.local);
            return;
        }
        b.localGet(e.xmmLocal(/** @type {number} */ (operand.reg)));
        b.simd(double ? SIMD.f64x2ExtractLane : SIMD.f32x4ExtractLane).byte(0);
        if (e.controls.length === e.blockDepth)
        {
            // Taken out once: the block's later scalar reads have it.
            const local = e.lowLocal(/** @type {number} */ (operand.reg), double);
            b.localTee(local);
            setLow(e, operand, local, double);
        }
        return;
    }
    if (!again)
    {
        prepareAddress(e, operand, false, true);
    }
    b.load(double ? 'f64' : 'f32', ramAt(accessAddress(e, operand)));
}

/**
 * Whether a scalar load leaves its value in the low lane's local alone and owes
 * the vector, zeroed (`pendingLows`), rather than loading the vector: on a host
 * whose default NaN is positive, an arm64 one. On x64 the vector load is the
 * one `movss` that clears the other lanes, where the zeroed vector put back
 * costs a zeroing and an insert at the block's end: owed there, cork-bench
 * game-sse took 1.4 % more machine instructions an iteration and fmath-sse
 * 1.7 % fewer.
 *
 * @param {E} e
 */
const owesLoads = e=>e.context.features.armHost ?? !e.context.features.defaultNaNNegative;

/**
 * The scalar form of a float arithmetic instruction (`addss` to `divsd`,
 * `sqrtss`, `sqrtsd`): the low lane in wasm's own f32 or f64 arithmetic, put
 * back over dst, whose other lanes stay as they were. The vector form with that
 * lane shuffled into dst made one `mulss` fourteen arm64 instructions around the
 * multiply (the default NaN's fix-up, a register copy and four lane moves), six
 * this way; on x64 it was the multiply and a blend each time, where the lane
 * held in a local (`lows`) is the multiply alone and one insert at the block's
 * end (cork-bench under valgrind, V8 14.6: fmath-sse 7.4 % fewer machine
 * instructions an iteration; game-sse, whose blocks are short, 0.1 % more).
 *
 * @param {E} e @param {Operand} dst @param {Operand} src
 * @param {number} opcode  the f32 or f64 operation
 * @param {boolean} double @param {boolean} [unaryForm]  sqrt: of src alone
 */
function scalarFloat(e, dst, src, opcode, double, unaryForm = false){
    const { b } = e;
    const reg = /** @type {number} */ (dst.reg);
    if (e.controls.length === e.blockDepth)
    {
        // The vector's lane left owed (`pendingLows`): the next scalar form
        // reads the local, and the lane is put back once, where needed.
        oweOtherWidth(e, reg, double);
        if (!unaryForm)
        {
            pushLow(e, dst, double);
        }
        pushLow(e, src, double);
        b.op(opcode);
        if (!e.context.features.defaultNaNNegative)
        {
            scalarDefaultNaN(e, unaryForm ? null : dst, src, double);
        }
        const low = e.lowLocal(reg, double);
        b.localSet(low);
        oweLow(e, reg, low, double, 'replace');
        return;
    }
    b.localGet(e.xmmLocal(reg));
    if (!unaryForm)
    {
        pushLow(e, dst, double);
    }
    pushLow(e, src, double);
    b.op(opcode);
    if (!e.context.features.defaultNaNNegative)
    {
        scalarDefaultNaN(e, unaryForm ? null : dst, src, double);
    }
    const low = e.lowLocal(/** @type {number} */ (dst.reg), double);
    b.localTee(low);
    b.simd(double ? SIMD.f64x2ReplaceLane : SIMD.f32x4ReplaceLane).byte(0);
    writeV(e, dst);
    setLow(e, dst, low, double);
}

/** The forms that work on an owed low lane (`pendingLows`) as it is. */
const OWING = new Set(['addss', 'subss', 'mulss', 'divss', 'addsd', 'subsd', 'mulsd', 'divsd',
    'sqrtss', 'sqrtsd', 'movss', 'movsd', 'comiss', 'ucomiss', 'comisd', 'ucomisd',
    'cvtss2sd', 'cvtsd2ss', 'cvttss2si', 'cvtss2si', 'cvttsd2si', 'cvtsd2si']);

/** The whole-register moves, which hand an owed lane on between registers. */
const MOVES = new Set(['movaps', 'movups', 'movapd', 'movupd', 'movdqa', 'movdqu']);

/**
 * Whether a form works on its registers' owed low lanes as they are.
 *
 * @param {Instruction} instruction
 */
function owes({ op, operands }){
    return OWING.has(op)
        || MOVES.has(op) && operands[0].kind === 'xmm' && operands[1].kind === 'xmm';
}

/**
 * Puts back a register's owed lane of the other width, before a form of
 * this width holds its low lane in a local of its own.
 *
 * @param {E} e @param {number} reg @param {boolean} double
 */
function oweOtherWidth(e, reg, double){
    const low = e.lows.get(reg);
    if (low !== undefined && low.double !== double)
    {
        e.settleLow(reg, true);
        e.lows.delete(reg);
    }
}

/** By a local's number twice, and one for a double: what `lows` says of a lane it holds. Read
 * and never written, so one for each is made once a thread. @type {{ local: number,
 *     double: boolean }[]} */
const LANES = [];
/** @param {number} local @param {boolean} double */
const laneIn = (local, double)=>(LANES[2 * local + (double ? 1 : 0)]
    ??= Object.freeze({ local, double }));

/**
 * Notes that `local` alone holds the register's low lane (`pendingLows`),
 * its vector's lane owed: `zero`, all the other lanes are zero, else they
 * stay as the vector has them (a lane still owed as zero stays so).
 *
 * @param {E} e @param {number} reg @param {number} local @param {boolean} double
 * @param {'replace' | 'zero'} how
 */
function oweLow(e, reg, local, double, how){
    e.lows.set(reg, laneIn(local, double));
    e.xmmWritten.add(reg);
    e.pendingLows.set(reg, how === 'zero' || e.pendingLows.get(reg) === 'zero' ? 'zero' : how);
}

/**
 * A whole-register copy from a register whose low lane a local holds
 * (`lows`): the vector as it stands and that local both copied, so the
 * copy owes what the source owes, and neither is put back for it.
 *
 * @param {E} e @param {number} to @param {number} from
 */
function copyHeld(e, to, from){
    const { b } = e;
    const held = /** @type {{ local: number, double: boolean }} */ (e.lows.get(from));
    const owed = e.pendingLows.get(from);
    e.pendingLows.delete(to);
    e.lows.delete(to);
    b.localGet(/** @type {number} */ (e.xmmLocals.get(from)))
        .localSet(/** @type {number} */ (e.xmmLocals.get(to)));
    const low = e.lowLocal(to, held.double);
    b.localGet(held.local).localSet(low);
    e.xmmWritten.add(to);
    e.lows.set(to, laneIn(low, held.double));
    if (owed !== undefined)
    {
        e.pendingLows.set(to, owed);
    }
}

/**
 * Notes that `local` holds dst's low lane as the vector does, for the next
 * scalar form's read (`lows`): where the write is the block's own straight
 * line, which every later read in the block comes after.
 *
 * @param {E} e @param {Operand} dst @param {number} local @param {boolean} double
 */
function setLow(e, dst, local, double){
    if (e.controls.length === e.blockDepth)
    {
        e.lows.set(/** @type {number} */ (dst.reg), laneIn(local, double));
    }
}

/**
 * `minss` to `maxsd`: the low lane of dst the lesser (`min`) or the greater
 * of its own and src's, as a compare and a select -- src's whenever the
 * compare is false, a NaN or two zeros included -- put back over dst.
 *
 * @param {E} e @param {Operand} dst @param {Operand} src @param {boolean} double
 * @param {boolean} min
 */
function scalarSelect(e, dst, src, double, min){
    const { b } = e;
    const a = double ? Local.d0 : Local.f0, c = double ? Local.d1 : Local.f1;
    b.localGet(e.xmmLocal(/** @type {number} */ (dst.reg)));
    pushLow(e, dst, double);
    b.localTee(a);
    pushLow(e, src, double);
    b.localTee(c);
    b.localGet(a).localGet(c)
        .op(double ? (min ? F64.lt : F64.gt) : (min ? F32.lt : F32.gt))
        .select();
    b.simd(double ? SIMD.f64x2ReplaceLane : SIMD.f32x4ReplaceLane).byte(0);
    writeV(e, dst);
}

/**
 * The scalar result on the stack, a NaN while no operand was, made the
 * processor's default NaN, sign set, as `defaultNaN` does a lane: on a host
 * whose NaN is fixed up (`exactNaN`), as the packed forms are. The common
 * path is the result compared with itself; the operands are read again only
 * when that finds a NaN.
 *
 * @param {E} e @param {Operand | null} dst  read by the form too, where it is no unary one
 * @param {Operand} src @param {boolean} double
 */
function scalarDefaultNaN(e, dst, src, double){
    const { b } = e;
    const result = double ? Local.d0 : Local.f0;
    const eq = double ? F64.eq : F32.eq, ne = double ? F64.ne : F32.ne;
    b.localSet(result);
    b.localGet(result).localGet(result).op(ne);
    e.openGuard('nan', EMPTY);
    if (dst !== null)
    {
        pushLow(e, dst, double, true);
        pushLow(e, dst, double, true);
        b.op(eq);
    }
    pushLow(e, src, double, true);
    pushLow(e, src, double, true);
    b.op(eq);
    if (dst !== null)
    {
        b.op(I32.and);
    }
    e.openIf('invalid', EMPTY);
    if (double)
    {
        b.i64const(0xfff8000000000000n).op(F64.reinterpretI64);
    }
    else
    {
        b.i32const(0xffc00000 | 0).op(F32.reinterpretI32);
    }
    b.localSet(result);
    e.close();
    e.close();
    b.localGet(result);
}

/** Whether a form's float result is fixed up (`defaultNaN`). @param {E} e @param {number} floatWidth */
const fixesNaN = (e, floatWidth)=>floatWidth !== 0 && !e.context.features.defaultNaNNegative;

/** The low `scalar` bytes of the result on the stack merged into dst, and written; all of it
 * where `scalar` is 0. @param {E} e @param {Operand} dst @param {number} scalar  0, 4 or 8 */
function writeMerged(e, dst, scalar){
    if (scalar)
    {
        readV(e, dst, 16);
        shuffled(e.b, scalar === 4 ? LOW_LANE_32 : LOW_LANE_64);
    }
    writeV(e, dst);
}

/**
 * dst = op(dst, src) on v128, the operation what is emitted between this and `finishBinary`.
 *
 * @param {E} e @param {Operand} dst @param {Operand} src
 * @param {number} scalar  0, or the bytes of a scalar form's lane, 4 or 8
 * @param {number} [floatWidth]  4 or 8 where a NaN it makes is fixed up
 */
function beginBinary(e, dst, src, scalar, floatWidth = 0){
    const { b } = e;
    readV(e, dst, 16);
    readV(e, src, scalar || 16);
    if (fixesNaN(e, floatWidth))
    {
        b.localSet(vecTemp2(e));
        b.localTee(vecTemp(e));
        b.localGet(vecTemp2(e));
    }
}

/** @param {E} e @param {Operand} dst @param {number} scalar @param {number} [floatWidth] */
function finishBinary(e, dst, scalar, floatWidth = 0){
    if (fixesNaN(e, floatWidth))
    {
        defaultNaN(e, floatWidth === 8, 2);
    }
    writeMerged(e, dst, scalar);
}

/**
 * dst = op(src) on v128, as `beginBinary`.
 *
 * @param {E} e @param {Operand} src @param {number} scalar @param {number} [floatWidth]
 */
function beginUnary(e, src, scalar, floatWidth = 0){
    readV(e, src, scalar || 16);
    if (fixesNaN(e, floatWidth))
    {
        e.b.localTee(vecTemp(e));
    }
}

/** @param {E} e @param {Operand} dst @param {number} scalar @param {number} [floatWidth] */
function finishUnary(e, dst, scalar, floatWidth = 0){
    if (fixesNaN(e, floatWidth))
    {
        defaultNaN(e, floatWidth === 8, 1);
    }
    writeMerged(e, dst, scalar);
}

/**
 * The result on the stack, with every lane that is a NaN while no input
 * lane was (an invalid operation: 0/0, inf - inf, sqrt of a negative)
 * replaced by the processor's default NaN, whose sign is set. Emitted only
 * on a host whose own default NaN is positive; an x86 host leaves the bits
 * the instruction leaves. A NaN input propagates as the engine propagates
 * it, which is the input's own bits quieted, as on the processor.
 *
 * @param {E} e @param {boolean} double @param {1 | 2} inputs  in vecTemp (and vecTemp2)
 */
function defaultNaN(e, double, inputs){
    const { b } = e;
    const result = e.vecTempLocal(2);
    const eq = double ? SIMD.f64x2Eq : SIMD.f32x4Eq;
    b.localSet(result);
    b.v128const(double ? DEFAULT_NAN_64 : DEFAULT_NAN_32);
    b.localGet(result);
    b.localGet(result).localGet(result).simd(double ? SIMD.f64x2Ne : SIMD.f32x4Ne);
    b.localGet(vecTemp(e)).localGet(vecTemp(e)).simd(eq).simd(SIMD.and);
    if (inputs === 2)
    {
        b.localGet(vecTemp2(e)).localGet(vecTemp2(e)).simd(eq).simd(SIMD.and);
    }
    b.simd(SIMD.bitselect);
}

/**
 * A bitwise operation on xmm or mm operands.
 *
 * @param {E} e @param {Operand} dst @param {Operand} src @param {boolean} mm @param {number} opcode
 */
function bitwise(e, dst, src, mm, opcode){
    const { b } = e;
    if (mm)
    {
        beginM(e, dst);
        readM(e, dst);
        readM(e, src);
        b.op(opcode === SIMD.and ? 0x83 : opcode === SIMD.or ? 0x84 : 0x85);
        finishM(e, dst);
        return;
    }
    readV(e, dst, 16);
    readV(e, src, 16);
    b.simd(opcode);
    writeV(e, dst);
}

/** pandn on mm: ~dst & src. @param {E} e @param {Operand} dst @param {Operand} src */
function andnotMm(e, dst, src){
    const { b } = e;
    beginM(e, dst);
    readM(e, dst);
    b.i64const(-1n).op(0x85);
    readM(e, src);
    b.op(0x83);
    finishM(e, dst);
    return true;
}

/**
 * A packed integer operation, what is emitted between this and `finishPacked`: both operands as
 * v128 (an mm operand in the low lane), the result back into dst.
 *
 * @param {E} e @param {Operand} dst @param {Operand} src @param {boolean} mm
 */
function beginPacked(e, dst, src, mm){
    readPacked(e, dst, mm);
    readPacked(e, src, mm);
}

/** @param {E} e @param {Operand} operand @param {boolean} mm */
function readPacked(e, operand, mm){
    if (mm)
    {
        readM(e, operand);
        e.b.simd(SIMD.i64x2Splat);
        return;
    }
    readV(e, operand, 16);
}

/** @param {E} e @param {Operand} dst @param {boolean} mm */
function finishPacked(e, dst, mm){
    if (mm)
    {
        e.b.simd(SIMD.i64x2ExtractLane).byte(0);
        writeM(e, dst);
        return;
    }
    writeV(e, dst);
}

/**
 * The unpack shuffles: interleave the low (or high) halves of the two
 * operands at the element width. For MMX the halves are the low 32 bits.
 *
 * @param {string} op @param {boolean} mm
 */
function unpackPattern(op, mm){
    const width = op.endsWith('bw') ? 1 : op.endsWith('wd') ? 2 : op.endsWith('qdq') ? 8 : 4;
    const high = op.startsWith('punpckh');
    const elements = (mm ? 8 : 16) / width;
    const half = elements / 2;
    const bytes = [];
    for (let i = 0; i < half; i++)
    {
        const a = (high ? half + i : i) * width;
        const b = 16 + a;
        for (let k = 0; k < width; k++)
        {
            bytes.push(a + k);
        }
        for (let k = 0; k < width; k++)
        {
            bytes.push(b + k);
        }
    }
    while (bytes.length < 16)
    {
        bytes.push(0);
    }
    return bytes;
}

/**
 * psll/psrl/psra by an immediate or by the count in the source register: a
 * count at or beyond the element width shifts everything out (or, for an
 * arithmetic shift, fills with the sign).
 *
 * @param {E} e @param {Instruction} instruction @param {boolean} mm
 */
function packedShift(e, instruction, mm){
    const { b } = e;
    const { op, operands } = instruction;
    const dst = operands[0], count = operands[1];
    const width = op.endsWith('w') ? 16 : op.endsWith('d') ? 32 : 64;
    const arithmetic = op.startsWith('psra');
    const left = op.startsWith('psll');
    const opcode = width === 16
        ? (left ? SIMD.i16x8Shl : arithmetic ? SIMD.i16x8ShrS : SIMD.i16x8ShrU)
        : width === 32 ? (left ? SIMD.i32x4Shl : arithmetic ? SIMD.i32x4ShrS : SIMD.i32x4ShrU)
            : (left ? SIMD.i64x2Shl : SIMD.i64x2ShrU);
    // The count, clamped: anything past the width behaves as the width itself
    // would if the shift did not wrap -- everything out, or all sign bits.
    const limit = arithmetic ? width - 1 : width;
    if (count.kind === 'imm')
    {
        b.i32const(Math.min(/** @type {number} */ (count.value), limit));
    }
    else
    {
        // The count is the source's low qword; anything past the limit is the limit.
        if (count.kind === 'xmm')
        {
            readV(e, count, 16);
            b.simd(SIMD.i64x2ExtractLane).byte(0);
        }
        else
        {
            readM(e, count);
        }
        b.localSet(Local.t64);
        b.localGet(Local.t64);
        b.i64const(limit);
        b.localGet(Local.t64).i64const(limit).op(0x54); // i64.lt_u
        b.op(0x1b);
        b.op(0xa7); // i64.wrap
    }
    b.localSet(Local.count);
    if (mm)
    {
        readM(e, dst);
        b.simd(SIMD.i64x2Splat);
    }
    else
    {
        readV(e, dst, 16);
    }
    b.localGet(Local.count);
    b.simd(opcode);
    if (!arithmetic)
    {
        // A wasm shift takes its count modulo the width, so a count equal to
        // the width would shift by nothing: mask the result to zero then.
        b.i32const(0);
        b.localGet(Local.count).i32const(width).op(I32.ltU);
        b.op(I32.sub); // 0 - (count < width): all ones to keep, zero to clear
        b.simd(SIMD.i32x4Splat);
        b.simd(SIMD.and);
    }
    if (mm)
    {
        b.simd(SIMD.i64x2ExtractLane).byte(0);
        writeM(e, dst);
    }
    else
    {
        writeV(e, dst);
    }
    return true;
}

/**
 * cmpps's eight predicates on the two v128 on the stack.
 *
 * @param {E} e @param {number} predicate @param {boolean} double
 */
function compare(e, predicate, double){
    const { b } = e;
    const eq = double ? SIMD.f64x2Eq : SIMD.f32x4Eq;
    const lt = double ? SIMD.f64x2Lt : SIMD.f32x4Lt;
    const le = double ? SIMD.f64x2Le : SIMD.f32x4Le;
    const ne = double ? SIMD.f64x2Ne : SIMD.f32x4Ne;
    switch (predicate)
    {
        case 0: b.simd(eq); return;
        case 1: b.simd(lt); return;
        case 2: b.simd(le); return;
        case 4: b.simd(ne); return;
        case 5: b.simd(lt); b.simd(SIMD.not); return;
        case 6: b.simd(le); b.simd(SIMD.not); return;
        default:
        {
            // unord (3): either is a NaN; ord (7): neither.
            b.localSet(vecTemp(e));
            b.localSet(vecTemp2(e));
            b.localGet(vecTemp2(e)).localGet(vecTemp2(e));
            b.simd(ne);
            b.localGet(vecTemp(e)).localGet(vecTemp(e));
            b.simd(ne);
            b.simd(SIMD.or);
            if (predicate === 7)
            {
                b.simd(SIMD.not);
            }
        }
    }
}

/**
 * comiss/ucomiss: ZF, PF and CF from the low lanes' compare, OF SF AF clear.
 *
 * @param {E} e @param {Operand} dst @param {Operand} src @param {boolean} double
 * @param {boolean} flagsLive
 */
function comparison(e, dst, src, double, flagsLive){
    const { b } = e;
    prepareAddress(e, src);
    // The low lanes as the scalar forms hold them (`lows`).
    pushLow(e, dst, double);
    b.localSet(double ? Local.d0 : Local.f0);
    pushLow(e, src, double, true);
    b.localSet(double ? Local.d1 : Local.f1);
    if (!flagsLive)
    {
        return;
    }
    const a = double ? Local.d0 : Local.f0;
    const c = double ? Local.d1 : Local.f1;
    // The block's branch compares the operands itself. A compiler schedules
    // other work between the two (an x64 gcc a store, a multiply); what
    // stands there leaves the flags be. Read by that branch alone, the flags
    // are never made, and a way out between the two makes them
    // (`payFloatCompare`); read past it, or by no such branch, they wait in
    // the record as the operands' bits (`recordFloatCompare`). The scalar
    // forms use f0 and f1, so the operands wait in locals of their own.
    const instructions = e.region.blocks[e.blockIndex].instructions;
    const at = instructions.indexOf(e.current);
    const branch = e.branchReads(at, keepsFlags);
    const alone = branch && e.fusesCompare(at, keepsFlags);
    if (!alone)
    {
        e.recordFloatCompare(a, c, double);
    }
    if (!branch)
    {
        return;
    }
    if (at + 2 < instructions.length)
    {
        const ka = e.compareLocal(0, double), kc = e.compareLocal(1, double);
        b.localGet(a).localSet(ka).localGet(c).localSet(kc);
        e.fcmp = { a: ka, c: kc, double, recorded: !alone };
        return;
    }
    e.fcmp = { a, c, double, recorded: !alone };
}

/**
 * The scalar in f0 (or d0) to an i32 with the processor's rule: NaN and
 * out of range give the indefinite integer. Pushes the i32.
 *
 * @param {E} e @param {boolean} double
 */
function scalarToInt(e, double){
    const { b } = e;
    const local = double ? Local.d0 : Local.f0;
    // trunc_sat, then the indefinite where the value is a NaN or >= 2^31 or <= -2^31 - 1.
    b.i32const(-0x80000000);
    b.localGet(local);
    b.op(0xfc, [double ? 0x02 : 0x00]); // i32.trunc_sat_f64_s / f32_s
    b.localGet(local).localGet(local).op(double ? 0x62 : F32.ne);
    b.localGet(local);
    if (double)
    {
        b.f64const(2147483648).op(0x66); // f64.ge
    }
    else
    {
        b.f32const(2147483648).op(F32.ge);
    }
    b.op(I32.or);
    b.localGet(local);
    if (double)
    {
        b.f64const(-2147483649).op(0x65); // f64.le
    }
    else
    {
        b.f32const(-2147483904).op(F32.le); // the f32 below -2^31
    }
    b.op(I32.or);
    b.op(0x1b); // select(indefinite, sat, bad)
}

/**
 * As `scalarToInt`, to a quadword: the indefinite (2^63's bit alone) where
 * the value is a NaN or out of the i64 range.
 *
 * @param {E} e @param {boolean} double
 */
function scalarToQuad(e, double){
    const { b } = e;
    const local = double ? Local.d0 : Local.f0;
    b.i64const(-0x8000000000000000n);
    b.localGet(local);
    b.op(0xfc, [double ? 0x06 : 0x04]); // i64.trunc_sat_f64_s / f32_s
    b.localGet(local).localGet(local).op(double ? 0x62 : F32.ne);
    b.localGet(local);
    if (double)
    {
        b.f64const(9223372036854775808).op(0x66); // f64.ge
    }
    else
    {
        b.f32const(9223372036854775808).op(F32.ge);
    }
    b.op(I32.or);
    b.localGet(local);
    if (double)
    {
        b.f64const(-9223372036854775808).op(0x63); // f64.lt
    }
    else
    {
        b.f32const(-9223372036854775808).op(F32.lt);
    }
    b.op(I32.or);
    b.op(0x1b); // select(indefinite, sat, bad)
}

/** The low dword of an xmm or mm register into a general one or memory. @param {E} e
 * @param {Operand} dst @param {Operand} src */
function writeLow(e, dst, src){
    const offset = beginWrite(e, dst);
    if (src.kind === 'xmm')
    {
        readV(e, src, 16);
        e.b.simd(SIMD.i32x4ExtractLane).byte(0);
    }
    else
    {
        readM(e, src);
        e.b.op(0xa7); // i64.wrap
    }
    finishWrite(e, dst, offset);
    return true;
}

/**
 * Long mode's movq between an xmm or mm register and a general register or a
 * quadword of memory: into an xmm the high quadword cleared.
 *
 * @param {E} e @param {Operand} dst @param {Operand} src
 */
function moveQuad(e, dst, src){
    const { b } = e;
    if (dst.kind === 'xmm' || dst.kind === 'mm')
    {
        prepareAddress(e, src);
        if (dst.kind === 'mm')
        {
            readOp(e, src);
            writeM(e, dst);
            return;
        }
        b.v128const(ZERO);
        readOp(e, src);
        b.simd(SIMD.i64x2ReplaceLane).byte(0);
        writeV(e, dst);
        return;
    }
    prepareAddress(e, dst);
    const offset = beginWrite(e, dst);
    if (src.kind === 'xmm')
    {
        readV(e, src, 16);
        b.simd(SIMD.i64x2ExtractLane).byte(0);
    }
    else
    {
        readM(e, src);
    }
    finishWrite(e, dst, offset);
}

/**
 * The four f32 lanes on the stack to i32 lanes with the processor's rule.
 *
 * @param {E} e
 */
function packedToInt(e){
    const { b } = e;
    b.localSet(vecTemp(e));
    // bad lanes: NaN, or >= 2^31, or < -2^31 (as f32, -2^31 itself is exact and fine)
    b.localGet(vecTemp(e)).localGet(vecTemp(e));
    b.simd(SIMD.f32x4Ne);
    b.localGet(vecTemp(e));
    b.f32const(2147483648);
    b.simd(SIMD.f32x4Splat);
    b.simd(SIMD.f32x4Ge);
    b.simd(SIMD.or);
    b.localGet(vecTemp(e));
    b.f32const(-2147483904);
    b.simd(SIMD.f32x4Splat);
    b.simd(SIMD.f32x4Le);
    b.simd(SIMD.or);
    b.localSet(vecTemp2(e));
    b.i32const(-0x80000000);
    b.simd(SIMD.i32x4Splat);
    b.localGet(vecTemp(e));
    b.simd(SIMD.i32x4TruncSatF32x4S);
    b.localGet(vecTemp2(e));
    b.simd(SIMD.bitselect);
}

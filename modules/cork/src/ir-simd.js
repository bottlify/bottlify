/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * MMX and SSE in the evaluator (plan step 5.2, the family order of
 * `emit/simd.js`): the moves and the bitwise family first, which every corpus
 * preamble and teardown needs; the arithmetic, compares, shuffles and
 * conversions follow.
 *
 * An XMM register is four words on the state; an MMX register is the low
 * sixty-four bits of a physical x87 register (`state.f80bits`), so the two
 * views stay one machine. An instruction with an `mm` operand leaves the stack
 * in the MMX state (top zero, every register held), which the caller applies
 * after the operation.
 */

import { CF, OF, PF, SF, ZF } from './decode/flag-bits.js';
import { flagsDefined } from './decode/flag-word.js';
import { isDoubleNaN, isSingleNaN, narrowNaN, widenNaN } from './nan-bits.js';

/**
 * The SSE instructions whose operands are a general or memory one only, so the
 * xmm/mm test below misses them: `stmxcsr`/`ldmxcsr` (the memory operand) and
 * the scalar conversions (`Gy,Wss`/`Gy,Wsd`) when the source is memory.
 * Without them `evaluate` would fall through to the integer switch and refuse
 * an operation this module does model.
 */
const MEMORY_ONLY = new Set([
    'stmxcsr', 'ldmxcsr', 'cvttss2si', 'cvtss2si', 'cvttsd2si', 'cvtsd2si',
]);

/** @param {import('./decode/decoder.js').Operand} operand */
const vectorOperand = operand=>operand.kind === 'xmm' || operand.kind === 'mm';

/** @param {import('./decode/decoder.js').Instruction} instruction */
export function isSimdOp(instruction){
    return instruction.op === 'emms' || MEMORY_ONLY.has(instruction.op)
        || instruction.operands.some(vectorOperand);
}

/** @param {import('./ir.js').EvalState} state */
export function mmxState(state){
    state.top = 0;
    state.empty = 0;
}

// A memory callback may run another instruction before this one writes back.
/** @type {Uint8Array[]} */
const vectors = [];
let used = 0;

/** @param {import('./ir.js').EvalState & { regStride?: number }} state
 * @param {number} index */
function lowWord(state, index){
    return index * (state.regStride ?? 1);
}

function nextVector(){
    return vectors[used++] ??= new Uint8Array(16);
}

/** Partial results need zeroes in the lanes they leave unwritten. */
function cleared(){
    return nextVector().fill(0);
}

/**
 * @param {import('./ir.js').EvalState} state
 * @param {import('./decode/decoder.js').Operand} operand @param {number} width
 * @param {(operand: import('./decode/decoder.js').Operand) => number} address
 * @param {Uint8Array} [out]
 */
function readVector(state, operand, width, address, out = nextVector()){
    if (width < 16)
    {
        out.fill(0, width);
    }
    if (operand.kind === 'xmm' || operand.kind === 'mm')
    {
        const xmm = operand.kind === 'xmm';
        const words = xmm ? state.xmm : state.f80words;
        const base = /** @type {number} */ (operand.reg) * (xmm ? 4 : 2);
        for (let i = 0; i < width; i += 4)
        {
            putU32(out, i, words[base + (i >> 2)]);
        }
    }
    else if (operand.kind === 'reg')
    {
        const word = state.reg[lowWord(state, /** @type {number} */ (operand.reg))];
        for (let i = 0; i < width && i < 4; i++)
        {
            out[i] = word >>> (i * 8) & 0xff;
        }
    }
    else
    {
        const at = address(operand);
        for (let i = 0; i < width; i++)
        {
            out[i] = state.memory.read(at + i, 1) & 0xff;
        }
    }
    return out;
}

/**
 * Writes `width` bytes to an XMM, MMX or memory operand.
 *
 * @param {import('./ir.js').EvalState} state
 * @param {import('./decode/decoder.js').Operand} operand @param {number} width
 * @param {(operand: import('./decode/decoder.js').Operand) => number} address
 * @param {Uint8Array} value
 */
function writeVector(state, operand, width, address, value){
    if (operand.kind === 'xmm' || operand.kind === 'mm')
    {
        const xmm = operand.kind === 'xmm';
        const words = xmm ? state.xmm : state.f80words;
        const reg = /** @type {number} */ (operand.reg);
        const base = reg * (xmm ? 4 : 2);
        for (let i = 0; i < width; i += 4)
        {
            words[base + (i >> 2)] = u32At(value, i);
        }
        if (!xmm)
        {
            state.x87Exact &= ~(1 << reg);
        }
        return;
    }
    if (operand.kind === 'reg')
    {
        const size = operand.size || 4;
        const index = lowWord(state, /** @type {number} */ (operand.reg));
        if (size === 1)
        {
            state.reg[index] = (state.reg[index] & 0xffffff00 | value[0] & 0xff) >>> 0;
        }
        else if (size === 2)
        {
            state.reg[index] = (state.reg[index] & 0xffff0000
                | (value[0] | value[1] << 8) & 0xffff) >>> 0;
        }
        else
        {
            state.reg[index] = (value[0] | value[1] << 8 | value[2] << 16 | value[3] << 24) >>> 0;
        }
        return;
    }
    state.storeVector(address(operand), width, value, state.memory);
}

/** Keep a store's whole span until its last check, before splitting it into bytes.
 * @param {number} at @param {number} width @param {Uint8Array} value
 * @param {import('./ir.js').Memory} memory */
export function storeVector(at, width, value, memory){
    // The whole of it first: a store over a page edge that faults writes nothing, and its
    // fault says a store, at the first byte it could not reach.
    memory.probeStore?.(at, width);
    for (let i = 0; i < width; i++)
    {
        memory.write(at + i, 1, value[i] & 0xff);
    }
}

/** The line a `maskmov` stores to, which its encoding does not name: rewritten a use. */
const line = { kind: /** @type {const} */ ('mem'), size: 16, base: 7, index: -1, segment: -1,
    addressSize: /** @type {16 | 32 | 64} */ (32) };

/**
 * [edi], or [rdi] in long mode, as an operand like any other: an override of the segment or of
 * the address's size is its own.
 *
 * @param {{ segment: number, address: boolean }} prefixes @param {boolean} long
 */
function lineOperand(prefixes, long){
    line.segment = prefixes.segment;
    line.addressSize = long ? (prefixes.address ? 32 : 64) : prefixes.address ? 16 : 32;
    return line;
}

// --- lane access ---

const scratch = new DataView(new ArrayBuffer(8));

/** @param {Uint8Array} bytes @param {number} at */
function f32At(bytes, at){
    scratch.setUint8(0, bytes[at]); scratch.setUint8(1, bytes[at + 1]);
    scratch.setUint8(2, bytes[at + 2]); scratch.setUint8(3, bytes[at + 3]);
    return scratch.getFloat32(0, true);
}
/** @param {Uint8Array} bytes @param {number} at @param {number} value */
function putF32(bytes, at, value){
    scratch.setFloat32(0, value, true);
    for (let i = 0; i < 4; i++)
    {
        bytes[at + i] = scratch.getUint8(i);
    }
}
/** @param {Uint8Array} bytes @param {number} at */
function f64At(bytes, at){
    for (let i = 0; i < 8; i++)
    {
        scratch.setUint8(i, bytes[at + i]);
    }
    return scratch.getFloat64(0, true);
}
/** @param {Uint8Array} bytes @param {number} at @param {number} value */
function putF64(bytes, at, value){
    scratch.setFloat64(0, value, true);
    for (let i = 0; i < 8; i++)
    {
        bytes[at + i] = scratch.getUint8(i);
    }
}
/** @param {Uint8Array} bytes @param {number} at */
function u16At(bytes, at){
    return (bytes[at] | bytes[at + 1] << 8) & 0xffff;
}
/** @param {Uint8Array} bytes @param {number} at */
function i16At(bytes, at){
    return u16At(bytes, at) << 16 >> 16;
}
/** @param {Uint8Array} bytes @param {number} at @param {number} value */
function putU16(bytes, at, value){
    bytes[at] = value & 0xff;
    bytes[at + 1] = value >>> 8 & 0xff;
}
/** @param {Uint8Array} bytes @param {number} at */
function u32At(bytes, at){
    return (bytes[at] | bytes[at + 1] << 8 | bytes[at + 2] << 16 | bytes[at + 3] << 24) >>> 0;
}
/** @param {Uint8Array} bytes @param {number} at */
function i32At(bytes, at){
    return u32At(bytes, at) | 0;
}
/** @param {Uint8Array} bytes @param {number} at @param {number} value */
function putU32(bytes, at, value){
    value >>>= 0;
    bytes[at] = value & 0xff;
    bytes[at + 1] = value >>> 8 & 0xff;
    bytes[at + 2] = value >>> 16 & 0xff;
    bytes[at + 3] = value >>> 24 & 0xff;
}
/** @param {Uint8Array} bytes @param {number} at */
function u64At(bytes, at){
    let value = 0n;
    for (let i = 7; i >= 0; i--)
    {
        value = value << 8n | BigInt(bytes[at + i]);
    }
    return value;
}
/** @param {Uint8Array} bytes @param {number} at @param {number | bigint} value */
function putU64(bytes, at, value){
    let word = BigInt.asUintN(64, BigInt(value));
    for (let i = 0; i < 8; i++)
    {
        bytes[at + i] = Number(word & 0xffn);
        word >>= 8n;
    }
}

/** The processor's negative quiet NaN, per width. */
const F32_INDEFINITE = 0xffc00000;

/**
 * Puts a lane's result with the processor's NaN rule: a NaN whose operands
 * were all numeric is an invalid operation and becomes the indefinite; a NaN
 * operand propagates, quieted. The operand's bits are read from its bytes, not
 * from its value: once the optimizer knows a value is a NaN it may use the
 * canonical NaN in its place, and the same instruction gave another payload
 * once its code was optimized.
 *
 * @param {Uint8Array} out @param {number} at @param {number} value @param {boolean} double
 * @param {Uint8Array} first @param {number} from
 * @param {Uint8Array} [second] @param {number} [other]
 */
function putLane(out, at, value, double, first, from, second = first, other = from){
    if (!Number.isNaN(value))
    {
        if (double)
        {
            putF64(out, at, value);
        }
        else
        {
            putF32(out, at, value);
        }
        return;
    }
    for (let i = 0; i < 2; i++)
    {
        const bytes = i === 0 ? first : second;
        const offset = i === 0 ? from : other;
        if (double)
        {
            const high = u32At(bytes, offset + 4);
            if (isDoubleNaN(u32At(bytes, offset), high))
            {
                putU32(out, at, u32At(bytes, offset));
                putU32(out, at + 4, high | 0x80000);
                return;
            }
        }
        else
        {
            const word = u32At(bytes, offset);
            if (isSingleNaN(word))
            {
                putU32(out, at, word | 0x00400000);
                return;
            }
        }
    }
    if (double)
    {
        putU32(out, at, 0);
        putU32(out, at + 4, 0xfff80000);
    }
    else
    {
        putU32(out, at, F32_INDEFINITE);
    }
}

const widened = new Uint32Array(2);

/** A single lane as a double. @param {Uint8Array} out @param {number} at
 * @param {Uint8Array} source @param {number} from */
function widenLane(out, at, source, from){
    const word = u32At(source, from);
    if (!isSingleNaN(word))
    {
        putF64(out, at, f32At(source, from));
        return;
    }
    widenNaN(word, widened);
    putU32(out, at, widened[0]);
    putU32(out, at + 4, widened[1]);
}

/** A double lane as a single. @param {Uint8Array} out @param {number} at
 * @param {Uint8Array} source @param {number} from */
function narrowLane(out, at, source, from){
    const low = u32At(source, from);
    const high = u32At(source, from + 4);
    if (isDoubleNaN(low, high))
    {
        putU32(out, at, narrowNaN(low, high));
        return;
    }
    putF32(out, at, Math.fround(f64At(source, from)));
}

/** Rounds half to even, as the SSE control word's nearest mode does. @param {number} value */
function roundNearest(value){
    const floor = Math.floor(value);
    const diff = value - floor;
    if (diff < 0.5)
    {
        return floor;
    }
    if (diff > 0.5)
    {
        return floor + 1;
    }
    return floor % 2 === 0 ? floor : floor + 1;
}

/**
 * A float rounded by the SSE control word's rounding mode.
 *
 * @param {import('./ir.js').EvalState} state @param {number} value
 */
function roundByMxcsr(state, value){
    const mode = state.mxcsr >>> 13 & 3;
    if (mode === 1)
    {
        return Math.floor(value);
    }
    if (mode === 2)
    {
        return Math.ceil(value);
    }
    return mode === 3 ? Math.trunc(value) : roundNearest(value);
}

/**
 * A float to an i32 with the processor's rule: NaN and out of range give the
 * integer indefinite.
 *
 * @param {number} value @param {boolean} double
 */
function floatToInt(value, double){
    const low = double ? -2147483649 : -2147483904;
    if (Number.isNaN(value) || value >= 2147483648 || value <= low)
    {
        return -0x80000000;
    }
    return Math.trunc(value);
}

/** @param {Uint8Array} dst @param {number} at @param {Uint8Array} src
 * @param {number} from @param {number} size */
function putBytes(dst, at, src, from, size){
    for (let i = 0; i < size; i++)
    {
        dst[at + i] = src[from + i];
    }
}

/** @param {number} x @param {number} y */
const add = (x, y)=>x + y;
/** @param {number} x @param {number} y */
const subtract = (x, y)=>x - y;
/** @param {number} x @param {number} y */
const multiply = (x, y)=>x * y;
/** @param {number} x @param {number} y */
const divide = (x, y)=>x / y;

/** @param {number} x @param {number} y */
const equalMask = (x, y)=>x === y ? -1 : 0;
/** @param {number} x @param {number} y */
const greaterMask = (x, y)=>x > y ? -1 : 0;
/** @param {number} x @param {number} y */
const average = (x, y)=>x + y + 1 >> 1;
/** @param {number} x @param {number} y */
const signedBy = (x, y)=>y < 0 ? -x : y === 0 ? 0 : x;
/** @param {number} x @param {number} y */
const roundedProduct = (x, y)=>((x * y >> 14) + 1) >> 1;
/** @param {number} x */
const reciprocal = x=>1 / x;
/** @param {number} x */
const reciprocalRoot = x=>1 / Math.fround(Math.sqrt(x));

/** @param {Uint8Array} bytes @param {number} at */
const u8At = (bytes, at)=>bytes[at];
/** @param {Uint8Array} bytes @param {number} at @param {number} value */
const putU8 = (bytes, at, value)=>{
    bytes[at] = value;
};

/**
 * A packed integer operation lane by lane: both operands as their whole
 * width (an mm operand's low eight bytes), the result back into dst.
 *
 * @param {import('./ir.js').EvalState} state
 * @param {import('./decode/decoder.js').Operand} dst
 * @param {import('./decode/decoder.js').Operand} src
 * @param {boolean} mm @param {number} element @param {boolean} signed
 * @param {(a: number, b: number) => number} operation
 * @param {(operand: import('./decode/decoder.js').Operand) => number} address
 * @param {number} [low] @param {number} [high]
 */
function packedOp(state, dst, src, mm, element, signed, operation, address,
    low = -Infinity, high = Infinity)
{
    const width = mm ? 8 : 16;
    const count = width / element;
    const left = readVector(state, dst, width, address);
    const right = readVector(state, src, width, address);
    const get = element === 1 ? (signed ? i8At : u8At)
        : element === 2 ? (signed ? i16At : u16At) : (signed ? i32At : u32At);
    const put = element === 1 ? putU8 : element === 2 ? putU16 : putU32;
    for (let i = 0; i < count; i++)
    {
        const at = i * element;
        const value = operation(get(left, at), get(right, at));
        put(left, at, value < low ? low : value > high ? high : value);
    }
    writeVector(state, dst, width, address, left);
}

/**
 * The unpack shuffles: interleave the low (or high) halves of the two
 * operands at the element width. For MMX the halves are the low 32 bits.
 *
 * @param {import('./ir.js').EvalState} state
 * @param {string} op
 * @param {import('./decode/decoder.js').Operand} dst
 * @param {import('./decode/decoder.js').Operand} src
 * @param {boolean} mm
 * @param {(operand: import('./decode/decoder.js').Operand) => number} address
 */
function packedUnpack(state, op, dst, src, mm, address){
    const element = op.endsWith('bw') ? 1 : op.endsWith('wd') ? 2 : op.endsWith('qdq') ? 8 : 4;
    const high = op.startsWith('punpckh');
    const width = mm ? 8 : 16;
    const half = width / element / 2;
    const left = readVector(state, dst, width, address);
    const right = readVector(state, src, width, address);
    const out = cleared();
    let at = 0;
    for (let i = 0; i < half; i++)
    {
        const from = (high ? half + i : i) * element;
        for (let k = 0; k < element; k++)
        {
            out[at++] = left[from + k];
        }
        for (let k = 0; k < element; k++)
        {
            out[at++] = right[from + k];
        }
    }
    writeVector(state, dst, width, address, out);
}

/**
 * The narrowing packs with saturation: both operands' lanes narrowed into
 * the low half of the result, the first operand's first.
 *
 * @param {import('./ir.js').EvalState} state
 * @param {string} op
 * @param {import('./decode/decoder.js').Operand} dst
 * @param {import('./decode/decoder.js').Operand} src
 * @param {boolean} mm
 * @param {(operand: import('./decode/decoder.js').Operand) => number} address
 */
function packedPack(state, op, dst, src, mm, address){
    const to = op === 'packssdw' ? 2 : 1;
    const from = to === 2 ? 4 : 2;
    const width = mm ? 8 : 16;
    const count = width / from;
    const low = op === 'packuswb' ? 0 : to === 1 ? -128 : -32768;
    const high = op === 'packuswb' ? 255 : to === 1 ? 127 : 32767;
    const out = nextVector();
    let at = 0;
    for (let half = 0; half < 2; half++)
    {
        const bytes = readVector(state, half === 0 ? dst : src, width, address);
        for (let i = 0; i < count; i++)
        {
            const x = from === 4 ? i32At(bytes, i * 4) : i16At(bytes, i * 2);
            const value = x < low ? low : x > high ? high : x;
            if (to === 1)
            {
                out[at++] = value & 0xff;
            }
            else
            {
                putU16(out, at, value);
                at += 2;
            }
        }
    }
    writeVector(state, dst, width, address, out);
}

/**
 * psll/psrl/psra by an immediate or by the low qword of a source register:
 * a count at or beyond the element width shifts everything out (or fills
 * with the sign of an arithmetic shift).
 *
 * @param {import('./ir.js').EvalState} state
 * @param {import('./decode/decoder.js').Instruction} instruction
 * @param {boolean} mm
 * @param {(operand: import('./decode/decoder.js').Operand) => number} address
 */
function packedShift(state, instruction, mm, address){
    const { op, operands } = instruction;
    const [dst, count] = operands;
    const element = op.endsWith('w') ? 2 : op.endsWith('d') ? 4 : 8;
    const left = op.startsWith('psll');
    const arithmetic = op.startsWith('psra');
    const width = mm ? 8 : 16;
    const lanes = width / element;
    let amount;
    if (count.kind === 'imm')
    {
        amount = /** @type {number} */ (count.value) & 0xff;
    }
    else
    {
        const bytes = readVector(state, count, count.kind === 'xmm' ? 16 : 8, address);
        const big = u64At(bytes, 0);
        amount = big > 0xffffffffn ? 64 : Number(big);
    }
    const bytes = readVector(state, dst, width, address);
    const out = cleared();
    const limit = element * 8;
    for (let i = 0; i < lanes; i++)
    {
        const at = i * element;
        if (element === 8)
        {
            const x = u64At(bytes, at);
            putU64(out, at, left ? BigInt.asUintN(64, x << BigInt(Math.min(amount, limit)))
                : amount >= limit ? 0n : x >> BigInt(amount));
        }
        else if (left)
        {
            const x = element === 4 ? u32At(bytes, at) : u16At(bytes, at);
            putU32orU16(element, out, at, amount >= limit ? 0 : x << amount);
        }
        else if (arithmetic)
        {
            const x = element === 4 ? i32At(bytes, at) : i16At(bytes, at);
            const n = Math.min(amount, limit - 1);
            putU32orU16(element, out, at, x >> n);
        }
        else
        {
            const x = element === 4 ? u32At(bytes, at) : u16At(bytes, at);
            putU32orU16(element, out, at, amount >= limit ? 0 : x >>> amount);
        }
    }
    writeVector(state, dst, width, address, out);
}

/**
 * Puts a 16- or 32-bit lane, the width chosen by the element size.
 *
 * @param {number} element @param {Uint8Array} bytes @param {number} at @param {number} value
 */
function putU32orU16(element, bytes, at, value){
    if (element === 4)
    {
        putU32(bytes, at, value);
    }
    else
    {
        putU16(bytes, at, value);
    }
}

/**
 * dst = op(dst, src) on float lanes; the scalar forms leave dst's upper lanes
 * be. Memory's bytes are addressed through `address`.
 *
 * @param {import('./ir.js').EvalState} state
 * @param {import('./decode/decoder.js').Operand} dst
 * @param {import('./decode/decoder.js').Operand} src
 * @param {boolean} scalar @param {boolean} double
 * @param {(a: number, b: number) => number} operation
 * @param {(operand: import('./decode/decoder.js').Operand) => number} address
 */
function floatBinary(state, dst, src, scalar, double, operation, address){
    const a = readVector(state, dst, 16, address);
    const b = readVector(state, src, scalar ? (double ? 8 : 4) : 16, address);
    const out = a;
    const size = double ? 8 : 4;
    const count = scalar ? 1 : double ? 2 : 4;
    for (let i = 0; i < count; i++)
    {
        const x = double ? f64At(a, i * size) : f32At(a, i * size);
        const y = double ? f64At(b, i * size) : f32At(b, i * size);
        putLane(out, i * size, operation(x, y), double, a, i * size, b);
    }
    writeVector(state, dst, 16, address, out);
}

/**
 * dst = op(src) on float lanes; the scalar forms leave dst's upper lanes be.
 *
 * @param {import('./ir.js').EvalState} state
 * @param {import('./decode/decoder.js').Operand} dst
 * @param {import('./decode/decoder.js').Operand} src
 * @param {boolean} scalar @param {boolean} double
 * @param {(x: number) => number} operation
 * @param {(operand: import('./decode/decoder.js').Operand) => number} address
 */
function floatUnary(state, dst, src, scalar, double, operation, address){
    const source = readVector(state, src, scalar ? (double ? 8 : 4) : 16, address);
    const out = readVector(state, dst, 16, address);
    const size = double ? 8 : 4;
    const count = scalar ? 1 : double ? 2 : 4;
    for (let i = 0; i < count; i++)
    {
        const x = double ? f64At(source, i * size) : f32At(source, i * size);
        putLane(out, i * size, operation(x), double, source, i * size);
    }
    writeVector(state, dst, 16, address, out);
}

/**
 * The eight `cmpps` predicates: all ones in a lane when true. Predicates 3
 * and 7 are the unordered and ordered tests; the rest are the compares the
 * host's own NaN rules give.
 *
 * @param {number} predicate @param {number} a @param {number} b
 */
function comparePredicate(predicate, a, b){
    const unordered = Number.isNaN(a) || Number.isNaN(b);
    switch (predicate)
    {
        case 0: return a === b;
        case 1: return a < b;
        case 2: return a <= b;
        case 3: return unordered;
        case 4: return a !== b;
        case 5: return !(a < b);
        case 6: return !(a <= b);
        default: return !unordered;
    }
}

/** @param {Uint8Array} left @param {Uint8Array} right
 * @param {number} a @param {number} b @param {number} c @param {number} d */
function shuffle(left, right, a, b, c, d){
    const out = nextVector();
    putU32(out, 0, u32At(a < 4 ? left : right, (a & 3) * 4));
    putU32(out, 4, u32At(b < 4 ? left : right, (b & 3) * 4));
    putU32(out, 8, u32At(c < 4 ? left : right, (c & 3) * 4));
    putU32(out, 12, u32At(d < 4 ? left : right, (d & 3) * 4));
    return out;
}

/**
 * @param {import('./decode/decoder.js').Instruction} instruction
 * @param {import('./ir.js').EvalState} state
 * @param {(operand: import('./decode/decoder.js').Operand) => number} address
 * @returns {boolean}
 */
export function evaluateSimd(instruction, state, address){
    const mark = used;
    try
    {
        return executeSimd(instruction, state, address);
    }
    finally
    {
        used = mark;
    }
}

/** @type {typeof evaluateSimd} */
function executeSimd(instruction, state, address){
    const { op, operands } = instruction;
    const [dst, src, imm] = operands;
    const isMm = dst?.kind === 'mm' || src?.kind === 'mm';
    const vectorWidth = isMm ? 8 : 16;


    switch (op)
    {
        case 'emms':
            // Every register empty and the top at zero (the SDM's table of the
            // MMX instructions' effects on the x87 state).
            state.empty = 0xff;
            state.top = 0;
            return true;
        case 'movaps': case 'movups': case 'movapd': case 'movupd': case 'movdqa': case 'movdqu':
        case 'lddqu': case 'movntps': case 'movntpd': case 'movntdq':
            writeVector(state, dst, 16, address, readVector(state, src, 16, address));
            return true;
        case 'movss': case 'movsd':
        {
            const lane = op === 'movss' ? 4 : 8;
            const value = readVector(state, src, lane, address);
            // A scalar register move preserves the upper lanes. A load clears them.
            writeVector(state, dst, src.kind === 'mem' ? 16 : lane, address, value);
            return true;
        }
        case 'movlps': case 'movlpd': case 'movhps': case 'movhpd':
        {
            const high = op.startsWith('movh');
            const value = readVector(state, src, src.kind === 'mem' ? 8 : 16, address);
            if (dst.kind === 'mem')
            {
                if (high)
                {
                    value.copyWithin(0, 8);
                }
                writeVector(state, dst, 8, address, value);
                return true;
            }
            const out = readVector(state, dst, 16, address);
            putBytes(out, high ? 8 : 0, value, high || src.kind === 'mem' ? 0 : 8, 8);
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'movd':
            writeVector(state, dst, dst.kind === 'xmm' ? 16 : dst.kind === 'mm' ? 8 : 4,
                address, readVector(state, src, 4, address));
            return true;
        case 'movntq':
            writeVector(state, dst, 8, address, readVector(state, src, 8, address));
            return true;
        case 'movddup':
        {
            const value = readVector(state, src, 8, address);
            value.copyWithin(8, 0, 8);
            writeVector(state, dst, 16, address, value);
            return true;
        }
        case 'movsldup': case 'movshdup':
        {
            const value = readVector(state, src, 16, address);
            const lane = op === 'movsldup' ? 0 : 1;
            writeVector(state, dst, 16, address,
                shuffle(value, value, lane, lane, lane + 2, lane + 2));
            return true;
        }
        case 'stmxcsr':
            address(dst);
            state.memory.write(address(dst), 4, state.mxcsr >>> 0);
            return true;
        case 'ldmxcsr':
            state.mxcsr = state.memory.read(address(dst), 4) >>> 0;
            return true;
        case 'movq': case 'movq2dq': case 'movdq2q':
            writeVector(state, dst, dst.kind === 'xmm' ? 16 : 8, address,
                readVector(state, src, 8, address));
            return true;
        case 'andps': case 'andpd': case 'pand':
        case 'orps': case 'orpd': case 'por':
        case 'xorps': case 'xorpd': case 'pxor':
        case 'andnps': case 'andnpd': case 'pandn':
        {
            const a = readVector(state, dst, vectorWidth, address);
            const b = readVector(state, src, vectorWidth, address);
            const mode = op.startsWith('andn') || op === 'pandn' ? 'andn'
                : op.startsWith('or') || op === 'por' ? 'or'
                    : op.startsWith('xor') || op === 'pxor' ? 'xor' : 'and';
            for (let i = 0; i < vectorWidth; i++)
            {
                a[i] = mode === 'and' ? a[i] & b[i]
                    : mode === 'or' ? a[i] | b[i]
                        : mode === 'xor' ? a[i] ^ b[i] : ~a[i] & b[i];
            }
            writeVector(state, dst, vectorWidth, address, a);
            return true;
        }

        // --- packed and scalar float arithmetic ---
        case 'addps': case 'subps': case 'mulps': case 'divps':
        case 'addpd': case 'subpd': case 'mulpd': case 'divpd':
        case 'addss': case 'subss': case 'mulss': case 'divss':
        case 'addsd': case 'subsd': case 'mulsd': case 'divsd':
        {
            const double = op.endsWith('pd') || op.endsWith('sd');
            const scalar = op.endsWith('ss') || op.endsWith('sd');
            const operation = op.startsWith('add') ? add : op.startsWith('sub') ? subtract
                : op.startsWith('mul') ? multiply : divide;
            floatBinary(state, dst, src, scalar, double, operation, address);
            return true;
        }
        case 'sqrtps': case 'sqrtpd': case 'sqrtss': case 'sqrtsd':
        {
            const double = op.endsWith('pd') || op.endsWith('sd');
            const scalar = op.endsWith('ss') || op.endsWith('sd');
            floatUnary(state, dst, src, scalar, double, Math.sqrt, address);
            return true;
        }
        case 'rsqrtps': case 'rsqrtss': case 'rcpps': case 'rcpss':
        {
            const inverseRoot = op.startsWith('rsqrt');
            // The root rounded to a single before it is divided, as the
            // translation's f32x4 sqrt and div do: the processor's own answer
            // is an estimate within 1.5 * 2^-12, which this is.
            /** @type {(x: number) => number} */
            const operation = inverseRoot ? reciprocalRoot : reciprocal;
            floatUnary(state, dst, src, op.endsWith('ss'), false, operation, address);
            return true;
        }
        case 'minps': case 'maxps': case 'minss': case 'maxss':
        case 'minpd': case 'maxpd': case 'minsd': case 'maxsd':
        {
            const double = op.endsWith('pd') || op.endsWith('sd');
            const scalar = op.endsWith('ss') || op.endsWith('sd');
            const minimum = op.startsWith('min');
            const left = readVector(state, dst, 16, address);
            const right = readVector(state, src, scalar ? (double ? 8 : 4) : 16, address);
            const out = left;
            const size = double ? 8 : 4;
            const count = scalar ? 1 : double ? 2 : 4;
            for (let i = 0; i < count; i++)
            {
                const x = double ? f64At(left, i * size) : f32At(left, i * size);
                const y = double ? f64At(right, i * size) : f32At(right, i * size);
                // The destination's lane stays where it wins; otherwise the
                // source's bytes as they are, so a signalling NaN the processor
                // hands through is not quietened by a trip through a number.
                if (!(minimum ? x < y : x > y))
                {
                    putBytes(out, i * size, right, i * size, size);
                }
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'haddps': case 'hsubps': case 'haddpd': case 'hsubpd':
        {
            const double = op.endsWith('pd');
            const subtracting = op.startsWith('hsub');
            const left = readVector(state, dst, 16, address);
            const right = readVector(state, src, 16, address);
            const out = cleared();
            const size = double ? 8 : 4;
            const lanes = double ? 2 : 4;
            const half = lanes / 2;
            for (let i = 0; i < lanes; i++)
            {
                const pair = i < half ? left : right;
                const base = i % half * 2;
                const x = double ? f64At(pair, base * size) : f32At(pair, base * size);
                const y = double ? f64At(pair, (base + 1) * size)
                    : f32At(pair, (base + 1) * size);
                // The pair's two lanes for the NaN rule: the second is the first
                // one lane on.
                putLane(out, i * size, subtracting ? x - y : x + y, double,
                    pair, base * size, pair, (base + 1) * size);
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'addsubps': case 'addsubpd':
        {
            // Alternating subtract and add: the even lanes subtract, the odd
            // lanes add, the source lane by lane.
            const double = op.endsWith('pd');
            const size = double ? 8 : 4;
            const lanes = double ? 2 : 4;
            const left = readVector(state, dst, 16, address);
            const right = readVector(state, src, 16, address);
            const out = cleared();
            for (let i = 0; i < lanes; i++)
            {
                const x = double ? f64At(left, i * size) : f32At(left, i * size);
                const y = double ? f64At(right, i * size) : f32At(right, i * size);
                putLane(out, i * size, (i & 1) === 0 ? x - y : x + y, double,
                    left, i * size, right);
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'cmpps': case 'cmppd': case 'cmpss': case 'cmpsd':
        {
            const double = op.endsWith('pd') || op.endsWith('sd');
            const scalar = op.endsWith('ss') || op.endsWith('sd');
            const predicate = /** @type {number} */ (imm.value) & 7;
            const left = readVector(state, dst, 16, address);
            const right = readVector(state, src, scalar ? (double ? 8 : 4) : 16, address);
            const out = left;
            const size = double ? 8 : 4;
            const count = scalar ? 1 : double ? 2 : 4;
            for (let i = 0; i < count; i++)
            {
                const x = double ? f64At(left, i * size) : f32At(left, i * size);
                const y = double ? f64At(right, i * size) : f32At(right, i * size);
                const true_ = comparePredicate(predicate, x, y);
                for (let k = 0; k < size; k++)
                {
                    out[i * size + k] = true_ ? 0xff : 0;
                }
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'comiss': case 'ucomiss': case 'comisd': case 'ucomisd':
        {
            const double = op.endsWith('sd');
            const left = readVector(state, dst, 16, address);
            const right = readVector(state, src, double ? 8 : 4, address);
            const x = double ? f64At(left, 0) : f32At(left, 0);
            const y = double ? f64At(right, 0) : f32At(right, 0);
            const unordered = Number.isNaN(x) || Number.isNaN(y);
            const flags = (unordered ? ZF | PF | CF : 0)
                | (!unordered && x === y ? ZF : 0)
                | (!unordered && x < y ? CF : 0);
            writeFlags(state, instruction, flags);
            return true;
        }
        case 'shufps': case 'shufpd':
        case 'unpcklps': case 'unpckhps': case 'unpcklpd': case 'unpckhpd':
        {
            const left = readVector(state, dst, 16, address);
            const right = readVector(state, src, 16, address);
            const s = /** @type {number} */ (imm?.value);
            let out;
            if (op === 'shufps')
            {
                out = shuffle(left, right, s & 3, s >> 2 & 3, 4 + (s >> 4 & 3), 4 + (s >> 6 & 3));
            }
            else if (op === 'shufpd')
            {
                const a = (s & 1) * 2;
                const b = 4 + (s & 2);
                out = shuffle(left, right, a, a + 1, b, b + 1);
            }
            else
            {
                const i = op.startsWith('unpckh') ? 2 : 0;
                out = op.endsWith('pd') ? shuffle(left, right, i, i + 1, i + 4, i + 5)
                    : shuffle(left, right, i, i + 4, i + 1, i + 5);
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'movmskps': case 'movmskpd':
        {
            const vector = readVector(state, src, 16, address);
            let mask = 0;
            if (op === 'movmskpd')
            {
                for (let i = 0; i < 2; i++)
                {
                    mask |= (vector[i * 8 + 7] >> 7 & 1) << i;
                }
            }
            else
            {
                for (let i = 0; i < 4; i++)
                {
                    mask |= (vector[i * 4 + 3] >> 7 & 1) << i;
                }
            }
            state.reg[lowWord(state, /** @type {number} */ (dst.reg))] = mask >>> 0;
            return true;
        }

        // --- conversions ---
        case 'cvtsi2ss': case 'cvtsi2sd':
        {
            const double = op === 'cvtsi2sd';
            const value = i32At(readVector(state, src, 4, address), 0);
            const out = readVector(state, dst, 16, address);
            if (double)
            {
                putF64(out, 0, value);
            }
            else
            {
                putF32(out, 0, Math.fround(value));
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'cvttss2si': case 'cvtss2si': case 'cvttsd2si': case 'cvtsd2si':
        {
            const double = op.endsWith('sd2si');
            const truncate = op.startsWith('cvtt');
            const source = readVector(state, src, double ? 8 : 4, address);
            let value = double ? f64At(source, 0) : f32At(source, 0);
            if (!truncate)
            {
                value = roundByMxcsr(state, value);
            }
            state.reg[lowWord(state, /** @type {number} */ (dst.reg))] =
                floatToInt(value, double) >>> 0;
            return true;
        }
        case 'cvtdq2ps':
        {
            const source = readVector(state, src, 16, address);
            const out = cleared();
            for (let i = 0; i < 4; i++)
            {
                putF32(out, i * 4, Math.fround(i32At(source, i * 4)));
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'cvttps2dq': case 'cvtps2dq':
        {
            const source = readVector(state, src, 16, address);
            const out = cleared();
            for (let i = 0; i < 4; i++)
            {
                let value = f32At(source, i * 4);
                if (op === 'cvtps2dq')
                {
                    value = roundByMxcsr(state, value);
                }
                putU32(out, i * 4, floatToInt(value, false));
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'cvtps2pd':
        {
            const source = readVector(state, src, 8, address);
            const out = cleared();
            widenLane(out, 0, source, 0);
            widenLane(out, 8, source, 4);
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'cvtpd2ps':
        {
            const source = readVector(state, src, 16, address);
            const out = cleared();
            narrowLane(out, 0, source, 0);
            narrowLane(out, 4, source, 8);
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'cvtss2sd':
        {
            const out = readVector(state, dst, 16, address);
            widenLane(out, 0, readVector(state, src, 4, address), 0);
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'cvtsd2ss':
        {
            const out = readVector(state, dst, 16, address);
            narrowLane(out, 0, readVector(state, src, 8, address), 0);
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'cvtdq2pd':
        {
            const source = readVector(state, src, 8, address);
            const out = cleared();
            putF64(out, 0, i32At(source, 0));
            putF64(out, 8, i32At(source, 4));
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'cvttpd2dq': case 'cvtpd2dq':
        {
            const source = readVector(state, src, 16, address);
            const out = cleared();
            for (let i = 0; i < 2; i++)
            {
                let value = f64At(source, i * 8);
                if (op === 'cvtpd2dq')
                {
                    value = roundByMxcsr(state, value);
                }
                putU32(out, i * 4, floatToInt(value, true));
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'cvtpi2ps': case 'cvtpi2pd':
        {
            const double = op === 'cvtpi2pd';
            const source = readVector(state, src, 8, address);
            if (double)
            {
                const out = cleared();
                putF64(out, 0, i32At(source, 0));
                putF64(out, 8, i32At(source, 4));
                writeVector(state, dst, 16, address, out);
                return true;
            }
            const out = readVector(state, dst, 16, address);
            putF32(out, 0, Math.fround(i32At(source, 0)));
            putF32(out, 4, Math.fround(i32At(source, 4)));
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'cvttps2pi': case 'cvtps2pi':
        {
            const source = readVector(state, src, 8, address);
            const out = cleared();
            for (let i = 0; i < 2; i++)
            {
                let value = f32At(source, i * 4);
                if (op === 'cvtps2pi')
                {
                    value = roundByMxcsr(state, value);
                }
                putU32(out, i * 4, floatToInt(value, false));
            }
            writeVector(state, dst, 8, address, out);
            return true;
        }
        case 'cvtpd2pi': case 'cvttpd2pi':
        {
            const source = readVector(state, src, 16, address);
            const out = cleared();
            for (let i = 0; i < 2; i++)
            {
                let value = f64At(source, i * 8);
                if (op === 'cvtpd2pi')
                {
                    value = roundByMxcsr(state, value);
                }
                putU32(out, i * 4, floatToInt(value, true));
            }
            writeVector(state, dst, 8, address, out);
            return true;
        }

        // --- packed integer ---
        case 'paddb': case 'paddw': case 'paddd': case 'paddq':
        case 'psubb': case 'psubw': case 'psubd': case 'psubq':
        case 'paddsb': case 'paddsw': case 'paddusb': case 'paddusw':
        case 'psubsb': case 'psubsw': case 'psubusb': case 'psubusw':
        {
            const element = op.endsWith('b') ? 1 : op.endsWith('w') ? 2 : op.endsWith('d') ? 4 : 8;
            const adding = op.startsWith('padd');
            const unsigned = op.includes('us');
            const saturate = unsigned || op.endsWith('sb') || op.endsWith('sw');
            if (element === 8)
            {
                const width = isMm ? 8 : 16;
                const left = readVector(state, dst, width, address);
                const right = readVector(state, src, width, address);
                const out = cleared();
                for (let i = 0; i < width / 8; i++)
                {
                    const x = u64At(left, i * 8);
                    const y = u64At(right, i * 8);
                    putU64(out, i * 8, adding ? x + y : x - y);
                }
                writeVector(state, dst, width, address, out);
                return true;
            }
            if (saturate)
            {
                const bits = element * 8;
                const low = unsigned ? 0 : -(2 ** (bits - 1));
                const high = unsigned ? 2 ** bits - 1 : 2 ** (bits - 1) - 1;
                packedOp(state, dst, src, isMm, element, !unsigned, adding ? add : subtract,
                    address, low, high);
                return true;
            }
            packedOp(state, dst, src, isMm, element, false, adding ? add : subtract, address);
            return true;
        }
        case 'pcmpeqb': case 'pcmpeqw': case 'pcmpeqd':
        case 'pcmpgtb': case 'pcmpgtw': case 'pcmpgtd':
        {
            const element = op.endsWith('b') ? 1 : op.endsWith('w') ? 2 : 4;
            const equal = op.startsWith('pcmpeq');
            packedOp(state, dst, src, isMm, element, !equal,
                equal ? equalMask : greaterMask, address);
            return true;
        }
        case 'pmullw': case 'pminub': case 'pmaxub': case 'pminsw': case 'pmaxsw':
        case 'pavgb': case 'pavgw':
        {
            if (op === 'pmullw')
            {
                packedOp(state, dst, src, isMm, 2, false, multiply, address);
            }
            else if (op === 'pminub')
            {
                packedOp(state, dst, src, isMm, 1, false, Math.min, address);
            }
            else if (op === 'pmaxub')
            {
                packedOp(state, dst, src, isMm, 1, false, Math.max, address);
            }
            else if (op === 'pminsw')
            {
                packedOp(state, dst, src, isMm, 2, true, Math.min, address);
            }
            else if (op === 'pmaxsw')
            {
                packedOp(state, dst, src, isMm, 2, true, Math.max, address);
            }
            else
            {
                const element = op === 'pavgb' ? 1 : 2;
                packedOp(state, dst, src, isMm, element, false, average, address);
            }
            return true;
        }
        case 'pmaddwd':
        {
            const width = isMm ? 8 : 16;
            const left = readVector(state, dst, width, address);
            const right = readVector(state, src, width, address);
            const out = cleared();
            for (let i = 0; i < width / 4; i++)
            {
                let sum = 0;
                for (let k = 0; k < 2; k++)
                {
                    const at = i * 4 + k * 2;
                    sum += i16At(left, at) * i16At(right, at);
                }
                putU32(out, i * 4, sum);
            }
            writeVector(state, dst, width, address, out);
            return true;
        }
        case 'pmulhw': case 'pmulhuw':
        {
            const signed = op === 'pmulhw';
            const width = isMm ? 8 : 16;
            const left = readVector(state, dst, width, address);
            const right = readVector(state, src, width, address);
            const out = cleared();
            for (let i = 0; i < width / 2; i++)
            {
                const at = i * 2;
                const x = signed ? i16At(left, at) : u16At(left, at);
                const y = signed ? i16At(right, at) : u16At(right, at);
                putU16(out, at, signed ? x * y >> 16 : x * y >>> 16);
            }
            writeVector(state, dst, width, address, out);
            return true;
        }
        case 'pmuludq':
        {
            const width = isMm ? 8 : 16;
            const left = readVector(state, dst, width, address);
            const right = readVector(state, src, width, address);
            const out = cleared();
            for (let i = 0; i < (isMm ? 1 : 2); i++)
            {
                const first = BigInt(u32At(left, i * 8));
                const second = BigInt(u32At(right, i * 8));
                putU64(out, i * 8, first * second);
            }
            writeVector(state, dst, width, address, out);
            return true;
        }
        case 'psadbw':
        {
            const width = isMm ? 8 : 16;
            const left = readVector(state, dst, width, address);
            const right = readVector(state, src, width, address);
            const out = cleared();
            for (let half = 0; half < width; half += 8)
            {
                let sum = 0;
                for (let i = 0; i < 8; i++)
                {
                    sum += Math.abs(left[half + i] - right[half + i]);
                }
                putU16(out, half, sum);
            }
            writeVector(state, dst, width, address, out);
            return true;
        }
        case 'punpcklbw': case 'punpcklwd': case 'punpckldq': case 'punpcklqdq':
        case 'punpckhbw': case 'punpckhwd': case 'punpckhdq': case 'punpckhqdq':
            packedUnpack(state, op, dst, src, isMm, address);
            return true;
        case 'packsswb': case 'packuswb': case 'packssdw':
            packedPack(state, op, dst, src, isMm, address);
            return true;
        case 'psllw': case 'pslld': case 'psllq': case 'psrlw': case 'psrld': case 'psrlq':
        case 'psraw': case 'psrad':
            packedShift(state, instruction, isMm, address);
            return true;
        case 'pslldq': case 'psrldq':
        {
            const count = Math.min(/** @type {number} */ (src.value), 16);
            const source = readVector(state, dst, 16, address);
            const out = cleared();
            for (let i = 0; i < 16; i++)
            {
                const from = op === 'pslldq' ? i - count : i + count;
                out[i] = from >= 0 && from < 16 ? source[from] : 0;
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'pmovmskb':
        {
            const bytes = readVector(state, src, isMm ? 8 : 16, address);
            let mask = 0;
            for (let i = 0; i < (isMm ? 8 : 16); i++)
            {
                mask |= (bytes[i] >> 7 & 1) << i;
            }
            state.reg[lowWord(state, /** @type {number} */ (dst.reg))] = mask >>> 0;
            return true;
        }
        case 'pextrw':
        {
            if (dst.kind === 'mem')
            {
                // SSE4.1's form into memory (0F 3A 15).
                return evaluateExtensions(instruction, state, address);
            }
            const slot = /** @type {number} */ (imm.value) & (isMm ? 3 : 7);
            const bytes = readVector(state, src, isMm ? 8 : 16, address);
            state.reg[lowWord(state, /** @type {number} */ (dst.reg))] = u16At(bytes, slot * 2);
            return true;
        }
        case 'pinsrw':
        {
            const width = isMm ? 8 : 16;
            const slot = /** @type {number} */ (imm.value) & (isMm ? 3 : 7);
            const out = readVector(state, dst, width, address);
            putU16(out, slot * 2, u16At(readVector(state, src, 2, address), 0));
            writeVector(state, dst, width, address, out);
            return true;
        }
        case 'pshufw':
        {
            const s = /** @type {number} */ (imm.value);
            const source = readVector(state, src, 8, address);
            const out = cleared();
            for (let i = 0; i < 4; i++)
            {
                putU16(out, i * 2, u16At(source, (s >> (i * 2) & 3) * 2));
            }
            writeVector(state, dst, 8, address, out);
            return true;
        }
        case 'pshufd':
        {
            const s = /** @type {number} */ (imm.value);
            const source = readVector(state, src, 16, address);
            const out = cleared();
            for (let i = 0; i < 4; i++)
            {
                putU32(out, i * 4, u32At(source, (s >> (i * 2) & 3) * 4));
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'pshuflw': case 'pshufhw':
        {
            const s = /** @type {number} */ (imm.value);
            const base = op === 'pshuflw' ? 0 : 4;
            const source = readVector(state, src, 16, address);
            const out = nextVector();
            out.set(source);
            for (let i = 0; i < 4; i++)
            {
                putU16(out, (base + i) * 2, u16At(source, (base + (s >> (i * 2) & 3)) * 2));
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'maskmovq': case 'maskmovdqu':
        {
            const width = op === 'maskmovdqu' ? 16 : 8;
            const data = readVector(state, dst, 16, address);
            const mask = readVector(state, src, 16, address);
            const at = address(lineOperand(instruction.prefixes, lowWord(state, 1) === 2));
            state.memory.probeStore?.(at, width);
            for (let i = 0; i < width; i++)
            {
                const old = state.memory.read(at + i, 1);
                state.memory.write(at + i, 1, mask[i] & 0x80 ? data[i] : old);
            }
            return true;
        }

        default:
            return evaluateExtensions(instruction, state, address);
    }
}

/** A signed byte. @param {Uint8Array} bytes @param {number} at */
const i8At = (bytes, at)=>bytes[at] << 24 >> 24;
/** Signed saturation to a word. @param {number} value */
const saturateWord = value=>Math.max(-32768, Math.min(32767, value));

/**
 * A float lane of a rounding to an integer value (`roundps` and the rest): by
 * the immediate's mode, or MXCSR's when its bit 2 is set; a zero keeps its
 * sign, a NaN goes as every SSE NaN goes (`putLane`).
 *
 * @param {import('./ir.js').EvalState} state @param {number} value @param {number} imm
 */
function roundLane(state, value, imm){
    if (!Number.isFinite(value))
    {
        return value;
    }
    const mode = (imm & 4) !== 0 ? state.mxcsr >>> 13 & 3 : imm & 3;
    const rounded = mode === 1 ? Math.floor(value) : mode === 2 ? Math.ceil(value)
        : mode === 3 ? Math.trunc(value) : roundNearest(value);
    // -0.3 rounds to -0, as the processor answers.
    return rounded === 0 ? (value < 0 || Object.is(value, -0) ? -0 : 0) : rounded;
}

/**
 * The string compares' (`pcmpestri` and the rest) answer, as the SDM's
 * PCMPxSTRx operation describes it: the elements of each operand by the
 * immediate's format, the valid ones by the explicit lengths or the first null,
 * the aggregation into IntRes1, the polarity into IntRes2, and the flags.
 *
 * @param {Uint8Array} a  the first operand, the register
 * @param {Uint8Array} b  the second, register or memory
 * @param {number} imm
 * @param {number | null} lengthA  EAX, or null for the implicit length
 * @param {number | null} lengthB  EDX, or null
 * @returns {{ result: number, count: number, flags: number }}
 */
function stringCompare(a, b, imm, lengthA, lengthB){
    const words = (imm & 1) !== 0;
    const signed = (imm & 2) !== 0;
    const count = words ? 8 : 16;
    /** @param {Uint8Array} bytes @param {number} i */
    const element = (bytes, i)=>words ? (signed ? i16At(bytes, i * 2) : u16At(bytes, i * 2))
        : (signed ? i8At(bytes, i) : bytes[i]);
    /** @param {Uint8Array} bytes @param {number | null} given */
    const valid = (bytes, given)=>{
        if (given !== null)
        {
            // The absolute value of the register, saturated to the element count.
            const magnitude = given === -2147483648 ? count : Math.abs(given);
            return Math.min(magnitude, count);
        }
        for (let i = 0; i < count; i++)
        {
            if (element(bytes, i) === 0)
            {
                return i;
            }
        }
        return count;
    };
    const la = valid(a, lengthA);
    const lb = valid(b, lengthB);
    const aggregation = imm >> 2 & 3;
    /** BoolRes[i][j]: element i of a against element j of b, with the invalid-element rules. */
    const compare = (/** @type {number} */ i, /** @type {number} */ j)=>{
        const av = i < la;
        const bv = j < lb;
        const x = element(a, i);
        const y = element(b, j);
        switch (aggregation)
        {
            case 0: // equal any
                return av && bv ? x === y : false;
            case 1: // ranges: a's even element <= b, b <= a's odd element
                if (!av || !bv)
                {
                    return false;
                }
                return (i & 1) === 0 ? y >= x : y <= x;
            case 2: // equal each
                if (!av && !bv)
                {
                    return true;
                }
                return av && bv ? x === y : false;
            default: // equal ordered
                if (!av)
                {
                    return true;
                }
                return bv ? x === y : false;
        }
    };
    let result1 = 0;
    for (let j = 0; j < count; j++)
    {
        let bit = 0;
        if (aggregation === 0)
        {
            for (let i = 0; i < count; i++)
            {
                bit |= compare(i, j) ? 1 : 0;
            }
        }
        else if (aggregation === 1)
        {
            for (let i = 0; i < count; i += 2)
            {
                bit |= compare(i, j) && compare(i + 1, j) ? 1 : 0;
            }
        }
        else if (aggregation === 2)
        {
            bit = compare(j, j) ? 1 : 0;
        }
        else
        {
            bit = 1;
            for (let i = 0, k = j; i < count - j; i++, k++)
            {
                bit &= compare(i, k) ? 1 : 0;
            }
        }
        result1 |= bit << j;
    }
    const all = (1 << count) - 1;
    const polarity = imm >> 4 & 3;
    const result2 = polarity === 1 ? ~result1 & all
        : polarity === 3 ? (result1 ^ ((1 << lb) - 1)) & all : result1;
    const flags = (result2 !== 0 ? CF : 0) | (lb < count ? ZF : 0) | (la < count ? SF : 0)
        | ((result2 & 1) !== 0 ? OF : 0);
    return { result: result2, count, flags };
}

/** @param {import('./ir.js').EvalState} state
 * @param {import('./decode/decoder.js').Instruction} instruction @param {number} flags */
function writeFlags(state, instruction, flags){
    const written = flagsDefined(instruction);
    state.eflags = (state.eflags & ~written | flags & written) >>> 0;
}

/**
 * SSSE3, SSE4.1 and SSE4.2 (the three-byte maps, `table.js`), as the SDM's
 * operation sections describe each.
 *
 * @param {import('./decode/decoder.js').Instruction} instruction
 * @param {import('./ir.js').EvalState} state
 * @param {(operand: import('./decode/decoder.js').Operand) => number} address
 * @returns {boolean}
 */
function evaluateExtensions(instruction, state, address){
    const { op, operands } = instruction;
    const [dst, src, imm] = operands;
    const mm = dst?.kind === 'mm';
    const width = mm ? 8 : 16;
    switch (op)
    {
        case 'pshufb':
        {
            const left = readVector(state, dst, width, address);
            const right = readVector(state, src, width, address);
            const out = cleared();
            for (let i = 0; i < width; i++)
            {
                out[i] = (right[i] & 0x80) !== 0 ? 0 : left[right[i] & (width - 1)];
            }
            writeVector(state, dst, width, address, out);
            return true;
        }
        case 'phaddw': case 'phaddd': case 'phaddsw': case 'phsubw': case 'phsubd': case 'phsubsw':
        {
            const dword = op.endsWith('d');
            const element = dword ? 4 : 2;
            const subtracting = op.startsWith('phsub');
            const saturate = op.endsWith('sw');
            const left = readVector(state, dst, width, address);
            const right = readVector(state, src, width, address);
            const out = cleared();
            const pairs = width / element / 2;
            for (let half = 0; half < 2; half++)
            {
                const bytes = half === 0 ? left : right;
                for (let i = 0; i < pairs; i++)
                {
                    const at = i * 2 * element;
                    const x = dword ? i32At(bytes, at) : i16At(bytes, at);
                    const y = dword ? i32At(bytes, at + element) : i16At(bytes, at + element);
                    const sum = subtracting ? x - y : x + y;
                    const to = (half * pairs + i) * element;
                    if (dword)
                    {
                        putU32(out, to, sum);
                    }
                    else
                    {
                        putU16(out, to, saturate ? saturateWord(sum) : sum);
                    }
                }
            }
            writeVector(state, dst, width, address, out);
            return true;
        }
        case 'pmaddubsw':
        {
            const left = readVector(state, dst, width, address);
            const right = readVector(state, src, width, address);
            const out = cleared();
            for (let i = 0; i < width; i += 2)
            {
                putU16(out, i, saturateWord(left[i] * i8At(right, i)
                    + left[i + 1] * i8At(right, i + 1)));
            }
            writeVector(state, dst, width, address, out);
            return true;
        }
        case 'psignb': case 'psignw': case 'psignd':
        {
            const element = op === 'psignb' ? 1 : op === 'psignw' ? 2 : 4;
            packedOp(state, dst, src, mm, element, true,
                signedBy, address);
            return true;
        }
        case 'pmulhrsw':
            packedOp(state, dst, src, mm, 2, true, roundedProduct, address);
            return true;
        case 'pabsb': case 'pabsw': case 'pabsd':
        {
            const element = op === 'pabsb' ? 1 : op === 'pabsw' ? 2 : 4;
            const source = readVector(state, src, width, address);
            const out = cleared();
            for (let i = 0; i < width; i += element)
            {
                const value = element === 1 ? i8At(source, i) : element === 2 ? i16At(source, i)
                    : i32At(source, i);
                const magnitude = Math.abs(value);
                if (element === 1)
                {
                    out[i] = magnitude & 0xff;
                }
                else if (element === 2)
                {
                    putU16(out, i, magnitude);
                }
                else
                {
                    putU32(out, i, magnitude);
                }
            }
            writeVector(state, dst, width, address, out);
            return true;
        }
        case 'palignr':
        {
            // The destination above the source, shifted right by the immediate's bytes.
            const shift = /** @type {number} */ (imm.value) & 0xff;
            const left = readVector(state, dst, width, address);
            const right = readVector(state, src, width, address);
            const out = cleared();
            for (let i = 0; i < width; i++)
            {
                const at = i + shift;
                out[i] = at < width ? right[at] : at < 2 * width ? left[at - width] : 0;
            }
            writeVector(state, dst, width, address, out);
            return true;
        }
        case 'pblendvb': case 'blendvps': case 'blendvpd': case 'blendps': case 'blendpd':
        case 'pblendw':
        {
            const element = op === 'pblendvb' ? 1 : op === 'pblendw' ? 2
                : op.endsWith('pd') ? 8 : 4;
            const left = readVector(state, dst, 16, address);
            const right = readVector(state, src, 16, address);
            const mask = op.includes('blendv') ? readVector(state, operands[2], 16, address) : null;
            const selector = /** @type {number} */ (imm?.value ?? 0);
            for (let i = 0; i < 16 / element; i++)
            {
                const take = mask !== null ? (mask[i * element + element - 1] & 0x80) !== 0
                    : (selector >> i & 1) !== 0;
                if (take)
                {
                    putBytes(left, i * element, right, i * element, element);
                }
            }
            writeVector(state, dst, 16, address, left);
            return true;
        }
        case 'ptest':
        {
            const left = readVector(state, dst, 16, address);
            const right = readVector(state, src, 16, address);
            let and = 0;
            let andNot = 0;
            for (let i = 0; i < 16; i++)
            {
                and |= left[i] & right[i];
                andNot |= ~left[i] & right[i] & 0xff;
            }
            writeFlags(state, instruction, (and === 0 ? ZF : 0) | (andNot === 0 ? CF : 0));
            return true;
        }
        case 'pmovsxbw': case 'pmovsxbd': case 'pmovsxbq': case 'pmovsxwd': case 'pmovsxwq':
        case 'pmovsxdq': case 'pmovzxbw': case 'pmovzxbd': case 'pmovzxbq': case 'pmovzxwd':
        case 'pmovzxwq': case 'pmovzxdq':
        {
            const signed = op[4] === 's';
            const sizes = { b: 1, w: 2, d: 4, q: 8 };
            const from = sizes[/** @type {'b' | 'w' | 'd'} */ (op[6])];
            const to = sizes[/** @type {'w' | 'd' | 'q'} */ (op[7])];
            const lanes = 16 / to;
            const source = readVector(state, src, lanes * from, address);
            const out = cleared();
            for (let i = 0; i < lanes; i++)
            {
                const value = from === 1 ? (signed ? i8At(source, i) : source[i])
                    : from === 2 ? (signed ? i16At(source, i * 2) : u16At(source, i * 2))
                        : (signed ? i32At(source, i * 4) : u32At(source, i * 4));
                for (let k = 0; k < to; k++)
                {
                    out[i * to + k] = k < 4 ? value >> (k * 8) & 0xff
                        : (value < 0 ? 0xff : 0);
                }
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'pmuldq':
        {
            const left = readVector(state, dst, 16, address);
            const right = readVector(state, src, 16, address);
            const out = cleared();
            for (let i = 0; i < 2; i++)
            {
                putU64(out, i * 8, BigInt(i32At(left, i * 8)) * BigInt(i32At(right, i * 8)));
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'pcmpeqq': case 'pcmpgtq':
        {
            const left = readVector(state, dst, 16, address);
            const right = readVector(state, src, 16, address);
            const out = cleared();
            for (let i = 0; i < 2; i++)
            {
                const x = BigInt.asIntN(64, u64At(left, i * 8));
                const y = BigInt.asIntN(64, u64At(right, i * 8));
                if (op === 'pcmpeqq' ? x === y : x > y)
                {
                    out.fill(0xff, i * 8, i * 8 + 8);
                }
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'packusdw':
        {
            const left = readVector(state, dst, 16, address);
            const right = readVector(state, src, 16, address);
            const out = cleared();
            for (let half = 0; half < 2; half++)
            {
                const bytes = half === 0 ? left : right;
                for (let i = 0; i < 4; i++)
                {
                    putU16(out, (half * 4 + i) * 2, Math.max(0, Math.min(0xffff,
                        i32At(bytes, i * 4))));
                }
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'pminsb': case 'pmaxsb':
            packedOp(state, dst, src, false, 1, true, op === 'pminsb' ? Math.min : Math.max,
                address);
            return true;
        case 'pminsd': case 'pmaxsd':
            packedOp(state, dst, src, false, 4, true, op === 'pminsd' ? Math.min : Math.max,
                address);
            return true;
        case 'pminuw': case 'pmaxuw':
            packedOp(state, dst, src, false, 2, false, op === 'pminuw' ? Math.min : Math.max,
                address);
            return true;
        case 'pminud': case 'pmaxud':
            packedOp(state, dst, src, false, 4, false, op === 'pminud' ? Math.min : Math.max,
                address);
            return true;
        case 'pmulld':
            packedOp(state, dst, src, false, 4, true, Math.imul, address);
            return true;
        case 'phminposuw':
        {
            const source = readVector(state, src, 16, address);
            let at = 0;
            for (let i = 1; i < 8; i++)
            {
                if (u16At(source, i * 2) < u16At(source, at * 2))
                {
                    at = i;
                }
            }
            const out = cleared();
            putU16(out, 0, u16At(source, at * 2));
            putU16(out, 2, at);
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'movntdqa':
            writeVector(state, dst, 16, address, readVector(state, src, 16, address));
            return true;
        case 'roundps': case 'roundpd': case 'roundss': case 'roundsd':
        {
            const double = op.endsWith('pd') || op.endsWith('sd');
            const scalar = op.endsWith('ss') || op.endsWith('sd');
            const size = double ? 8 : 4;
            const left = readVector(state, dst, 16, address);
            const right = readVector(state, src, scalar ? size : 16, address);
            const out = left;
            const how = /** @type {number} */ (imm.value);
            for (let i = 0; i < (scalar ? 1 : 16 / size); i++)
            {
                const value = double ? f64At(right, i * size) : f32At(right, i * size);
                putLane(out, i * size, roundLane(state, value, how), double, right, i * size);
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'dpps': case 'dppd':
        {
            const double = op === 'dppd';
            const size = double ? 8 : 4;
            const lanes = 16 / size;
            const how = /** @type {number} */ (imm.value);
            const left = readVector(state, dst, 16, address);
            const right = readVector(state, src, 16, address);
            const products = cleared();
            const out = cleared();
            const get = double ? f64At : f32At;
            for (let i = 0; i < lanes; i++)
            {
                if ((how >> (4 + i) & 1) !== 0)
                {
                    const at = i * size;
                    putLane(products, at, get(left, at) * get(right, at), double, left, at, right);
                }
            }
            // The order matters when two NaNs have different payloads.
            const pairs = nextVector();
            for (let i = 0; i < lanes; i++)
            {
                const x = (double ? i : i ^ 1) * size;
                const y = (double ? i ^ 1 : i) * size;
                putLane(pairs, i * size, get(products, x) + get(products, y), double,
                    products, x, products, y);
            }
            for (let i = 0; i < lanes; i++)
            {
                if ((how >> i & 1) === 0)
                {
                    continue;
                }
                const at = i * size;
                if (double)
                {
                    putBytes(out, at, pairs, at, size);
                }
                else
                {
                    const other = (i ^ 2) * size;
                    putLane(out, at, f32At(pairs, at) + f32At(pairs, other), false,
                        pairs, at, pairs, other);
                }
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'mpsadbw':
        {
            const how = /** @type {number} */ (imm.value);
            const left = readVector(state, dst, 16, address);
            const right = readVector(state, src, 16, address);
            const from = (how >> 2 & 1) * 4;
            const block = (how & 3) * 4;
            const out = cleared();
            for (let i = 0; i < 8; i++)
            {
                let sum = 0;
                for (let j = 0; j < 4; j++)
                {
                    sum += Math.abs(left[from + i + j] - right[block + j]);
                }
                putU16(out, i * 2, sum);
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'pextrb': case 'pextrw': case 'pextrd': case 'extractps':
        {
            const element = op === 'pextrb' ? 1 : op === 'pextrw' ? 2 : 4;
            const source = readVector(state, src, 16, address);
            const at = (/** @type {number} */ (imm.value) & (16 / element - 1)) * element;
            const value = cleared();
            putBytes(value, 0, source, at, element);
            if (dst.kind === 'reg')
            {
                // The register whole, zero-extended.
                writeVector(state, { ...dst, size: 4 }, 4, address, value);
            }
            else
            {
                writeVector(state, dst, element, address, value);
            }
            return true;
        }
        case 'pinsrb': case 'pinsrd':
        {
            const element = op === 'pinsrb' ? 1 : 4;
            const out = readVector(state, dst, 16, address);
            const value = readVector(state, src, element, address);
            const at = (/** @type {number} */ (imm.value) & (16 / element - 1)) * element;
            putBytes(out, at, value, 0, element);
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'insertps':
        {
            const how = /** @type {number} */ (imm.value);
            const out = readVector(state, dst, 16, address);
            // A register source gives the dword the immediate's bits 7:6 name; memory, its one.
            const source = readVector(state, src, src.kind === 'mem' ? 4 : 16, address);
            const from = src.kind === 'mem' ? 0 : (how >> 6 & 3) * 4;
            putBytes(out, (how >> 4 & 3) * 4, source, from, 4);
            for (let i = 0; i < 4; i++)
            {
                if ((how >> i & 1) !== 0)
                {
                    out.fill(0, i * 4, i * 4 + 4);
                }
            }
            writeVector(state, dst, 16, address, out);
            return true;
        }
        case 'pcmpestri': case 'pcmpestrm': case 'pcmpistri': case 'pcmpistrm':
        {
            const explicit = op.startsWith('pcmpe');
            const how = /** @type {number} */ (imm.value);
            const left = readVector(state, dst, 16, address);
            const right = readVector(state, src, 16, address);
            const { result, count, flags } = stringCompare(left, right, how,
                explicit ? state.reg[0] | 0 : null,
                explicit ? state.reg[lowWord(state, 2)] | 0 : null);
            if (op.endsWith('i'))
            {
                // The least significant set bit's index, or the most's; the count when none.
                let index = count;
                if (result !== 0)
                {
                    index = 31 - Math.clz32((how & 0x40) !== 0 ? result : result & -result);
                }
                state.reg[lowWord(state, 1)] = index >>> 0;
            }
            else
            {
                const out = cleared();
                if ((how & 0x40) !== 0)
                {
                    // A mask of elements: each set bit's element all ones.
                    const element = count === 8 ? 2 : 1;
                    for (let i = 0; i < count; i++)
                    {
                        if ((result >> i & 1) !== 0)
                        {
                            out.fill(0xff, i * element, (i + 1) * element);
                        }
                    }
                }
                else
                {
                    putU16(out, 0, result);
                }
                writeVector(state, { kind: 'xmm', size: 16, reg: 0 }, 16, address, out);
            }
            writeFlags(state, instruction, flags);
            return true;
        }
        default:
            return false;
    }
}

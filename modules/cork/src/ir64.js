/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The pure model of what an x86-64 instruction does, as `ir.js` is for
 * 32-bit code: registers in, registers out, every flag computed eagerly by
 * the architecture's definition. It is the reference the 64-bit interpreter
 * and translator are judged against, and is itself judged against the
 * processor (`x64-corpus.json.gz`, made by `tools/generators/x64-corpus.mjs` on real
 * hardware).
 *
 * Values are BigInts throughout, so a 64-bit register, address or product is
 * exact; speed is not its job. What long mode changes from 32-bit code is
 * written once here: sixteen registers, a 32-bit result zero-extending its
 * register while an 8- or 16-bit one merges, 64-bit stack operations and
 * branches, RIP-relative addresses, the address-size prefix narrowing an
 * address to 32 bits, FS and GS as the only segments with a base. A fault
 * leaves the state as it was before the instruction: every memory access an
 * instruction makes is done before any register it changes is written.
 *
 * SSE goes to the 32-bit model's own (`ir-simd.js`) through a view of this
 * state, where the vector registers and memory are the same and a dword
 * general register is written zero-extended; the forms with a 64-bit general
 * operand, which 32-bit code has no encoding for, are modelled here. x87 goes
 * to the 32-bit model's own (`ir-x87.js`) the same way: the registers, control
 * and status words are the same at either width, and only `fnstsw ax` writes a
 * general register. MMX is not modelled yet.
 */

import { CS, SELECTORS, SS, USER_FLAGS } from './decode/table.js';
import { AF, CF, DF, OF, PF, SF, ZF } from './decode/flag-bits.js';
import { flagsDefined } from './decode/flag-word.js';
import { Fault, Unsupported, WORK_ELEMENTS, chargeWork, condition } from './ir.js';
import { SYSTEM_TABLES_64, cpuidLeaf, systemWord, topologyOf } from './cpuid.js';
import { evaluateSimd, isSimdOp, mmxState, storeVector } from './ir-simd.js';
import { evaluateX87, fxrstor, fxsave, isX87Op } from './ir-x87.js';

const ARITH = CF | PF | AF | ZF | SF | OF;
/** IF, set for a user-mode program and not its to change. */
const IF = 1 << 9;

/** The SSE instructions whose 16-byte memory operand need not be aligned. */
const UNALIGNED = new Set(['movups', 'movupd', 'movdqu', 'lddqu', 'maskmovdqu', 'pcmpestri',
    'pcmpestrm', 'pcmpistri', 'pcmpistrm']);

// A BigInt shift makes a new value even when the operand width never changes.
const masks = Array.from({ length: 17 }, (_, i)=>(1n << BigInt(i * 8)) - 1n);
const signs = masks.map(mask=>(mask + 1n) >> 1n);

/** @param {number} size */
const maskOf = size=>masks[size];
/** @param {number} size */
const signOf = size=>signs[size];

/**
 * @typedef {Object} Memory64
 * @property {(address: bigint, size: number) => bigint} read   unsigned, little-endian;
 *     throws a `Fault` where nothing is mapped
 * @property {(address: bigint, size: number, value: bigint) => void} write
 * @property {(address: bigint, size: number) => void} [probeStore]  faults as a store of
 *     `size` bytes there would, and stores nothing
 */

/**
 * @typedef {Object} State64
 * @property {BigUint64Array} r    the sixteen general registers, rax..r15
 * @property {bigint} rip
 * @property {number} rflags
 * @property {bigint} fsBase
 * @property {bigint} gsBase
 * @property {Uint32Array} xmm     the sixteen XMM registers, four words each
 * @property {number} mxcsr
 * @property {Memory64} memory
 * @property {typeof storeVector} storeVector
 * @property {boolean} halted
 * @property {number} retired
 * @property {number[]} trapped    the values written to the trap port, in order
 * @property {number} [until]  the count of retired at which the run's budget is spent
 * @property {number} [work]  charged to the budget past what retired (`chargeWork`), all told
 * @property {boolean} [stepping]  TF is set: a repeated string instruction does one round
 * @property {boolean} [shadow]    the last segment register loaded was SS, after which no
 *     debug exception comes until one instruction more
 * @property {{ trapPort: number, read: (port: number, size: number) => number,
 *     write: (port: number, size: number, value: number) => void }} [ports]
 *     the machine's I/O ports; absent, every `out` is a trap-port write
 * @property {X87State} [x87]  the x87 unit, where the state holds it itself
 * @property {() => X87State} [loadX87]  else the unit as the state's block holds it
 * @property {(unit: X87State) => void} [storeX87]  written back after an x87 instruction
 * @property {() => number} [rdtsc]  a whole count below 2^53
 * @property {{ processors?: number, processor?: number }} [layout]
 * @property {number} [processor]
 */

/**
 * @typedef {Object} X87State
 * @property {number} top
 * @property {number} empty
 * @property {number} status
 * @property {number} control
 * @property {Float64Array} f80
 * @property {BigInt64Array} f80bits
 * @property {Uint32Array} f80words  MMX reads the same registers a word at a time.
 * @property {number} x87Exact  Which quadwords are still exact after fild.
 * @property {BigInt64Array} x87Shadow
 */

/** The unit as `fninit` leaves it. @returns {X87State} */
export function freshX87(){
    const bytes = new ArrayBuffer(64);
    return { top: 0, empty: 0xff, status: 0, control: 0x37f, f80: new Float64Array(bytes),
        f80bits: new BigInt64Array(bytes), f80words: new Uint32Array(bytes), x87Exact: 0,
        x87Shadow: new BigInt64Array(8) };
}

/**
 * A fresh state: registers clear, the flags as a user-mode program first
 * sees them (IF and the reserved bit 1 set).
 *
 * @param {Memory64} memory
 * @param {{ rip?: bigint, rsp?: bigint, fsBase?: bigint, gsBase?: bigint }} [start]
 * @returns {State64}
 */
export function createState64(memory, { rip = 0n, rsp = 0n, fsBase = 0n, gsBase = 0n } = {}){
    const r = new BigUint64Array(16);
    r[4] = rsp;
    return { r, rip, rflags: IF | 2, fsBase, gsBase, xmm: new Uint32Array(64), mxcsr: 0x1f80,
        x87: freshX87(), memory, storeVector, halted: false, retired: 0, trapped: [] };
}

/** @param {bigint} value */
function parity(value){
    let bits = Number(value & 0xffn);
    bits ^= bits >> 4;
    bits ^= bits >> 2;
    bits ^= bits >> 1;
    return (bits & 1) === 0 ? PF : 0;
}

/** ZF, SF and PF of a result already masked to `size`. @param {bigint} result @param {number} size */
function resultFlags(result, size){
    return (result === 0n ? ZF : 0) | ((result & signOf(size)) !== 0n ? SF : 0) | parity(result);
}

/**
 * `a + b + carry` at `size` bytes and its flags.
 *
 * @param {bigint} a @param {bigint} b @param {number} carry @param {number} size
 */
function addFlags64(a, b, carry, size){
    const mask = maskOf(size);
    const sum = (a & mask) + (b & mask) + BigInt(carry);
    const result = sum & mask;
    const flags = (sum > mask ? CF : 0)
        | (((a ^ result) & (b ^ result) & signOf(size)) !== 0n ? OF : 0)
        | (((a ^ b ^ result) & 0x10n) !== 0n ? AF : 0)
        | resultFlags(result, size);
    return { result, flags };
}

/**
 * `a - b - borrow` at `size` bytes and its flags.
 *
 * @param {bigint} a @param {bigint} b @param {number} borrow @param {number} size
 */
function subFlags64(a, b, borrow, size){
    const mask = maskOf(size);
    const difference = (a & mask) - (b & mask) - BigInt(borrow);
    const result = difference & mask;
    const flags = (difference < 0n ? CF : 0)
        | (((a ^ b) & (a ^ result) & signOf(size)) !== 0n ? OF : 0)
        | (((a ^ b ^ result) & 0x10n) !== 0n ? AF : 0)
        | resultFlags(result, size);
    return { result, flags };
}

/**
 * The linear address of a memory operand: base, index and displacement at the
 * address size, then FS's or GS's base.
 *
 * @param {State64} state @param {import('./decode/decoder.js').Operand} operand
 * @param {boolean} [linear]  false for lea
 */
function operandAddress64(state, operand, linear = true){
    let value;
    if (operand.rip)
    {
        value = BigInt(/** @type {number} */ (operand.disp));
    }
    else
    {
        value = BigInt(operand.disp ?? 0);
        if ((operand.base ?? -1) >= 0)
        {
            value += state.r[/** @type {number} */ (operand.base)];
        }
        if ((operand.index ?? -1) >= 0)
        {
            value += state.r[/** @type {number} */ (operand.index)] * BigInt(operand.scale ?? 1);
        }
    }
    value = BigInt.asUintN(operand.addressSize === 32 ? 32 : 64, value);
    if (linear && operand.segment === 4)
    {
        value += state.fsBase;
    }
    else if (linear && operand.segment === 5)
    {
        value += state.gsBase;
    }
    return BigInt.asUintN(64, value);
}

/**
 * Writes `value` to register `index` at `size` bytes by long mode's rule: a
 * dword zero-extends into the whole register, a byte or a word merges.
 *
 * @param {State64} state @param {number} index @param {number} size @param {bigint} value
 * @param {boolean} [high] the byte is AH..BH
 */
function setRegister(state, index, size, value, high = false){
    if (size >= 4)
    {
        state.r[index] = value & maskOf(size);
        return;
    }
    const shift = high ? 8n : 0n;
    const mask = maskOf(size) << shift;
    state.r[index] = state.r[index] & ~mask | (value << shift & mask);
}

/**
 * Runs one decoded instruction on the state.
 *
 * @param {import('./decode/decoder.js').Instruction} instruction
 * @param {State64} state
 */
export function evaluate64(instruction, state){
    const next = BigInt(instruction.eip) + BigInt(instruction.length);
    state.retired++;
    if (isSimdOp(instruction))
    {
        simd(instruction, state);
        state.rip = next;
        return;
    }
    if (isX87Op(instruction) || instruction.op === 'fxsave' || instruction.op === 'fxrstor')
    {
        x87(instruction, state);
        state.rip = next;
        return;
    }
    integer(instruction, state, next);
}

/** @param {State64} state @param {import('./decode/decoder.js').Instruction} instruction
 * @param {import('./decode/decoder.js').Operand} operand @returns {bigint} */
function read(state, instruction, operand){
    switch (operand.kind)
    {
        case 'reg':
        {
            const word = state.r[/** @type {number} */ (operand.reg)];
            return operand.high ? word >> 8n & 0xffn : word & maskOf(operand.size);
        }
        case 'imm':
            return operand.upper !== undefined
                ? BigInt(operand.upper) << 32n | BigInt(/** @type {number} */ (operand.value) >>> 0)
                : BigInt.asUintN(operand.size * 8, BigInt(/** @type {number} */ (operand.value)));
        case 'mem':
            return state.memory.read(operandAddress64(state, operand), operand.size);
        case 'seg':
            return BigInt(SELECTORS[/** @type {number} */ (operand.reg)]);
        default:
            throw new Unsupported(`${instruction.op} ${operand.kind}`, instruction.eip);
    }
}

/** @param {State64} state @param {import('./decode/decoder.js').Instruction} instruction
 * @param {import('./decode/decoder.js').Operand} operand @param {bigint} value */
function write(state, instruction, operand, value){
    switch (operand.kind)
    {
        case 'reg':
            setRegister(state, /** @type {number} */ (operand.reg), operand.size,
                value, operand.high);
            return;
        case 'mem':
            state.memory.write(operandAddress64(state, operand), operand.size,
                value & maskOf(operand.size));
            return;
        case 'seg':
            state.shadow = operand.reg === SS;
            return;
        default:
            throw new Unsupported(`${instruction.op} ${operand.kind}`, instruction.eip);
    }
}

/** @param {State64} state @param {import('./decode/decoder.js').Instruction} instruction
 * @param {number} flags @param {number} [written] */
function setFlags(state, instruction, flags,
    written = flagsDefined(instruction))
{
    state.rflags = (state.rflags & ~written | flags & written) >>> 0;
}

/** Keep the address from before a register changes.
 * @param {State64} state @param {import('./decode/decoder.js').Operand} operand */
function pinned(state, operand){
    return operand.kind === 'mem'
        ? { ...operand, rip: /** @type {true} */ (true), segment: -1,
            addressSize: /** @type {64} */ (64), disp: Number(operandAddress64(state, operand)) }
        : operand;
}

/** A store that faults must leave rsp alone.
 * @param {State64} state @param {bigint} value @param {number} width */
function push(state, value, width){
    const at = BigInt.asUintN(64, state.r[4] - BigInt(width));
    state.memory.write(at, width, value & maskOf(width));
    state.r[4] = at;
}

/** @param {import('./decode/decoder.js').Instruction} instruction
 * @param {State64} state @param {bigint} next */
function integer(instruction, state, next){
    const { op, operands, size, prefixes } = instruction;
    const cf = (state.rflags & CF) !== 0 ? 1 : 0;

    switch (op)
    {
        case 'nop': case 'pause': case 'lfence': case 'mfence': case 'sfence': case 'prefetch':
        case 'prefetchw': case 'prefetchnta': case 'prefetcht0': case 'prefetcht1':
        case 'prefetcht2': case 'clflush':
            break;
        case 'hlt':
            state.halted = true;
            break;
        case 'mov': case 'movzx': case 'movnti':
            if (operands[1].kind === 'seg' && operands[0].kind === 'reg'
                && !instruction.prefixes.operand)
            {
                // A segment register read into a wider register clears its upper part.
                setRegister(state, /** @type {number} */ (operands[0].reg), 4,
                    read(state, instruction, operands[1]));
                break;
            }
            write(state, instruction, operands[0], read(state, instruction, operands[1]));
            break;
        case 'movsx': case 'movsxd':
        {
            const bits = operands[1].size * 8;
            write(state, instruction, operands[0], BigInt.asUintN(64,
                BigInt.asIntN(bits, read(state, instruction, operands[1]))));
            break;
        }
        case 'lea':
            write(state, instruction, operands[0], operandAddress64(state, operands[1], false));
            break;
        case 'xchg':
        {
            const a = read(state, instruction, operands[0]);
            const b = read(state, instruction, operands[1]);
            // The memory side first: a store that faults exchanges nothing.
            const [first, second] = operands[1].kind === 'mem' ? [1, 0] : [0, 1];
            write(state, instruction, operands[first], first === 0 ? b : a);
            write(state, instruction, operands[second], second === 0 ? b : a);
            break;
        }
        case 'add': case 'adc': case 'sub': case 'sbb': case 'cmp':
        {
            const a = read(state, instruction, operands[0]);
            const b = read(state, instruction, operands[1]);
            const { result, flags } = op === 'add' ? addFlags64(a, b, 0, size)
                : op === 'adc' ? addFlags64(a, b, cf, size)
                    : op === 'sbb' ? subFlags64(a, b, cf, size)
                        : subFlags64(a, b, 0, size);
            if (op !== 'cmp')
            {
                write(state, instruction, operands[0], result);
            }
            setFlags(state, instruction, flags);
            break;
        }
        case 'xadd':
        {
            const a = read(state, instruction, operands[0]);
            const { result, flags } = addFlags64(a, read(state, instruction, operands[1]), 0, size);
            // The destination where it was before the source register changes.
            const destination = pinned(state, operands[0]);
            if (destination.kind === 'mem')
            {
                write(state, instruction, destination, result);
                write(state, instruction, operands[1], a);
            }
            else
            {
                write(state, instruction, operands[1], a);
                write(state, instruction, destination, result);
            }
            setFlags(state, instruction, flags);
            break;
        }
        case 'and': case 'or': case 'xor': case 'test':
        {
            const a = read(state, instruction, operands[0]);
            const b = read(state, instruction, operands[1]);
            const result = (op === 'and' || op === 'test' ? a & b : op === 'or' ? a | b : a ^ b)
                & maskOf(size);
            if (op !== 'test')
            {
                write(state, instruction, operands[0], result);
            }
            setFlags(state, instruction, resultFlags(result, size), ARITH);
            break;
        }
        case 'inc': case 'dec': case 'neg':
        {
            const a = read(state, instruction, operands[0]);
            const { result, flags } = op === 'inc' ? addFlags64(a, 1n, 0, size)
                : op === 'dec' ? subFlags64(a, 1n, 0, size) : subFlags64(0n, a, 0, size);
            write(state, instruction, operands[0], result);
            setFlags(state, instruction, flags);
            break;
        }
        case 'not':
            write(state, instruction, operands[0],
                ~read(state, instruction, operands[0]) & maskOf(size));
            break;
        case 'shl': case 'sal': case 'shr': case 'sar':
        case 'rol': case 'ror': case 'rcl': case 'rcr':
        {
            const value = read(state, instruction, operands[0]);
            const out = shift64(op, value, Number(read(state, instruction, operands[1])),
                state.rflags, size);
            // A count of zero changes no flag, but the register is still
            // written: a dword one zero-extends.
            write(state, instruction, operands[0], out === null ? value : out.result);
            if (out !== null)
            {
                setFlags(state, instruction, out.flags, out.written);
            }
            break;
        }
        case 'shld': case 'shrd':
        {
            const a = read(state, instruction, operands[0]);
            const b = read(state, instruction, operands[1]);
            const bits = size * 8;
            const count = Number(read(state, instruction, operands[2])) & (size === 8 ? 63 : 31);
            if (count === 0)
            {
                write(state, instruction, operands[0], a);
                break;
            }
            const mask = maskOf(size);
            const n = BigInt(count);
            const wide = BigInt(bits);
            let result;
            let carry;
            if (op === 'shld')
            {
                result = (a << n | b >> wide - n) & mask;
                carry = a >> wide - n & 1n;
            }
            else
            {
                result = (a >> n | b << wide - n) & mask;
                carry = a >> n - 1n & 1n;
            }
            write(state, instruction, operands[0], result);
            setFlags(state, instruction, (carry !== 0n ? CF : 0)
                | (((a ^ result) & signOf(size)) !== 0n ? OF : 0)
                | resultFlags(result, size), ARITH);
            break;
        }
        case 'imul':
        {
            const bits = size * 8;
            if (operands.length === 1)
            {
                const product = BigInt.asIntN(bits, state.r[0] & maskOf(size))
                    * BigInt.asIntN(bits, read(state, instruction, operands[0]));
                writeWide(state, size, BigInt.asUintN(bits, product),
                    BigInt.asUintN(bits, product >> BigInt(bits)));
                setFlags(state, instruction,
                    BigInt.asIntN(bits, product) === product ? 0 : CF | OF);
                break;
            }
            const a = read(state, instruction, operands[operands.length === 3 ? 1 : 0]);
            const b = read(state, instruction, operands[operands.length === 3 ? 2 : 1]);
            const product = BigInt.asIntN(bits, a) * BigInt.asIntN(bits, b);
            write(state, instruction, operands[0], BigInt.asUintN(bits, product));
            setFlags(state, instruction,
                BigInt.asIntN(bits, product) === product ? 0 : CF | OF);
            break;
        }
        case 'mul':
        {
            const bits = BigInt(size * 8);
            const product = (state.r[0] & maskOf(size)) * read(state, instruction, operands[0]);
            const high = product >> bits;
            writeWide(state, size, product & maskOf(size), high);
            setFlags(state, instruction, high !== 0n ? CF | OF : 0);
            break;
        }
        case 'div': case 'idiv':
        {
            const bits = size * 8;
            const divisor = read(state, instruction, operands[0]);
            if (divisor === 0n)
            {
                throw new Fault(0, instruction.eip);
            }
            const dividend = size === 1 ? state.r[0] & 0xffffn
                : (state.r[2] & maskOf(size)) << BigInt(bits) | state.r[0] & maskOf(size);
            let quotient;
            let remainder;
            if (op === 'div')
            {
                quotient = dividend / divisor;
                remainder = dividend % divisor;
                if (quotient > maskOf(size))
                {
                    throw new Fault(0, instruction.eip);
                }
            }
            else
            {
                const signed = BigInt.asIntN(bits * 2, dividend);
                const by = BigInt.asIntN(bits, divisor);
                quotient = signed / by;
                remainder = signed % by;
                if (BigInt.asIntN(bits, quotient) !== quotient)
                {
                    throw new Fault(0, instruction.eip);
                }
            }
            // Every flag undefined: left as they were.
            writeWide(state, size, BigInt.asUintN(bits, quotient), BigInt.asUintN(bits, remainder));
            break;
        }
        case 'crc32':
        {
            // CRC-32C (the Castagnoli polynomial, reflected: 0x82F63B78) of the
            // source's bytes, low first -- a quadword's all eight under REX.W --
            // over the destination's low dword, no inversion before or after (the
            // SDM's CRC32); a 32-bit result, zero-extended as any dword write is.
            let crc = Number(state.r[/** @type {number} */ (operands[0].reg)] & 0xffffffffn);
            const value = read(state, instruction, operands[1]);
            for (let i = 0; i < operands[1].size; i++)
            {
                crc ^= Number(value >> BigInt(i * 8) & 0xffn);
                for (let bit = 0; bit < 8; bit++)
                {
                    crc = (crc >>> 1 ^ (crc & 1 ? 0x82f63b78 : 0)) >>> 0;
                }
            }
            state.r[/** @type {number} */ (operands[0].reg)] = BigInt(crc >>> 0);
            break;
        }
        case 'popcnt':
        {
            let value = read(state, instruction, operands[1]);
            let count = 0n;
            for (; value !== 0n; value >>= 1n)
            {
                count += value & 1n;
            }
            write(state, instruction, operands[0], count);
            setFlags(state, instruction, count === 0n ? ZF : 0, ARITH);
            break;
        }
        case 'bsf': case 'bsr':
        {
            const value = read(state, instruction, operands[1]);
            if (value === 0n)
            {
                // The destination is left whole, its upper half included.
                setFlags(state, instruction, ZF);
                break;
            }
            let index = op === 'bsf' ? 0 : size * 8 - 1;
            while ((value >> BigInt(index) & 1n) === 0n)
            {
                index += op === 'bsf' ? 1 : -1;
            }
            write(state, instruction, operands[0], BigInt(index));
            setFlags(state, instruction, 0);
            break;
        }
        case 'bt': case 'bts': case 'btr': case 'btc':
        {
            const bits = size * 8;
            let holder = operands[0];
            let offset = read(state, instruction, operands[1]);
            if (holder.kind === 'mem' && operands[1].kind === 'reg')
            {
                // A register bit offset reaches past the operand: the word
                // holding the bit is at the signed offset.
                const signed = BigInt.asIntN(bits, offset);
                const words = signed >= 0n ? signed / BigInt(bits) : -((-signed + BigInt(bits) - 1n) / BigInt(bits));
                const at = operandAddress64(state, holder) + words * BigInt(size);
                holder = { ...pinned(state, holder), disp: Number(at) };
                offset = signed - words * BigInt(bits);
            }
            else
            {
                offset &= BigInt(bits - 1);
            }
            const value = read(state, instruction, holder);
            const bit = 1n << offset;
            if (op !== 'bt')
            {
                write(state, instruction, holder, op === 'bts' ? value | bit
                    : op === 'btr' ? value & ~bit : value ^ bit);
            }
            setFlags(state, instruction, (value & bit) !== 0n ? CF : 0);
            break;
        }
        case 'bswap':
        {
            let value = read(state, instruction, operands[0]);
            let swapped = 0n;
            for (let i = 0; i < size; i++)
            {
                swapped = swapped << 8n | value & 0xffn;
                value >>= 8n;
            }
            write(state, instruction, operands[0], swapped);
            break;
        }
        case 'cwde':
        {
            // cbw, cwde, cdqe: the lower half of the accumulator widened into it.
            const half = size * 4;
            setRegister(state, 0, size, BigInt.asUintN(size * 8, BigInt.asIntN(half, state.r[0])));
            break;
        }
        case 'cdq':
            // cwd, cdq, cqo: the accumulator's sign into rdx.
            setRegister(state, 2, size, (state.r[0] & signOf(size)) !== 0n ? maskOf(size) : 0n);
            break;
        case 'cmpxchg':
        {
            const accumulator = state.r[0] & maskOf(size);
            const destination = read(state, instruction, operands[0]);
            const { flags } = subFlags64(accumulator, destination, 0, size);
            if (accumulator === destination)
            {
                write(state, instruction, operands[0], read(state, instruction, operands[1]));
            }
            else
            {
                // A memory destination is written back with what it held (a
                // locked read always has its write); a register one is left
                // whole, a dword's upper half included, as the processor does.
                if (operands[0].kind === 'mem')
                {
                    write(state, instruction, operands[0], destination);
                }
                setRegister(state, 0, size, destination);
            }
            setFlags(state, instruction, flags);
            break;
        }
        case 'cmpxchg8b': case 'cmpxchg16b':
        {
            const half = op === 'cmpxchg8b' ? 4 : 8;
            const at = operandAddress64(state, operands[0]);
            if (half === 8 && (at & 15n) !== 0n)
            {
                throw new Fault(13, instruction.eip);
            }
            const low = state.memory.read(at, half);
            const high = state.memory.read(at + BigInt(half), half);
            if (low === (state.r[0] & maskOf(half)) && high === (state.r[2] & maskOf(half)))
            {
                state.memory.write(at, half, state.r[3] & maskOf(half));
                state.memory.write(at + BigInt(half), half, state.r[1] & maskOf(half));
                state.rflags |= ZF;
            }
            else
            {
                state.memory.write(at, half, low);
                state.memory.write(at + BigInt(half), half, high);
                setRegister(state, 0, half, low);
                setRegister(state, 2, half, high);
                state.rflags &= ~ZF;
            }
            break;
        }
        case 'push':
        {
            const width = operands[0].kind === 'imm' || operands[0].kind === 'seg' ? size
                : operands[0].size;
            push(state, read(state, instruction, operands[0]), width);
            break;
        }
        case 'pop':
        {
            const width = operands[0].kind === 'seg' ? size : operands[0].size;
            const value = state.memory.read(state.r[4], width);
            const moved = BigInt.asUintN(64, state.r[4] + BigInt(width));
            if (operands[0].kind === 'mem')
            {
                // `pop [rsp+x]` addresses with the stack pointer moved.
                const before = state.r[4];
                state.r[4] = moved;
                const at = operandAddress64(state, operands[0]);
                state.r[4] = before;
                state.memory.write(at, width, value);
                state.r[4] = moved;
                break;
            }
            state.r[4] = moved;
            write(state, instruction, operands[0], value);
            break;
        }
        case 'pushf':
            push(state, BigInt(state.rflags), size);
            break;
        case 'popf':
        {
            const value = Number(state.memory.read(state.r[4], size) & 0xffffffffn);
            state.r[4] = BigInt.asUintN(64, state.r[4] + BigInt(size));
            const writable = USER_FLAGS & (size === 2 ? 0xffff : -1);
            state.rflags = (state.rflags & ~writable | value & writable | 2) >>> 0;
            break;
        }
        case 'iret':
        {
            // To the same privilege: the flat code selector, and no other. In long mode the
            // stack pointer comes off the stack whatever the privilege.
            const top = state.r[4];
            const word = BigInt(size);
            const to = state.memory.read(top, size);
            const selector = state.memory.read(top + word, size);
            const flags = state.memory.read(top + 2n * word, size);
            const stack = state.memory.read(top + 3n * word, size);
            if (Number(selector & 0xffffn) !== SELECTORS[CS])
            {
                throw new Fault(13, instruction.eip);
            }
            const writable = USER_FLAGS & (size === 2 ? 0xffff : -1);
            state.r[4] = stack;
            state.rflags = (state.rflags & ~writable | Number(flags & 0xffffffffn) & writable | 2)
                >>> 0;
            state.rip = to;
            return;
        }
        case 'lahf':
            setRegister(state, 0, 1, BigInt(state.rflags & 0xd5 | 2), true);
            break;
        case 'sahf':
            state.rflags = (state.rflags & ~0xd5 | Number(state.r[0] >> 8n & 0xd5n)) >>> 0;
            break;
        case 'clc': state.rflags &= ~CF; break;
        case 'stc': state.rflags |= CF; break;
        case 'cmc': state.rflags ^= CF; break;
        case 'cld': state.rflags &= ~DF; break;
        case 'std': state.rflags |= DF; break;
        case 'jmp':
            state.rip = operands[0].kind === 'rel' ? target(operands[0])
                : read(state, instruction, operands[0]);
            return;
        case 'call':
        {
            // The target is read before the return address goes on the stack.
            const to = operands[0].kind === 'rel' ? target(operands[0])
                : read(state, instruction, operands[0]);
            push(state, next, 8);
            state.rip = to;
            return;
        }
        case 'ret':
        {
            const to = state.memory.read(state.r[4], 8);
            const release = operands.length === 1 ? read(state, instruction, operands[0]) : 0n;
            state.r[4] = BigInt.asUintN(64, state.r[4] + 8n + release);
            state.rip = to;
            return;
        }
        case 'leave':
        {
            const width = size === 2 ? 2 : 8;
            const value = state.memory.read(state.r[5], width);
            state.r[4] = BigInt.asUintN(64, state.r[5] + BigInt(width));
            setRegister(state, 5, width, value);
            break;
        }
        case 'enter':
        {
            if ((Number(read(state, instruction, operands[1])) & 31) !== 0)
            {
                throw new Unsupported('enter with a nesting level', instruction.eip);
            }
            // Its size is its operand size, not its first immediate's word.
            const width = prefixes.operand ? 2 : 8;
            push(state, state.r[5] & maskOf(width), width);
            setRegister(state, 5, width, state.r[4]);
            state.r[4] = BigInt.asUintN(64, state.r[4] - read(state, instruction, operands[0]));
            break;
        }
        case 'loop': case 'loope': case 'loopne': case 'jecxz':
        {
            const width = prefixes.address ? 4 : 8;
            let count = state.r[1] & maskOf(width);
            if (op !== 'jecxz')
            {
                count = count - 1n & maskOf(width);
                setRegister(state, 1, width, count);
            }
            const zf = (state.rflags & ZF) !== 0;
            const taken = op === 'jecxz' ? count === 0n
                : count !== 0n && (op === 'loop' || (op === 'loope' ? zf : !zf));
            state.rip = taken ? target(operands[0]) : next;
            return;
        }
        case 'movs': case 'stos': case 'lods': case 'cmps': case 'scas':
            if (strings(instruction, state))
            {
                break;
            }
            return; // begun again for its next round
        case 'xlat':
        {
            const width = prefixes.address ? 32 : 64;
            let at = BigInt.asUintN(width, state.r[3] + (state.r[0] & 0xffn));
            const segment = operands[0]?.segment;
            at += segment === 4 ? state.fsBase : segment === 5 ? state.gsBase : 0n;
            setRegister(state, 0, 1, state.memory.read(BigInt.asUintN(64, at), 1));
            break;
        }
        case 'int3':
            throw new Fault(3, Number(next));
        case 'int':
            throw new Fault(Number(read(state, instruction, operands[0])), Number(next));
        case 'ud2': case 'ud1':
            throw new Fault(6, instruction.eip);
        case 'out':
        {
            // The trap port, as the 32-bit model sees it: the value is recorded
            // and whoever runs the model answers it. Any other port is a device's.
            const port = Number(read(state, instruction, operands[0]) & 0xffffn);
            const value = Number(read(state, instruction, operands[1]) & 0xffffffffn);
            if (state.ports === undefined || port === state.ports.trapPort)
            {
                state.trapped.push(value);
                break;
            }
            // A port is a dword at most, whatever REX.W says.
            state.ports.write(port, Math.min(operands[1].size, 4), value);
            break;
        }
        case 'in':
        {
            const port = Number(read(state, instruction, operands[1]) & 0xffffn);
            write(state, instruction, operands[0], BigInt(state.ports
                ? state.ports.read(port, operands[0].size) >>> 0 : 0xffffffff));
            break;
        }
        case 'cpuid':
        {
            const answer = cpuidLeaf(Number(state.r[0] & 0xffffffffn),
                Number(state.r[1] & 0xffffffffn), topologyOf(state.layout, state.processor));
            setRegister(state, 0, 4, BigInt(answer.eax >>> 0));
            setRegister(state, 1, 4, BigInt(answer.ecx >>> 0));
            setRegister(state, 2, 4, BigInt(answer.edx >>> 0));
            setRegister(state, 3, 4, BigInt(answer.ebx >>> 0));
            break;
        }
        case 'sgdt':
        case 'sidt':
        {
            const { limit, base } = op === 'sgdt' ? SYSTEM_TABLES_64.gdt : SYSTEM_TABLES_64.idt;
            const at = operandAddress64(state, operands[0]);
            state.memory.write(at, 2, BigInt(limit));
            state.memory.write(at + 2n, 8, base);
            break;
        }
        case 'sldt':
        case 'str':
        case 'smsw':
        {
            const value = BigInt(systemWord(SYSTEM_TABLES_64, op));
            const [dst] = operands;
            dst.kind === 'reg' && !instruction.prefixes.operand
                ? setRegister(state, /** @type {number} */ (dst.reg), 4, value)
                : write(state, instruction, dst, value & 0xffffn);
            break;
        }
        case 'rdtsc':
        {
            const value = BigInt(state.rdtsc ? state.rdtsc() : 0);
            setRegister(state, 0, 4, value & 0xffffffffn);
            setRegister(state, 2, 4, value >> 32n & 0xffffffffn);
            break;
        }
        default:
            if (instruction.cc !== undefined && op.startsWith('set'))
            {
                write(state, instruction, operands[0],
                    condition(instruction.cc, state.rflags) ? 1n : 0n);
                break;
            }
            if (instruction.cc !== undefined && op.startsWith('cmov'))
            {
                // The source is read and the dword destination zero-extended
                // whether or not the move is made.
                const value = read(state, instruction, operands[1]);
                const moved = condition(instruction.cc, state.rflags);
                write(state, instruction, operands[0],
                    moved ? value : read(state, instruction, operands[0]));
                break;
            }
            if (instruction.cc !== undefined && op.startsWith('j'))
            {
                state.rip = condition(instruction.cc, state.rflags) ? target(operands[0]) : next;
                return;
            }
            throw new Unsupported(op, instruction.eip);
    }
    state.rip = next;
}

/** A relative operand's target as an address. @param {import('./decode/decoder.js').Operand} operand */
function target(operand){
    return BigInt.asUintN(64, BigInt(/** @type {number} */ (operand.target)));
}

/**
 * The wide result of mul, imul, div and idiv: AX for a byte, else the low half
 * to the accumulator and the high one to rdx, each at the operand size.
 *
 * @param {State64} state @param {number} size @param {bigint} low @param {bigint} high
 */
function writeWide(state, size, low, high){
    if (size === 1)
    {
        setRegister(state, 0, 2, high << 8n | low);
        return;
    }
    setRegister(state, 0, size, low);
    setRegister(state, 2, size, high);
}

/**
 * A shift or rotate of `value` by `count` (masked to six bits for a quadword,
 * five otherwise): its result, flags and the flags it writes, or null for a
 * count of zero, which writes no flag.
 *
 * @param {string} op @param {bigint} value @param {number} count
 * @param {number} rflags the flags before, for rcl/rcr's carry in
 * @param {number} size
 * @returns {{ result: bigint, flags: number, written: number } | null}
 */
function shift64(op, value, count, rflags, size){
    const bits = size * 8;
    const mask = maskOf(size);
    const sign = signOf(size);
    count &= size === 8 ? 63 : 31;
    if (count === 0)
    {
        return null;
    }
    const n = BigInt(count);
    const wide = BigInt(bits);
    /** @param {bigint} v */
    const top = v=>((v & sign) !== 0n ? 1 : 0);
    let result;
    let carry;
    let overflow;
    switch (op)
    {
        case 'shl': case 'sal':
            result = value << n & mask;
            carry = count <= bits ? Number(value >> wide - n & 1n) : 0;
            overflow = top(result) ^ carry;
            break;
        case 'shr':
            result = value >> n & mask;
            carry = Number(value >> n - 1n & 1n);
            overflow = top(value);
            break;
        case 'sar':
        {
            const signed = BigInt.asIntN(bits, value);
            result = signed >> n & mask;
            carry = Number(signed >> n - 1n & 1n);
            overflow = 0;
            break;
        }
        case 'rol':
        {
            const by = BigInt(count % bits);
            result = by === 0n ? value : (value << by | value >> wide - by) & mask;
            carry = Number(result & 1n);
            overflow = top(result) ^ carry;
            break;
        }
        case 'ror':
        {
            const by = BigInt(count % bits);
            result = by === 0n ? value : (value >> by | value << wide - by) & mask;
            carry = top(result);
            overflow = carry ^ ((result & sign >> 1n) !== 0n ? 1 : 0);
            break;
        }
        case 'rcl':
        {
            let rotated = value;
            let c = (rflags & CF) !== 0 ? 1 : 0;
            for (let i = 0; i < count % (bits + 1); i++)
            {
                const out = top(rotated);
                rotated = (rotated << 1n | BigInt(c)) & mask;
                c = out;
            }
            result = rotated;
            carry = c;
            overflow = top(result) ^ carry;
            break;
        }
        default: // rcr
        {
            let rotated = value;
            let c = (rflags & CF) !== 0 ? 1 : 0;
            overflow = top(value) ^ c;
            for (let i = 0; i < count % (bits + 1); i++)
            {
                const low = Number(rotated & 1n);
                rotated = rotated >> 1n | BigInt(c) << wide - 1n;
                c = low;
            }
            result = rotated;
            carry = c;
        }
    }
    const flags = (carry ? CF : 0) | (overflow ? OF : 0);
    if (op === 'rol' || op === 'ror' || op === 'rcl' || op === 'rcr')
    {
        return { result, flags, written: CF | OF };
    }
    return { result, flags: flags | resultFlags(result, size), written: ARITH };
}

/**
 * movs, stos, lods, cmps and scas, with or without a repeat: one element at a
 * time, each one's accesses before its registers move, so a fault in the
 * middle leaves the count and pointers at the element that faulted.
 *
 * @param {import('./decode/decoder.js').Instruction} instruction
 * @param {State64} state
 * @returns {boolean}  whether it is done: stepped, one with rounds left is not
 */
function strings(instruction, state){
    const { op, operands, size, prefixes } = instruction;
    const memory = operands.find(operand=>operand.kind === 'mem');
    const width = memory?.addressSize === 32 ? 4 : 8;
    const step = BigInt((state.rflags & DF) !== 0 ? -size : size);
    const repeat = prefixes.rep || prefixes.repne;
    /** @param {number} index @param {bigint} by */
    const advance = (index, by)=>setRegister(state, index, width,
        state.r[index] + by & maskOf(width));
    for (;;)
    {
        if (repeat && (state.r[1] & maskOf(width)) === 0n)
        {
            return true;
        }
        let done = false;
        switch (op)
        {
            case 'movs':
                write(state, instruction, operands[0], read(state, instruction, operands[1]));
                advance(6, step);
                advance(7, step);
                break;
            case 'stos':
                write(state, instruction, operands[0], read(state, instruction, operands[1]));
                advance(7, step);
                break;
            case 'lods':
                write(state, instruction, operands[0], read(state, instruction, operands[1]));
                advance(6, step);
                break;
            default: // cmps, scas
            {
                const { flags } = subFlags64(read(state, instruction, operands[0]),
                    read(state, instruction, operands[1]), 0, size);
                setFlags(state, instruction, flags);
                if (op === 'cmps')
                {
                    advance(6, step);
                }
                advance(7, step);
                done = repeat && ((flags & ZF) !== 0) !== prefixes.rep;
            }
        }
        if (!repeat)
        {
            return true;
        }
        advance(1, -1n);
        if (done)
        {
            return true;
        }
        if (state.stepping && (state.r[1] & maskOf(width)) !== 0n)
        {
            state.rip = BigInt(instruction.eip);
            return false;
        }
        if ((state.r[1] & BigInt(WORK_ELEMENTS - 1)) === 0n && (state.r[1] & maskOf(width)) !== 0n
            && chargeWork(state, WORK_ELEMENTS))
        {
            state.rip = BigInt(instruction.eip);
            state.retired--;
            return false;
        }
    }
}

/**
 * An SSE instruction. One with a 64-bit general or memory operand where 32-bit
 * code has a dword (REX.W `movd`, the conversions to and from a quadword
 * integer) is done here; every other runs on the 32-bit model over a view of
 * this state.
 *
 * @param {import('./decode/decoder.js').Instruction} instruction
 * @param {State64} state
 */
function simd(instruction, state){
    const { op, operands } = instruction;
    // A 16-byte memory operand of a legacy SSE instruction must be aligned,
    // but for the unaligned moves.
    const wide = operands.find(operand=>operand.kind === 'mem' && operand.size === 16);
    if (wide !== undefined && !UNALIGNED.has(op) && (operandAddress64(state, wide) & 15n) !== 0n)
    {
        throw new Fault(13, instruction.eip);
    }
    if (op === 'emms' || operands.some(operand=>operand.kind === 'mm'))
    {
        mmx(instruction, state);
        return;
    }
    const [dst, src] = operands;
    /** @param {import('./decode/decoder.js').Operand} operand */
    const quadword = operand=>operand.kind !== 'xmm' && operand.size === 8;
    /** @param {import('./decode/decoder.js').Operand} operand */
    const readGeneral = operand=>(operand.kind === 'reg'
        ? state.r[/** @type {number} */ (operand.reg)]
        : state.memory.read(operandAddress64(state, operand), 8));
    /** The register's low quadword. @param {number} reg */
    const low = reg=>BigInt(state.xmm[reg * 4 + 1]) << 32n | BigInt(state.xmm[reg * 4]);
    /** @param {number} reg @param {bigint} value */
    const setLow = (reg, value)=>{
        state.xmm[reg * 4] = Number(value & 0xffffffffn);
        state.xmm[reg * 4 + 1] = Number(value >> 32n & 0xffffffffn);
    };
    if (op === 'movd' && (quadword(dst) || quadword(src)))
    {
        if (dst.kind === 'xmm')
        {
            const reg = /** @type {number} */ (dst.reg);
            setLow(reg, readGeneral(src));
            state.xmm[reg * 4 + 2] = 0;
            state.xmm[reg * 4 + 3] = 0;
        }
        else if (dst.kind === 'reg')
        {
            state.r[/** @type {number} */ (dst.reg)] = low(/** @type {number} */ (src.reg));
        }
        else
        {
            state.memory.write(operandAddress64(state, dst), 8,
                low(/** @type {number} */ (src.reg)));
        }
        return;
    }
    if ((op === 'pextrd' || op === 'pinsrd') && (quadword(dst) || quadword(src)))
    {
        // pextrq, pinsrq
        const at = (/** @type {number} */ (operands[2].value) & 1) * 2;
        const words = state.xmm.subarray(/** @type {number} */ (
            (dst.kind === 'xmm' ? dst : src).reg) * 4 + at);
        const value = dst.kind === 'xmm' ? readGeneral(src)
            : BigInt(words[1]) << 32n | BigInt(words[0]);
        if (dst.kind === 'xmm')
        {
            words[0] = Number(value & 0xffffffffn);
            words[1] = Number(value >> 32n);
        }
        else if (dst.kind === 'reg')
        {
            state.r[/** @type {number} */ (dst.reg)] = value;
        }
        else
        {
            state.memory.write(operandAddress64(state, dst), 8, value);
        }
        return;
    }
    if ((op === 'cvtsi2sd' || op === 'cvtsi2ss') && quadword(src))
    {
        const value = BigInt.asIntN(64, readGeneral(src));
        const reg = /** @type {number} */ (dst.reg);
        if (op === 'cvtsi2sd')
        {
            setLow(reg, doubleBits(roundToBits(value, 53, state.mxcsr)));
        }
        else
        {
            const view = floatBits;
            view.setFloat32(0, roundToBits(value, 24, state.mxcsr), true);
            state.xmm[reg * 4] = view.getUint32(0, true);
        }
        return;
    }
    if (/^cvtt?s[sd]2si$/.test(op) && dst.size === 8)
    {
        const double = op.endsWith('sd2si');
        const view = floatBits;
        if (src.kind === 'xmm')
        {
            view.setUint32(0, state.xmm[/** @type {number} */ (src.reg) * 4], true);
            view.setUint32(4, state.xmm[/** @type {number} */ (src.reg) * 4 + 1], true);
        }
        else
        {
            const at = operandAddress64(state, src);
            view.setBigUint64(0, state.memory.read(at, double ? 8 : 4), true);
        }
        const value = double ? view.getFloat64(0, true) : view.getFloat32(0, true);
        const mode = op.startsWith('cvtt') ? 3 : state.mxcsr >>> 13 & 3;
        state.r[/** @type {number} */ (dst.reg)] = BigInt.asUintN(64, floatToQuadword(value, mode));
        return;
    }
    runVector(instruction, state);
}

/**
 * An x87 instruction, on the 32-bit model over a view of this state: its
 * memory, the flags `fcomi` writes and `fcmov` reads, and the unit itself.
 * Only `fnstsw ax` writes a general register, a word of rax.
 *
 * @param {import('./decode/decoder.js').Instruction} instruction
 * @param {State64} state
 */
function x87(instruction, state){
    const unit = state.loadX87?.() ?? /** @type {X87State} */ (state.x87);
    const narrow = narrowMemory(state);
    const view = /** @type {import('./ir.js').EvalState} */ (/** @type {unknown} */ ({
        ...unit,
        reg: Uint32Array.from(state.r, value=>Number(value & 0xffffffffn)),
        eflags: state.rflags,
        memory: narrow.memory,
        xmm: state.xmm,
        mxcsr: state.mxcsr,
    }));
    if (instruction.op === 'fxsave' || instruction.op === 'fxrstor')
    {
        const where = narrow.address(instruction.operands[0]);
        if (where % 16 !== 0)
        {
            throw new Fault(13, instruction.eip);
        }
        (instruction.op === 'fxsave' ? fxsave : fxrstor)(view, where, 16);
        state.mxcsr = view.mxcsr;
    }
    else if (!evaluateX87(instruction, view, narrow.address))
    {
        throw new Unsupported(instruction.op, instruction.eip);
    }
    unit.top = view.top;
    unit.empty = view.empty;
    unit.status = view.status;
    unit.control = view.control;
    unit.x87Exact = view.x87Exact;
    state.storeX87?.(unit);
    state.rflags = view.eflags;
    if (instruction.operands[0]?.kind === 'reg')
    {
        setRegister(state, 0, 2, BigInt(view.reg[0] & 0xffff));
    }
}

/**
 * An MMX instruction, on the 32-bit model over a view of this state, as x87
 * is: the MMX registers are the x87 unit's (`f80bits`), and any instruction
 * on them but `emms` leaves the unit in the MMX state. What long mode adds,
 * a quadword between an MMX register and a general one or memory (`movq`,
 * REX.W `0F 6E`/`0F 7E`), is moved here; the general register an MMX
 * instruction writes otherwise is a doubleword, zero-extended.
 *
 * @param {import('./decode/decoder.js').Instruction} instruction
 * @param {State64} state
 */
function mmx(instruction, state){
    const { op, operands } = instruction;
    const [dst, src] = operands;
    const unit = state.loadX87?.() ?? /** @type {X87State} */ (state.x87);
    const quadword = (/** @type {import('./decode/decoder.js').Operand} */ operand)=>
        operand.size === 8 && operand.kind !== 'mm';
    if (op === 'movd' && (quadword(dst) || quadword(src)))
    {
        if (dst.kind === 'mm')
        {
            const value = src.kind === 'reg' ? state.r[/** @type {number} */ (src.reg)]
                : state.memory.read(operandAddress64(state, src), 8);
            unit.f80bits[/** @type {number} */ (dst.reg)] = BigInt.asIntN(64, value);
            unit.x87Exact &= ~(1 << /** @type {number} */ (dst.reg));
        }
        else
        {
            const value = BigInt.asUintN(64, unit.f80bits[/** @type {number} */ (src.reg)]);
            if (dst.kind === 'reg')
            {
                state.r[/** @type {number} */ (dst.reg)] = value;
            }
            else
            {
                state.memory.write(operandAddress64(state, dst), 8, value);
            }
        }
        // The MMX state, as `mmxState` leaves an evaluation's.
        unit.top = 0;
        unit.empty = 0;
        state.storeX87?.(unit);
        return;
    }
    runVector(instruction, state, unit);
    state.storeX87?.(unit);
}

/** @param {State64} state */
function vectorView(state){
    const narrow = narrowMemory(state);
    const reg = new Uint32Array(state.r.buffer, state.r.byteOffset, state.r.length * 2);
    const view = /** @type {import('./ir.js').EvalState} */ (/** @type {unknown} */ ({
        reg, regStride: 2, xmm: state.xmm, memory: narrow.memory,
        storeVector: state.storeVector,
    }));
    return { view, address: narrow.address, registers: state.r, busy: false };
}

/** @type {WeakMap<State64, ReturnType<typeof vectorView>>} */
const views = new WeakMap();

/** The dword model reads the low words in place. A dword result clears its high word.
 * @param {import('./decode/decoder.js').Instruction} instruction
 * @param {State64} state @param {X87State} [unit] */
function runVector(instruction, state, unit){
    let frame = views.get(state);
    if (!frame || frame.registers !== state.r)
    {
        frame = vectorView(state);
        views.set(state, frame);
    }
    else if (frame.busy)
    {
        // A nested memory access needs its own 4 GiB base.
        frame = vectorView(state);
    }
    const { view, address } = frame;
    view.xmm = state.xmm;
    view.mxcsr = state.mxcsr;
    view.eflags = state.rflags;
    if (unit)
    {
        view.f80words = unit.f80words;
        view.x87Exact = unit.x87Exact;
    }
    frame.busy = true;
    try
    {
        if (!evaluateSimd(instruction, view, address))
        {
            throw new Unsupported(instruction.op, instruction.eip);
        }
    }
    finally
    {
        frame.busy = false;
    }
    if (unit)
    {
        if (instruction.op !== 'emms')
        {
            mmxState(view);
        }
        unit.top = view.top;
        unit.empty = view.empty;
        unit.x87Exact = view.x87Exact;
    }
    else
    {
        state.mxcsr = view.mxcsr;
        state.rflags = view.eflags;
    }
    const dst = instruction.operands[0];
    if (dst?.kind === 'reg')
    {
        view.reg[/** @type {number} */ (dst.reg) * 2 + 1] = 0;
    }
    if (instruction.op === 'pcmpistri' || instruction.op === 'pcmpestri')
    {
        view.reg[3] = 0; // The index goes to ecx.
    }
}

const floatBits = new DataView(new ArrayBuffer(8));

/** A double's bits. @param {number} value */
function doubleBits(value){
    const view = floatBits;
    view.setFloat64(0, value, true);
    return view.getBigUint64(0, true);
}

/**
 * A quadword integer rounded to `bits` significant bits by MXCSR's rounding
 * mode, as a number: exact for a double (53) and, being exact at 24, for a
 * float without the double rounding a conversion through a double would add.
 *
 * @param {bigint} value @param {number} bits @param {number} mxcsr
 */
function roundToBits(value, bits, mxcsr){
    const negative = value < 0n;
    let magnitude = negative ? -value : value;
    const length = magnitude.toString(2).length;
    if (length > bits)
    {
        const drop = BigInt(length - bits);
        const kept = magnitude >> drop;
        const rest = magnitude - (kept << drop);
        const half = 1n << drop - 1n;
        const mode = mxcsr >>> 13 & 3;
        let up;
        switch (mode)
        {
            case 0: up = rest > half || rest === half && (kept & 1n) === 1n; break;
            case 1: up = negative && rest !== 0n; break; // toward -infinity
            case 2: up = !negative && rest !== 0n; break; // toward +infinity
            default: up = false;
        }
        magnitude = kept + (up ? 1n : 0n) << drop;
    }
    const number = Number(magnitude);
    return negative ? -number : number;
}

/**
 * A float to a signed quadword by a rounding mode (MXCSR's encoding, 3 for
 * truncation); NaN and out of range give the integer indefinite.
 *
 * @param {number} value @param {number} mode
 */
function floatToQuadword(value, mode){
    let whole;
    switch (mode)
    {
        case 1: whole = Math.floor(value); break;
        case 2: whole = Math.ceil(value); break;
        case 3: whole = Math.trunc(value); break;
        default:
        {
            const floor = Math.floor(value);
            const diff = value - floor;
            whole = diff > 0.5 || diff === 0.5 && floor % 2 !== 0 ? floor + 1 : floor;
        }
    }
    if (Number.isNaN(whole) || whole >= 2 ** 63 || whole < -(2 ** 63))
    {
        return -(1n << 63n);
    }
    return BigInt(whole);
}

/**
 * The 32-bit model's memory over long mode's (`evaluateSimd`, `evaluateX87`), and
 * the operand addresses it is given: it reckons an access's parts in 32 bits
 * (`>>> 0`), so each part is put back in the 4 GiB block of the operand's own
 * address, which a space's (`spaceLayout`) may lie past 4 GiB, or in the next
 * one: a part below where the operand starts has gone over the line.
 *
 * @param {State64} state
 */
function narrowMemory(state){
    let block = 0;
    let start = 0;
    const at = (/** @type {number} */ address)=>BigInt(block + (address >>> 0)
        + ((address >>> 0) < start ? 2 ** 32 : 0));
    return {
        address: (/** @type {import('./decode/decoder.js').Operand} */ operand)=>{
            const full = Number(operandAddress64(state, operand));
            start = full >>> 0;
            block = full - start;
            return full;
        },
        memory: {
            read: (/** @type {number} */ address, /** @type {number} */ size)=>
                Number(state.memory.read(at(address), size)),
            write: (/** @type {number} */ address, /** @type {number} */ size,
                /** @type {number} */ value)=>state.memory.write(at(address), size,
                BigInt(value >>> 0)),
            ...state.memory.probeStore === undefined ? {}
                : { probeStore: (/** @type {number} */ address, /** @type {number} */ size)=>
                    state.memory.probeStore?.(at(address), size) },
        },
    };
}

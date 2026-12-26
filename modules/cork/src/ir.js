/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The pure model of what an instruction does: registers in, registers out,
 * every flag computed eagerly by the architecture's definition.
 *
 * Three things run on it. The emitter's tests compare the wasm they run
 * against this model on the same inputs, so a flag formula is written once
 * here and once in wasm and the two must agree; the interpreter tier runs
 * it instruction by instruction for code the translator has not translated;
 * and the region former's constant folding asks it what a constant operation
 * yields. It is deliberately slow and obvious -- one function per
 * instruction class, no laziness -- because it is the thing everything else
 * is checked against.
 *
 * Integer instructions in this step; x87 and SIMD follow with their own.
 */

import { CS, SELECTORS, SS, USER_FLAGS } from './decode/table.js';
import { AF, CF, DF, OF, PF, SF, ZF } from './decode/flag-bits.js';
import { flagsDefined } from './decode/flag-word.js';
import { SYSTEM_TABLES, cpuidLeaf, systemWord, topologyOf } from './cpuid.js';
import { evaluateX87, fxrstor, fxsave, isX87Op } from './ir-x87.js';
import { LOCKABLE } from './decode/decoder.js';
import { evaluateSimd, isSimdOp, mmxState, storeVector } from './ir-simd.js';

const ARITH = CF | PF | AF | ZF | SF | OF;
/** The word `rdrand` fills. */
const RANDOM = new Uint32Array(1);

/** The width masks by operand size. @type {Readonly<Record<number, number>>} */
const MASK = [0, 0xff, 0xffff, 0, 0xffffffff];
/** The sign bit by operand size. @type {Readonly<Record<number, number>>} */
const SIGN = [0, 0x80, 0x8000, 0, 0x80000000];

/** The eight general registers' names, by index. */
const REGISTERS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];

/**
 * @typedef {Object} Memory
 * @property {(address: number, size: number) => number} read   unsigned, little-endian
 * @property {(address: number, size: number, value: number) => void} write
 * @property {(address: number, size: number) => void} [probeStore]  faults as a store of
 *     `size` bytes there would, and stores nothing
 * @property {(address: number, bytes: Uint8Array) => boolean} [same]  whether memory
 *     still holds `bytes` at `address`, faulting as reading them would: the
 *     interpreter's decode cache check, for a memory that answers it in place
 * @property {(start: number, end: number) => void} [watch]  the bytes [start, end) of
 *     the instructions being interpreted: a store into them sets `hit` (cleared here).
 *     A memory with it is interpreted a run of instructions at a time, one without it
 *     an instruction at a time
 * @property {boolean} [hit]
 * @property {boolean} [atomic]  the locked instructions run as one indivisible access
 *     each, a compare-and-swap over this memory (`interp.js`'s `lockedStep`)
 * @property {(copy: boolean, to: number, from: number, size: number, count: number,
 *     value: number, down: boolean) => number} [repeat]  a `rep movs` (copy) or
 *     `rep stos`, as many of its `count` elements at once as the memory can move whole:
 *     answers how many it did, from the first, and none leaves the next to the
 *     one-element path
 * @property {(compare: boolean, to: number, from: number, size: number, count: number,
 *     value: number, down: boolean, stopOnEqual: boolean) => number} [pass]  a
 *     `repe`/`repne` `cmps` (compare) or `scas`: how many of its `count` elements from
 *     the first the memory finds do not stop it, fewer than all, where each is compared
 *     as the instruction compares it; the next goes by the one-element path, which
 *     sets the flags
 */

/**
 * @typedef {Object} EvalState
 * @property {Uint32Array} reg     the eight general registers
 * @property {number} eip
 * @property {number} faultEip     the address a fault raised this instruction names
 * @property {number} eflags       the eager word
 * @property {number} fsBase       what an `fs:` access adds
 * @property {Memory} memory
 * @property {typeof storeVector} storeVector
 * @property {boolean} halted
 * @property {number} retired
 * @property {number[]} trapped    the values written to the trap port, in order
 * @property {number} [until]  the count of retired at which the run's budget is spent
 * @property {number} [work]  charged to the budget past what retired (`chargeWork`), all told
 * @property {boolean} [stepping]  TF is set: a repeated string instruction does one round
 * @property {boolean} [shadow]    the last segment register loaded was SS, after which no
 *     debug exception comes until one instruction more
 * @property {() => number} [rdtsc]  the host's time-stamp counter, a whole count below 2^53;
 *     absent, it reads zero
 * @property {{ trapPort: number, read: (port: number, size: number) => number,
 *     write: (port: number, size: number, value: number) => void }} [ports]
 *     the machine's I/O ports; absent, every `out` is a trap-port write
 * @property {number} top          the x87 stack's top, 0-7
 * @property {number} empty        the empty-register mask, bit k for physical k
 * @property {number} status       the x87 status word
 * @property {number} control      the x87 control word
 * @property {Float64Array} f80    the eight physical x87 registers, as doubles
 * @property {BigInt64Array} f80bits  the same bytes, for an MMX read or write
 * @property {Uint32Array} f80words  the same bytes, two words a register, low first: what an
 *     x87 move, store or class test reads (`regWords` in `ir-x87.js`)
 * @property {number} x87Exact     the physical registers holding what a quadword `fild`
 *     loaded, unwritten since (`exactWrites` in `ir-x87.js`): the quadword is in `x87Shadow`
 * @property {BigInt64Array} x87Shadow
 * @property {Uint32Array} xmm     the eight XMM registers, four words each
 * @property {number} mxcsr
 * @property {{ processors?: number, processor?: number }} [layout]  the executor's
 *     layout, whose processors `cpuid` describes; absent, one
 * @property {number} [processor]  the processor the executor plays where it is not
 *     its own (`topologyOf`): the one `cpuid` names
 */

/**
 * A fresh state: registers clear, flags at their reset value, the stack
 * wherever the caller puts it.
 *
 * @param {Memory} memory
 * @param {{ eip?: number, esp?: number, fsBase?: number }} [start]
 * @returns {EvalState}
 */
export function createState(memory, { eip = 0, esp = 0, fsBase = 0 } = {}){
    const reg = new Uint32Array(8);
    reg[4] = esp;
    const f80Bytes = new ArrayBuffer(64);
    return {
        reg, eip, faultEip: eip, eflags: 0x2, fsBase, memory, storeVector,
        halted: false, retired: 0, trapped: [],
        top: 0, empty: 0xff, status: 0, control: 0x37f,
        f80: new Float64Array(f80Bytes),
        f80bits: new BigInt64Array(f80Bytes),
        f80words: new Uint32Array(f80Bytes),
        x87Exact: 0,
        x87Shadow: new BigInt64Array(8),
        xmm: new Uint32Array(32),
        mxcsr: 0x1f80,
    };
}

/**
 * A processor exception the model raises, by vector. A value and no Error: a write to a page
 * closed so that it is seen is one, every frame of a program that fills a buffer, and an
 * Error's trace of our own stack, which nobody reads, was most of its cost.
 */
export class Fault {
    /** @param {number} vector @param {number} eip */
    constructor(vector, eip){
        this.vector = vector;
        this.eip = eip;
    }

    get name(){
        return 'Fault';
    }

    get message(){
        return `fault #${this.vector} at 0x${this.eip.toString(16)}`;
    }

    toString(){
        return this.message;
    }
}

/** The instructions that read their memory operand to write it again. */
const CHANGES = new Set([...LOCKABLE, 'rcl', 'rcr', 'rol', 'ror', 'sal', 'sar', 'shl', 'shld',
    'shr', 'shrd']);

/**
 * `e`, thrown as `instruction` ran, made a store's fault where it is of the read half of a
 * read, a change and a write: a processor asks for the page to write from the start, and a
 * program's handler reads which it was.
 *
 * @param {unknown} e @param {import('./decode/decoder.js').Instruction} instruction
 */
export function asChange(e, instruction){
    if (e instanceof Fault && /** @type {any} */ (e).write === false
        && CHANGES.has(instruction.op) && instruction.operands[0]?.kind === 'mem')
    {
        /** @type {any} */ (e).write = true;
    }
    return e;
}

/** An instruction the model has no case for yet. */
export class Unsupported extends Error {
    /** @param {string} op @param {number} [eip] the instruction's own address */
    constructor(op, eip){
        super(`ir: no model for ${op}`);
        this.op = op;
        if (eip !== undefined)
        {
            this.eip = eip;
        }
    }
}

/** Parity of the low byte: PF set when the number of one bits is even. @param {number} value */
function parity(value){
    let bits = value & 0xff;
    bits ^= bits >> 4;
    bits ^= bits >> 2;
    bits ^= bits >> 1;
    return (bits & 1) === 0 ? PF : 0;
}

/**
 * ZF, SF and PF of a result, the three every arithmetic instruction shares.
 *
 * @param {number} result  already masked
 * @param {number} size
 */
function resultFlags(result, size){
    return (result === 0 ? ZF : 0) | ((result & SIGN[size]) !== 0 ? SF : 0) | parity(result);
}

/**
 * The flags of an addition `a + b + carry`, by the definition: CF from the
 * unsigned overflow, OF from the sign of the operands against the result,
 * AF from bit 4 of the nibble carry.
 *
 * @param {number} a @param {number} b @param {number} carry @param {number} size
 * @param {{ result: number, flags: number }} [out]
 * @returns {{ result: number, flags: number }}
 */
export function addFlags(a, b, carry, size, out = { result: 0, flags: 0 }){
    const mask = MASK[size];
    const sum = ((a & mask) >>> 0) + ((b & mask) >>> 0) + carry;
    const result = (sum & mask) >>> 0;
    const flags = (sum > mask ? CF : 0)
        | ((((a ^ result) & (b ^ result)) & SIGN[size]) !== 0 ? OF : 0)
        | (((a ^ b ^ result) & 0x10) !== 0 ? AF : 0)
        | resultFlags(result, size);
    out.result = result;
    out.flags = flags;
    return out;
}

/**
 * The flags of a subtraction `a - b - borrow`.
 *
 * @param {number} a @param {number} b @param {number} borrow @param {number} size
 * @param {{ result: number, flags: number }} [out]
 * @returns {{ result: number, flags: number }}
 */
export function subFlags(a, b, borrow, size, out = { result: 0, flags: 0 }){
    const mask = MASK[size];
    const difference = ((a & mask) >>> 0) - ((b & mask) >>> 0) - borrow;
    const result = (difference & mask) >>> 0;
    const flags = (difference < 0 ? CF : 0)
        | ((((a ^ b) & (a ^ result)) & SIGN[size]) !== 0 ? OF : 0)
        | (((a ^ b ^ result) & 0x10) !== 0 ? AF : 0)
        | resultFlags(result, size);
    out.result = result;
    out.flags = flags;
    return out;
}

/**
 * The flags of and/or/xor/test: CF and OF clear, AF left clear (undefined
 * by the architecture), the rest from the result.
 *
 * @param {number} result @param {number} size
 */
export function logicFlags(result, size){
    return resultFlags((result & MASK[size]) >>> 0, size);
}

/**
 * Whether a condition code holds under a flags word.
 *
 * @param {number} cc @param {number} flags
 */
export function condition(cc, flags){
    const cf = (flags & CF) !== 0;
    const zf = (flags & ZF) !== 0;
    const sf = (flags & SF) !== 0;
    const of = (flags & OF) !== 0;
    const pf = (flags & PF) !== 0;
    let holds;
    switch (cc >> 1)
    {
        case 0: holds = of; break;
        case 1: holds = cf; break;
        case 2: holds = zf; break;
        case 3: holds = cf || zf; break;
        case 4: holds = sf; break;
        case 5: holds = pf; break;
        case 6: holds = sf !== of; break;
        default: holds = zf || sf !== of;
    }
    return (cc & 1) === 0 ? holds : !holds;
}

/**
 * The address before the segment base for lea, after it for memory.
 *
 * @param {EvalState} state @param {import('./decode/decoder.js').Operand} operand
 * @param {boolean} [linear]
 */
export function operandAddress(state, operand, linear = true){
    let value = operand.disp ?? 0;
    if ((operand.base ?? -1) >= 0)
    {
        value += state.reg[/** @type {number} */ (operand.base)];
    }
    if ((operand.index ?? -1) >= 0)
    {
        value += state.reg[/** @type {number} */ (operand.index)] * (operand.scale ?? 1);
    }
    if (operand.addressSize === 16)
    {
        value &= 0xffff;
    }
    if (linear && operand.segment === 4)
    {
        value += state.fsBase;
    }
    return value >>> 0;
}

/** @param {EvalState} state @param {string} op
 * @param {import('./decode/decoder.js').Operand} operand @returns {number} */
function read(state, op, operand){
    switch (operand.kind)
    {
        case 'reg':
            if (operand.size === 1)
            {
                const word = state.reg[/** @type {number} */ (operand.reg)];
                return operand.high ? word >>> 8 & 0xff : word & 0xff;
            }
            return state.reg[/** @type {number} */ (operand.reg)] & MASK[operand.size];
        case 'imm':
            return /** @type {number} */ (operand.value) >>> 0;
        case 'mem':
            return state.memory.read(operandAddress(state, operand), operand.size);
        case 'seg':
            // Flat segments: the selector values the ROM loaded, so a
            // program that reads and compares them sees consistent ones.
            return SELECTORS[/** @type {number} */ (operand.reg)];
        default:
            throw new Unsupported(`${op} ${operand.kind}`);
    }
}

/** @param {EvalState} state @param {string} op
 * @param {import('./decode/decoder.js').Operand} operand @param {number} value */
function write(state, op, operand, value){
    switch (operand.kind)
    {
        case 'reg':
        {
            const index = /** @type {number} */ (operand.reg);
            if (operand.size === 1)
            {
                const word = state.reg[index];
                state.reg[index] = operand.high
                    ? (word & 0xffff00ff | (value & 0xff) << 8) >>> 0
                    : (word & 0xffffff00 | value & 0xff) >>> 0;
            }
            else if (operand.size === 2)
            {
                state.reg[index] = (state.reg[index] & 0xffff0000 | value & 0xffff) >>> 0;
            }
            else
            {
                state.reg[index] = value >>> 0;
            }
            return;
        }
        case 'mem':
            state.memory.write(operandAddress(state, operand), operand.size,
                value & MASK[operand.size]);
            return;
        case 'seg':
            state.shadow = operand.reg === SS;
            return;
        default:
            throw new Unsupported(`${op} ${operand.kind}`);
    }
}

/** Only flags defined by the instruction change unless the caller gives a mask.
 * @param {EvalState} state @param {import('./decode/decoder.js').Instruction} instruction
 * @param {number} flags @param {number} [written] */
function setFlags(state, instruction, flags,
    written = flagsDefined(instruction))
{
    state.eflags = (state.eflags & ~written | flags & written) >>> 0;
}

/** A store that faults must leave esp alone.
 * @param {EvalState} state @param {number} value @param {number} width */
function push(state, value, width){
    const at = (state.reg[4] - width) >>> 0;
    state.memory.write(at, width, value & MASK[width]);
    state.reg[4] = at;
}

/** @param {EvalState} state @param {number} width */
function pop(state, width){
    const value = state.memory.read(state.reg[4], width);
    state.reg[4] = (state.reg[4] + width) >>> 0;
    return value;
}

/** @type {WeakMap<EvalState, (operand: import('./decode/decoder.js').Operand) => number>} */
const addresses = new WeakMap();

/** The floating point models share an address reader for each machine.
 * @param {EvalState} state */
export function addressOf(state){
    let address = addresses.get(state);
    if (!address)
    {
        address = operandAddress.bind(null, state);
        addresses.set(state, address);
    }
    return address;
}

/** @param {import('./decode/decoder.js').Operand} operand */
const isMm = operand=>operand.kind === 'mm';

// Both numbers are taken before any call back into memory.
const arithmetic = { result: 0, flags: 0, written: 0 };

/**
 * Runs one decoded instruction on the state.
 *
 * @param {import('./decode/decoder.js').Instruction} instruction
 * @param {EvalState} state
 */
export function evaluate(instruction, state){
    const { op, operands, size } = instruction;
    const mask = MASK[size] ?? 0xffffffff;
    const next = (instruction.eip + instruction.length) >>> 0;
    state.eip = next;
    state.retired++;

    const cf = (state.eflags & CF) !== 0 ? 1 : 0;

    if (isX87Op(instruction))
    {
        if (!evaluateX87(instruction, state, addressOf(state)))
        {
            throw new Unsupported(op);
        }
        return;
    }
    if (isSimdOp(instruction))
    {
        if (!evaluateSimd(instruction, state, addressOf(state)))
        {
            throw new Unsupported(op);
        }
        // An MMX instruction leaves the stack in the MMX state: top zero,
        // every register held.
        if (operands.some(isMm))
        {
            mmxState(state);
        }
        return;
    }

    switch (op)
    {
        case 'nop': case 'fwait': case 'prefetch': case 'prefetchw': case 'prefetchnta':
        case 'prefetcht0': case 'prefetcht1': case 'prefetcht2': case 'lfence': case 'mfence':
        case 'sfence': case 'pause': case 'clflush':
            return;
        // BOUND is a no-op: it neither reads the memory operand nor raises
        // #BR, so a guest that runs data containing 0x62 goes on. A program
        // returned to the entry vector is the shape that reaches it, and
        // translated code makes the same no-op of it.
        case 'bound':
            return;
        case 'hlt':
            state.halted = true;
            return;
        case 'mov':
            if (operands[1].kind === 'seg' && operands[0].kind === 'reg'
                && !instruction.prefixes.operand)
            {
                // A segment register read into a dword register clears the upper half.
                write(state, op, { ...operands[0], size: 4 }, read(state, op, operands[1]));
                return;
            }
            write(state, op, operands[0], read(state, op, operands[1]));
            return;
        case 'movnti':
            // A non-temporal store is a store, with no flags to leave.
            write(state, op, operands[0], read(state, op, operands[1]));
            return;
        case 'movzx':
            write(state, op, operands[0], read(state, op, operands[1]));
            return;
        case 'movsx':
        {
            const value = read(state, op, operands[1]);
            const bits = operands[1].size * 8;
            write(state, op, operands[0], (value << (32 - bits) >> (32 - bits)) >>> 0);
            return;
        }
        case 'lea':
            // The effective address alone: a segment override has no part in it.
            write(state, op, operands[0], operandAddress(state, operands[1], false) & mask);
            return;
        case 'xchg':
        {
            const a = read(state, op, operands[0]);
            const b = read(state, op, operands[1]);
            write(state, op, operands[0], b);
            write(state, op, operands[1], a);
            return;
        }
        case 'add': case 'adc': case 'sub': case 'sbb': case 'cmp': case 'xadd':
        {
            const a = read(state, op, operands[0]);
            const b = read(state, op, operands[1]);
            const { result, flags } = op === 'add' || op === 'xadd'
                ? addFlags(a, b, 0, size, arithmetic)
                : op === 'adc' ? addFlags(a, b, cf, size, arithmetic)
                    : op === 'sbb' ? subFlags(a, b, cf, size, arithmetic)
                        : subFlags(a, b, 0, size, arithmetic);
            if (op === 'xadd')
            {
                // Store before changing the source register. It can be part of the address.
                if (operands[0].kind === 'mem')
                {
                    write(state, op, operands[0], result);
                    write(state, op, operands[1], a);
                }
                else
                {
                    write(state, op, operands[1], a);
                    write(state, op, operands[0], result);
                }
                setFlags(state, instruction, flags);
                return;
            }
            if (op !== 'cmp')
            {
                write(state, op, operands[0], result);
            }
            setFlags(state, instruction, flags);
            return;
        }
        case 'and': case 'or': case 'xor': case 'test':
        {
            const a = read(state, op, operands[0]);
            const b = read(state, op, operands[1]);
            const mixed = op === 'and' || op === 'test' ? a & b : op === 'or' ? a | b : a ^ b;
            const result = (mixed & mask) >>> 0;
            if (op !== 'test')
            {
                write(state, op, operands[0], result);
            }
            setFlags(state, instruction, logicFlags(result, size), ARITH);
            return;
        }
        case 'inc': case 'dec':
        {
            const a = read(state, op, operands[0]);
            const { result, flags } = op === 'inc'
                ? addFlags(a, 1, 0, size, arithmetic)
                : subFlags(a, 1, 0, size, arithmetic);
            write(state, op, operands[0], result);
            setFlags(state, instruction, flags);
            return;
        }
        case 'neg':
        {
            const a = read(state, op, operands[0]);
            const { result, flags } = subFlags(0, a, 0, size, arithmetic);
            write(state, op, operands[0], result);
            setFlags(state, instruction, flags);
            return;
        }
        case 'not':
            write(state, op, operands[0], (~read(state, op, operands[0]) & mask) >>> 0);
            return;
        case 'shl': case 'sal': case 'shr': case 'sar':
        case 'rol': case 'ror': case 'rcl': case 'rcr':
            shiftOrRotate(instruction, state);
            return;
        case 'shld': case 'shrd':
        {
            const count = read(state, op, operands[2]) & 31;
            if (count === 0)
            {
                return;
            }
            const bits = size * 8;
            const a = read(state, op, operands[0]);
            const b = read(state, op, operands[1]);
            let result;
            let carry;
            if (op === 'shld')
            {
                result = count < bits
                    ? ((a << count) | (b >>> (bits - count))) & mask
                    : (b << (count - bits)) & mask;
                carry = count <= bits ? (a >>> (bits - count)) & 1 : (b >>> (2 * bits - count)) & 1;
            }
            else
            {
                result = count < bits
                    ? ((a >>> count) | (b << (bits - count))) & mask
                    : (b >>> (count - bits)) & mask;
                carry = count <= bits ? (a >>> (count - 1)) & 1 : (b >>> (count - bits - 1)) & 1;
            }
            const overflow = ((a ^ result) & SIGN[size]) !== 0 ? OF : 0;
            write(state, op, operands[0], result);
            setFlags(state, instruction, (carry ? CF : 0) | overflow
                | resultFlags(result, size), ARITH);
            return;
        }
        case 'imul':
            imul(instruction, state);
            return;
        case 'rdrand':
        {
            if (operands[0].kind === 'mem')
            {
                throw new Fault(6, instruction.eip);
            }
            // The host's own randomness, CF set to say a value came.
            crypto.getRandomValues(RANDOM);
            write(state, op, operands[0], RANDOM[0] & mask);
            setFlags(state, instruction, CF, ARITH);
            return;
        }
        case 'popcnt':
        {
            let value = read(state, op, operands[1]);
            let count = 0;
            for (; value !== 0; value >>>= 1)
            {
                count += value & 1;
            }
            write(state, op, operands[0], count);
            setFlags(state, instruction, count === 0 ? ZF : 0, ARITH);
            return;
        }
        case 'mul':
        {
            const a = (state.reg[0] & mask) >>> 0;
            const b = read(state, op, operands[0]) >>> 0;
            const product = BigInt(a) * BigInt(b);
            const low = Number(product & BigInt(mask));
            const high = Number(product >> BigInt(size * 8));
            writeWide(size, state, low, high);
            setFlags(state, instruction, high !== 0 ? CF | OF : 0);
            return;
        }
        case 'div': case 'idiv':
            divide(instruction, state);
            return;
        case 'cwde':
            if (size === 2)
            {
                const widened = (state.reg[0] << 24 >> 24) & 0xffff;
                state.reg[0] = (state.reg[0] & 0xffff0000 | widened) >>> 0;
            }
            else
            {
                state.reg[0] = (state.reg[0] << 16 >> 16) >>> 0;
            }
            return;
        case 'cdq':
            if (size === 2)
            {
                const sign = (state.reg[0] & 0x8000) ? 0xffff : 0;
                state.reg[2] = (state.reg[2] & 0xffff0000 | sign) >>> 0;
            }
            else
            {
                state.reg[2] = (state.reg[0] & 0x80000000) ? 0xffffffff : 0;
            }
            return;
        case 'push':
        {
            const width = operands[0].kind === 'seg' ? size : operands[0].size;
            // `push esp` pushes the value before the decrement.
            const value = read(state, op, operands[0]);
            push(state, value, width === 1 ? size : width);
            return;
        }
        case 'pop':
        {
            const width = operands[0].kind === 'seg' ? size : operands[0].size;
            const value = pop(state, width);
            if (operands[0].kind === 'mem')
            {
                // `pop [esp+x]` addresses with esp moved, and a store that
                // faults leaves the pop undone.
                const at = operandAddress(state, operands[0]);
                state.reg[4] = (state.reg[4] - width) >>> 0;
                state.memory.write(at, width, value & MASK[width]);
                state.reg[4] = (state.reg[4] + width) >>> 0;
                return;
            }
            write(state, op, operands[0], value);
            return;
        }
        case 'pushad':
        {
            // Every store before esp moves: one that faults leaves the registers.
            const esp = state.reg[4];
            for (let index = 0; index < 8; index++)
            {
                state.memory.write((esp - (index + 1) * size) >>> 0, size,
                    (index === 4 ? esp : state.reg[index]) & MASK[size]);
            }
            state.reg[4] = (esp - 8 * size) >>> 0;
            return;
        }
        case 'popad':
        {
            // Every load before a register changes: one that faults leaves them all.
            const esp = state.reg[4];
            /** @type {number[]} */
            const values = [];
            for (let index = 7; index >= 0; index--)
            {
                values[index] = state.memory.read((esp + (7 - index) * size) >>> 0, size);
            }
            for (let index = 0; index < 8; index++)
            {
                if (index !== 4)
                {
                    state.reg[index] = size === 2
                        ? (state.reg[index] & 0xffff0000 | values[index]) >>> 0 : values[index];
                }
            }
            state.reg[4] = (esp + 8 * size) >>> 0;
            return;
        }
        case 'pushf':
            push(state, state.eflags, size);
            return;
        case 'popf':
        {
            const value = pop(state, size);
            // The reserved bit 1 always reads set; IF, IOPL and the rest of
            // the system bits are not a user program's to change here. NT,
            // AC and ID are: the 386 probe sets NT, the 486 probe flips AC and
            // the CPUID probe flips ID, and a program that sees none of them
            // takes itself for a 286 without CPUID and runs its generic code.
            // The word form writes the low sixteen bits alone.
            const writable = USER_FLAGS & (size === 2 ? 0xffff : -1);
            state.eflags = ((state.eflags & ~writable) | (value & writable) | 2) >>> 0;
            return;
        }
        case 'iret':
        {
            // To the same privilege: the flat code selector, and no other.
            const top = state.reg[4];
            const to = state.memory.read(top, size);
            const selector = state.memory.read((top + size) >>> 0, size);
            const flags = state.memory.read((top + 2 * size) >>> 0, size);
            if ((selector & 0xffff) !== SELECTORS[CS])
            {
                throw new Fault(13, instruction.eip);
            }
            const writable = USER_FLAGS & (size === 2 ? 0xffff : -1);
            state.reg[4] = (top + 3 * size) >>> 0;
            state.eflags = ((state.eflags & ~writable) | (flags & writable) | 2) >>> 0;
            state.eip = to;
            return;
        }
        case 'lahf':
            state.reg[0] = (state.reg[0] & 0xffff00ff | ((state.eflags & 0xd5) | 2) << 8) >>> 0;
            return;
        case 'sahf':
            state.eflags = (state.eflags & ~0xd5 | (state.reg[0] >>> 8) & 0xd5) >>> 0;
            return;
        case 'clc': state.eflags &= ~CF; return;
        case 'stc': state.eflags |= CF; return;
        case 'cmc': state.eflags ^= CF; return;
        case 'cld': state.eflags &= ~DF; return;
        case 'std': state.eflags |= DF; return;
        case 'jmp':
            state.eip = operands[0].kind === 'rel'
                ? /** @type {number} */ (operands[0].target)
                : read(state, op, operands[0]);
            return;
        case 'call':
        {
            // The target is read before the return address is pushed: a
            // memory operand relative to ESP names the caller's slot, not the
            // one below it -- read after the push, [esp+0x128] was [esp+0x124].
            const target = operands[0].kind === 'rel'
                ? /** @type {number} */ (operands[0].target)
                : read(state, op, operands[0]);
            push(state, next, instruction.prefixes.operand ? 2 : 4);
            state.eip = target;
            return;
        }
        case 'ret':
            state.eip = pop(state, instruction.prefixes.operand ? 2 : 4);
            if (operands.length === 1)
            {
                state.reg[4] = (state.reg[4] + /** @type {number} */ (operands[0].value)) >>> 0;
            }
            return;
        case 'leave':
            // A 16-bit leave moves SP (clearing the upper half) and pops BP;
            // the default moves ESP and pops EBP.
            // The load first: one that faults leaves esp as it was.
            if (size === 2)
            {
                const at = (state.reg[4] & 0xffff0000 | state.reg[5] & 0xffff) >>> 0;
                const value = state.memory.read(at, 2);
                state.reg[4] = (at + 2) >>> 0;
                state.reg[5] = (state.reg[5] & 0xffff0000 | value) >>> 0;
            }
            else
            {
                const value = state.memory.read(state.reg[5], 4);
                state.reg[4] = (state.reg[5] + 4) >>> 0;
                state.reg[5] = value;
            }
            return;
        case 'enter':
        {
            // The SDM's ENTER: a nesting level past zero copies the frame
            // pointers of the enclosing levels from the old frame, then pushes
            // the new frame's own.
            // Every access before esp and ebp move: one that faults leaves both.
            const frame = /** @type {number} */ (operands[0].value);
            const level = /** @type {number} */ (operands[1].value) & 31;
            const width = instruction.prefixes.operand ? 2 : 4;
            let sp = state.reg[4];
            let bp = state.reg[5];
            sp = (sp - width) >>> 0;
            state.memory.write(sp, width, bp & MASK[width]);
            const frameTemp = sp;
            for (let i = 1; i <= level; i++)
            {
                bp = (bp - width) >>> 0;
                const value = i === level ? frameTemp : state.memory.read(bp, width);
                sp = (sp - width) >>> 0;
                state.memory.write(sp, width, value & MASK[width]);
            }
            state.reg[5] = width === 2
                ? (state.reg[5] & 0xffff0000 | frameTemp & 0xffff) >>> 0 : frameTemp;
            state.reg[4] = (sp - frame) >>> 0;
            return;
        }
        case 'loop': case 'loope': case 'loopne': case 'jecxz':
        {
            if (op !== 'jecxz')
            {
                // Under the address-size prefix the count is CX: ECX's high half stays.
                state.reg[1] = instruction.prefixes.address
                    ? (state.reg[1] & 0xffff0000 | state.reg[1] - 1 & 0xffff) >>> 0
                    : (state.reg[1] - 1) >>> 0;
            }
            const count = instruction.prefixes.address ? state.reg[1] & 0xffff : state.reg[1];
            const zf = (state.eflags & ZF) !== 0;
            const taken = op === 'jecxz' ? count === 0
                : count !== 0 && (op === 'loop' || (op === 'loope' ? zf : !zf));
            if (taken)
            {
                state.eip = /** @type {number} */ (operands[0].target);
            }
            return;
        }
        case 'bt': case 'bts': case 'btr': case 'btc':
            bitTest(instruction, state);
            return;
        case 'bsf': case 'bsr':
        {
            const value = read(state, op, operands[1]);
            if (value === 0)
            {
                setFlags(state, instruction, ZF);
                return;
            }
            let index = op === 'bsf' ? 0 : size * 8 - 1;
            while (((value >>> index) & 1) === 0)
            {
                index += op === 'bsf' ? 1 : -1;
            }
            write(state, op, operands[0], index);
            setFlags(state, instruction, 0);
            return;
        }
        case 'crc32':
        {
            // CRC-32C (the Castagnoli polynomial, reflected: 0x82F63B78) of the
            // source's bytes, low first, into the destination as it stands: no
            // inversion before or after (the SDM's CRC32).
            let crc = state.reg[/** @type {number} */ (operands[0].reg)] >>> 0;
            const value = read(state, op, operands[1]) >>> 0;
            for (let i = 0; i < operands[1].size; i++)
            {
                crc ^= value >>> (i * 8) & 0xff;
                for (let bit = 0; bit < 8; bit++)
                {
                    crc = (crc >>> 1 ^ (crc & 1 ? 0x82f63b78 : 0)) >>> 0;
                }
            }
            write(state, op, operands[0], crc);
            return;
        }
        case 'movbe':
        {
            // A load or a store with its bytes reversed.
            const value = read(state, op, operands[1]) >>> 0;
            write(state, op, operands[0], size === 2 ? (value >>> 8 & 0xff | value << 8 & 0xff00)
                : ((value >>> 24) | (value >>> 8 & 0xff00) | (value << 8 & 0xff0000)
                    | (value << 24)) >>> 0);
            return;
        }
        case 'bswap':
        {
            const value = read(state, op, operands[0]);
            write(state, op, operands[0], ((value >>> 24) | (value >>> 8 & 0xff00)
                | (value << 8 & 0xff0000) | (value << 24)) >>> 0);
            return;
        }
        case 'cmpxchg':
        {
            const accumulator = (state.reg[0] & mask) >>> 0;
            const destination = read(state, op, operands[0]) >>> 0;
            const { flags } = subFlags(accumulator, destination, 0, size, arithmetic);
            if (accumulator === destination)
            {
                write(state, op, operands[0], read(state, op, operands[1]));
            }
            else
            {
                write(state, op, { kind: 'reg', size, reg: 0, high: false }, destination);
            }
            setFlags(state, instruction, flags);
            return;
        }
        case 'cmpxchg8b':
        {
            const at = operandAddress(state, operands[0]);
            const low = state.memory.read(at, 4);
            const high = state.memory.read(at + 4, 4);
            if (low === state.reg[0] && high === state.reg[2])
            {
                state.memory.write(at, 4, state.reg[3]);
                state.memory.write(at + 4, 4, state.reg[1]);
                state.eflags |= ZF;
            }
            else
            {
                state.reg[0] = low;
                state.reg[2] = high;
                state.eflags &= ~ZF;
            }
            return;
        }
        case 'movs': case 'stos': case 'lods': case 'cmps': case 'scas':
            stringInstruction(instruction, state);
            return;
        case 'int3':
            throw new Fault(3, next);
        case 'int':
            throw new Fault(/** @type {number} */ (operands[0].value), next);
        case 'into':
            if ((state.eflags & OF) !== 0)
            {
                throw new Fault(4, next);
            }
            return;
        case 'ud2': case 'ud1':
            throw new Fault(6, instruction.eip);
        case 'in':
            write(state, op, operands[0], state.ports
                ? state.ports.read(read(state, op, operands[1]) & 0xffff, operands[0].size)
                : MASK[operands[0].size]);
            return;
        case 'out':
        {
            // The trap port, as the model sees it: the value is recorded and
            // whoever runs the model answers it. Any other port is a device's.
            const port = read(state, op, operands[0]) & 0xffff;
            if (state.ports === undefined || port === state.ports.trapPort)
            {
                state.trapped.push(read(state, op, operands[1]));
                return;
            }
            state.ports.write(port, operands[1].size, read(state, op, operands[1]));
            return;
        }
        case 'salc':
            write(state, op, { kind: 'reg', size: 1, reg: 0, high: false }, cf ? 0xff : 0);
            return;
        case 'arpl':
        {
            const selector = read(state, op, operands[0]) & 0xffff;
            const requested = read(state, op, operands[1]) & 3;
            if ((selector & 3) < requested)
            {
                write(state, op, operands[0], (selector & ~3 | requested) & 0xffff);
                state.eflags |= ZF;
            }
            else
            {
                state.eflags &= ~ZF;
            }
            return;
        }
        case 'daa': case 'das':
        {
            const add = op === 'daa';
            const al = state.reg[0] & 0xff;
            const oldCf = (state.eflags & CF) !== 0;
            let carry = oldCf;
            let aux = (state.eflags & AF) !== 0;
            let value = al;
            if ((al & 0xf) > 9 || aux)
            {
                if (add)
                {
                    value += 6;
                    if (value > 0xff)
                    {
                        carry = true;
                    }
                }
                else
                {
                    value -= 6;
                    if (al < 6)
                    {
                        carry = true;
                    }
                }
                aux = true;
            }
            if (al > 0x99 || oldCf)
            {
                value += add ? 0x60 : -0x60;
                carry = true;
            }
            const result = value & 0xff;
            state.reg[0] = (state.reg[0] & 0xffffff00 | result) >>> 0;
            // The arithmetic flags only: DF, IF and the rest stay.
            state.eflags = (state.eflags & ~ARITH | logicFlags(result, 1) | (carry ? CF : 0)
                | (aux ? AF : 0)) >>> 0;
            return;
        }
        case 'aaa': case 'aas':
        {
            const ax = state.reg[0] & 0xffff;
            let value = ax;
            let adjusted = false;
            if ((ax & 0xf) > 9 || (state.eflags & AF) !== 0)
            {
                value = (ax + (op === 'aaa' ? 0x106 : -0x106)) & 0xffff;
                adjusted = true;
            }
            value &= 0xff0f;
            state.reg[0] = (state.reg[0] & 0xffff0000 | value) >>> 0;
            state.eflags = (state.eflags & ~ARITH | logicFlags(value & 0xff, 1)
                | (adjusted ? CF | AF : 0)) >>> 0;
            return;
        }
        case 'aam': case 'aad':
        {
            const base = /** @type {number} */ (operands[0].value);
            const al = state.reg[0] & 0xff;
            let result;
            if (op === 'aam')
            {
                if (base === 0)
                {
                    throw new Fault(0, instruction.eip);
                }
                result = (Math.floor(al / base) << 8 | al % base) & 0xffff;
                state.reg[0] = (state.reg[0] & 0xffff0000 | result) >>> 0;
            }
            else
            {
                const ah = state.reg[0] >>> 8 & 0xff;
                result = (al + ah * base) & 0xff;
                // AH is cleared: the whole low word is the new AL.
                state.reg[0] = (state.reg[0] & 0xffff0000 | result) >>> 0;
            }
            state.eflags = (state.eflags & ~ARITH | logicFlags(result & 0xff, 1)) >>> 0;
            return;
        }
        case 'xlat':
        {
            const base = state.reg[3];
            let at = (base + (state.reg[0] & 0xff)) >>> 0;
            if (operands[0].addressSize === 16)
            {
                at &= 0xffff;
            }
            if (operands[0].segment === 4)
            {
                at = (at + state.fsBase) >>> 0;
            }
            state.reg[0] = (state.reg[0] & 0xffffff00 | state.memory.read(at, 1)) >>> 0;
            return;
        }
        case 'fxsave': case 'fxrstor':
        {
            const where = operandAddress(state, instruction.operands[0]);
            if ((where & 15) !== 0)
            {
                throw new Fault(13, instruction.eip);
            }
            (op === 'fxsave' ? fxsave : fxrstor)(state, where);
            return;
        }
        case 'cpuid':
        {
            const answer = cpuidLeaf(state.reg[0], state.reg[1],
                topologyOf(state.layout, state.processor));
            state.reg[0] = answer.eax;
            state.reg[1] = answer.ecx;
            state.reg[2] = answer.edx;
            state.reg[3] = answer.ebx;
            return;
        }
        case 'sgdt':
        case 'sidt':
        {
            const table = op === 'sgdt' ? SYSTEM_TABLES.gdt : SYSTEM_TABLES.idt;
            const at = operandAddress(state, instruction.operands[0]);
            state.memory.write(at, 2, table.limit);
            state.memory.write((at + 2) >>> 0, 4, table.base);
            return;
        }
        case 'sldt':
        case 'str':
        case 'smsw':
        {
            const [dst] = instruction.operands;
            const value = systemWord(SYSTEM_TABLES, op);
            if (dst.kind === 'mem')
            {
                state.memory.write(operandAddress(state, dst), 2, value & 0xffff);
            }
            else
            {
                const reg = /** @type {number} */ (dst.reg);
                state.reg[reg] = (instruction.prefixes.operand
                    ? state.reg[reg] & 0xffff0000 | value & 0xffff : value) >>> 0;
            }
            return;
        }
        case 'rdtsc':
        {
            // The time-stamp counter is the host's clock: the low word to eax,
            // the high word to edx.
            const value = state.rdtsc ? state.rdtsc() : 0;
            state.reg[0] = value % 2 ** 32 >>> 0;
            state.reg[2] = Math.floor(value / 2 ** 32) >>> 0;
            return;
        }
        default:
            if (op.startsWith('set') && instruction.cc !== undefined)
            {
                write(state, op, operands[0], condition(instruction.cc, state.eflags) ? 1 : 0);
                return;
            }
            if (op.startsWith('cmov') && instruction.cc !== undefined)
            {
                // The source is read even when the move is not made, as the
                // processor does (a bad address faults either way).
                const value = read(state, op, operands[1]);
                if (condition(instruction.cc, state.eflags))
                {
                    write(state, op, operands[0], value);
                }
                return;
            }
            if (op.startsWith('j') && instruction.cc !== undefined)
            {
                if (condition(instruction.cc, state.eflags))
                {
                    state.eip = /** @type {number} */ (operands[0].target);
                }
                return;
            }
            throw new Unsupported(op);
    }
}

/** @param {import('./decode/decoder.js').Instruction} instruction @param {EvalState} state */
function shiftOrRotate(instruction, state){
    const { op, operands, size } = instruction;
    const count = read(state, op, operands[1]);
    const value = read(state, op, operands[0]);
    const out = shift(op, value, count, state.eflags, size, arithmetic);
    if (out !== null)
    {
        const { result, flags, written } = out;
        write(state, op, operands[0], result);
        setFlags(state, instruction, flags, written);
    }
}

/**
 * A zero count after masking leaves the value and flags alone.
 *
 * @param {string} op @param {number} value @param {number} count
 * @param {number} eflags the flags before, for rcl/rcr's carry in
 * @param {number} size
 * @param {typeof arithmetic} [out]
 * @returns {{ result: number, flags: number, written: number } | null}
 */
export function shift(op, value, count, eflags, size, out = { result: 0, flags: 0, written: 0 }){
    const bits = size * 8;
    const mask = MASK[size];
    count &= 31;
    const cf = (eflags & CF) !== 0 ? 1 : 0;
    if (count === 0)
    {
        return null;
    }
    let result;
    let carry;
    let overflow;
    switch (op)
    {
        case 'shl': case 'sal':
            result = count < bits ? (value << count) & mask : 0;
            carry = count <= bits ? (value >>> (bits - count)) & 1 : 0;
            overflow = ((result & SIGN[size]) !== 0 ? 1 : 0) ^ carry;
            break;
        case 'shr':
            result = count < bits ? (value >>> count) & mask : 0;
            carry = count <= bits ? (value >>> (count - 1)) & 1 : 0;
            overflow = (value & SIGN[size]) !== 0 ? 1 : 0;
            break;
        case 'sar':
        {
            const signed = value << (32 - bits) >> (32 - bits);
            result = (count < bits ? signed >> count : signed >> (bits - 1)) & mask;
            carry = count <= bits ? (signed >> (count - 1)) & 1 : (signed >> (bits - 1)) & 1;
            overflow = 0;
            break;
        }
        case 'rol':
            count %= bits;
            result = count === 0 ? value : ((value << count) | (value >>> (bits - count))) & mask;
            carry = result & 1;
            overflow = ((result & SIGN[size]) !== 0 ? 1 : 0) ^ carry;
            break;
        case 'ror':
            count %= bits;
            result = count === 0 ? value : ((value >>> count) | (value << (bits - count))) & mask;
            carry = (result & SIGN[size]) !== 0 ? 1 : 0;
            overflow = carry ^ ((result & (SIGN[size] >>> 1)) !== 0 ? 1 : 0);
            break;
        case 'rcl':
        {
            count %= bits + 1;
            let rotated = value;
            let c = cf;
            for (let i = 0; i < count; i++)
            {
                const top = (rotated & SIGN[size]) !== 0 ? 1 : 0;
                rotated = ((rotated << 1) | c) & mask;
                c = top;
            }
            result = rotated;
            carry = c;
            overflow = ((result & SIGN[size]) !== 0 ? 1 : 0) ^ carry;
            break;
        }
        default: // rcr
        {
            count %= bits + 1;
            let rotated = value;
            let c = cf;
            overflow = ((value & SIGN[size]) !== 0 ? 1 : 0) ^ cf;
            for (let i = 0; i < count; i++)
            {
                const low = rotated & 1;
                rotated = ((rotated >>> 1) | (c << (bits - 1))) & mask;
                c = low;
            }
            result = rotated;
            carry = c;
        }
    }
    const flags = (carry ? CF : 0) | (overflow ? OF : 0);
    const rotate = op === 'rol' || op === 'ror' || op === 'rcl' || op === 'rcr';
    out.result = result;
    out.flags = rotate ? flags : flags | resultFlags(result, size);
    out.written = rotate ? CF | OF : ARITH;
    return out;
}

/** @param {import('./decode/decoder.js').Instruction} instruction @param {EvalState} state */
function imul(instruction, state){
    const { op, operands, size } = instruction;
    const bits = size * 8;
    /** @param {number} value */
    const signed = value=>BigInt.asIntN(bits, BigInt(value));
    if (operands.length === 1)
    {
        const product = signed(state.reg[0] & MASK[size]) * signed(read(state, op, operands[0]));
        const low = Number(BigInt.asUintN(bits, product));
        const high = Number(BigInt.asUintN(bits, product >> BigInt(bits)));
        writeWide(size, state, low, high);
        const fits = BigInt.asIntN(bits, product) === product;
        setFlags(state, instruction, fits ? 0 : CF | OF);
        return;
    }
    const a = read(state, op, operands[operands.length === 3 ? 1 : 0]);
    const b = read(state, op, operands[operands.length === 3 ? 2 : 1]);
    const { result, flags } = imulTruncated(a, b, size, arithmetic);
    write(state, op, operands[0], result);
    setFlags(state, instruction, flags);
}

/**
 * The two- and three-operand imul: the product of `a` and `b` as signed
 * values of `size` bytes, truncated to that size, with CF and OF set when it
 * did not fit. The double product is exact below 2^53 and on the right side of
 * the limit above it, so the fit test needs no BigInt.
 *
 * @param {number} a @param {number} b @param {number} size
 * @param {{ result: number, flags: number }} [out]
 */
export function imulTruncated(a, b, size, out = { result: 0, flags: 0 }){
    const extend = 32 - size * 8;
    const x = a << extend >> extend;
    const y = b << extend >> extend;
    const product = x * y;
    const limit = 2 ** (size * 8 - 1);
    out.result = (Math.imul(x, y) & MASK[size]) >>> 0;
    out.flags = product >= -limit && product < limit ? 0 : CF | OF;
    return out;
}

/**
 * The wide result of mul/imul: al/ax, dx:ax or edx:eax.
 * @param {number} size @param {EvalState} state @param {number} low @param {number} high
 */
function writeWide(size, state, low, high){
    if (size === 1)
    {
        state.reg[0] = (state.reg[0] & 0xffff0000 | low | high << 8) >>> 0;
    }
    else if (size === 2)
    {
        state.reg[0] = (state.reg[0] & 0xffff0000 | low) >>> 0;
        state.reg[2] = (state.reg[2] & 0xffff0000 | high) >>> 0;
    }
    else
    {
        state.reg[0] = low >>> 0;
        state.reg[2] = high >>> 0;
    }
}

/** @param {import('./decode/decoder.js').Instruction} instruction @param {EvalState} state */
function divide(instruction, state){
    const { op, operands, size } = instruction;
    const bits = size * 8;
    const operand = read(state, op, operands[0]);
    const divisor = op === 'idiv' ? operand : operand >>> 0;
    if (divisor === 0)
    {
        throw new Fault(0, instruction.eip);
    }
    let dividend;
    if (size === 1)
    {
        dividend = BigInt(state.reg[0] & 0xffff);
    }
    else if (size === 2)
    {
        dividend = BigInt((state.reg[2] & 0xffff) << 16 | (state.reg[0] & 0xffff)) & 0xffffffffn;
    }
    else
    {
        dividend = (BigInt(state.reg[2]) << 32n) | BigInt(state.reg[0]);
    }
    let quotient;
    let remainder;
    if (op === 'div')
    {
        quotient = dividend / BigInt(divisor);
        remainder = dividend % BigInt(divisor);
        if (quotient > BigInt(MASK[size]))
        {
            throw new Fault(0, instruction.eip);
        }
    }
    else
    {
        const signedDividend = BigInt.asIntN(bits * 2, dividend);
        const signedDivisor = BigInt.asIntN(bits, BigInt(divisor));
        quotient = signedDividend / signedDivisor;
        remainder = signedDividend % signedDivisor;
        if (BigInt.asIntN(bits, quotient) !== quotient)
        {
            throw new Fault(0, instruction.eip);
        }
    }
    writeWide(size, state,
        Number(BigInt.asUintN(bits, quotient)), Number(BigInt.asUintN(bits, remainder)));
    // Every flag undefined: left as they were.
}

/** @param {import('./decode/decoder.js').Instruction} instruction @param {EvalState} state */
function bitTest(instruction, state){
    const { op, operands, size } = instruction;
    const bits = size * 8;
    let offset = read(state, op, operands[1]);
    /** @type {import('./decode/decoder.js').Operand} */
    let target = operands[0];
    if (target.kind === 'mem' && operands[1].kind === 'reg')
    {
        // A register bit offset addresses memory beyond the operand: the
        // word that holds the bit is the one at the signed offset.
        const signedOffset = offset << (32 - bits) >> (32 - bits);
        const byteOffset = Math.floor(signedOffset / bits) * size;
        target = { ...target, disp: ((target.disp ?? 0) + byteOffset) | 0 };
        offset = ((signedOffset % bits) + bits) % bits;
    }
    else
    {
        offset &= bits - 1;
    }
    const value = read(state, op, target);
    const bit = (value >>> offset) & 1;
    if (op === 'bts')
    {
        write(state, op, target, value | (1 << offset));
    }
    else if (op === 'btr')
    {
        write(state, op, target, value & ~(1 << offset));
    }
    else if (op === 'btc')
    {
        write(state, op, target, value ^ (1 << offset));
    }
    setFlags(state, instruction, bit ? CF : 0);
}

/** A repeated string instruction's work, as `emit/integer.js` charges it: a unit of the budget
 * for these bytes copied or filled, and for each element taken one by one, so many at a time. */
export const WORK_SHIFT = 4;
export const WORK_ELEMENTS = 1024;

/**
 * Charges the run `units` for what an instruction with more to do did, and answers whether its
 * budget is spent: the instruction is left where it stands then, begun again by the next run.
 *
 * @param {{ retired: number, until?: number, work?: number }} state @param {number} units
 */
export function chargeWork(state, units){
    if (state.until === undefined)
    {
        return false;
    }
    state.work = (state.work ?? 0) + units;
    state.until -= units;
    // The instruction is counted already, and is not to be if it is left.
    return state.retired - 1 >= state.until;
}

/** @param {import('./decode/decoder.js').Instruction} instruction @param {EvalState} state */
function stringInstruction(instruction, state){
    const { op, operands, size, prefixes } = instruction;
    const step = (state.eflags & DF) !== 0 ? -size : size;
    const repeat = prefixes.rep || prefixes.repne;
    const countMask = prefixes.address ? 0xffff : 0xffffffff;
    /** @param {number} index @param {number} by */
    const advance = (index, by)=>{
        state.reg[index] = prefixes.address
            ? (state.reg[index] & 0xffff0000 | (state.reg[index] + by) & 0xffff) >>> 0
            : (state.reg[index] + by) >>> 0;
    };
    // A `rep movs` or `rep stos` offers its elements to the memory's bulk path
    // (`Memory.repeat`) first, a `repe`/`repne` `cmps` or `scas` those that do
    // not stop it (`Memory.pass`); whatever they leave takes the one below.
    const plain = repeat && !state.stepping && !prefixes.address
        && !operands.some(operand=>operand.kind === 'mem' && operand.segment === 4);
    const bulk = plain && (op === 'movs' || op === 'stos') && state.memory.repeat !== undefined;
    const passing = plain && (op === 'cmps' || op === 'scas') && state.memory.pass !== undefined;
    /** Whether the instruction, going on, is left here for the next run. @param {number} units */
    const left = units=>{
        if (state.reg[1] === 0 || !chargeWork(state, units))
        {
            return false;
        }
        state.eip = instruction.eip;
        state.retired--;
        return true;
    };
    for (;;)
    {
        if (repeat && (state.reg[1] & countMask) === 0)
        {
            return;
        }
        if (bulk)
        {
            const moved = state.memory.repeat?.(op === 'movs', state.reg[7], state.reg[6], size,
                state.reg[1], op === 'stos' ? read(state, op, operands[1]) : 0, step < 0) ?? 0;
            if (moved > 0)
            {
                advance(7, moved * step);
                if (op === 'movs')
                {
                    advance(6, moved * step);
                }
                advance(1, -moved);
                if (left(moved * size >> WORK_SHIFT))
                {
                    return;
                }
                continue;
            }
        }
        else if (passing)
        {
            const passed = state.memory.pass?.(op === 'cmps', state.reg[7], state.reg[6], size,
                state.reg[1], op === 'scas' ? read(state, op, operands[0]) : 0,
                step < 0, !prefixes.rep) ?? 0;
            advance(7, passed * step);
            if (op === 'cmps')
            {
                advance(6, passed * step);
            }
            advance(1, -passed);
            if (passed > 0 && left(passed))
            {
                return;
            }
        }
        let done = false;
        switch (op)
        {
            case 'movs':
                write(state, op, operands[0], read(state, op, operands[1]));
                advance(6, step);
                advance(7, step);
                break;
            case 'stos':
                write(state, op, operands[0], read(state, op, operands[1]));
                advance(7, step);
                break;
            case 'lods':
                write(state, op, operands[0], read(state, op, operands[1]));
                advance(6, step);
                break;
            case 'cmps':
            {
                const { flags } = subFlags(read(state, op, operands[0]),
                    read(state, op, operands[1]), 0, size, arithmetic);
                setFlags(state, instruction, flags);
                advance(6, step);
                advance(7, step);
                done = repeat && ((flags & ZF) !== 0) !== prefixes.rep;
                break;
            }
            default: // scas
            {
                const { flags } = subFlags(read(state, op, operands[0]),
                    read(state, op, operands[1]), 0, size, arithmetic);
                setFlags(state, instruction, flags);
                advance(7, step);
                done = repeat && ((flags & ZF) !== 0) !== prefixes.rep;
            }
        }
        if (!repeat)
        {
            return;
        }
        advance(1, -1);
        if (done)
        {
            return;
        }
        if (state.stepping && (state.reg[1] & countMask) !== 0)
        {
            state.eip = instruction.eip;
            return;
        }
        if ((state.reg[1] & (WORK_ELEMENTS - 1)) === 0 && left(WORK_ELEMENTS))
        {
            return;
        }
    }
}

export { REGISTERS, MASK };

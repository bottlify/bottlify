/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which long-mode instructions the shared emitter translates at the 64-bit
 * width (`integer.js`, `simd.js`): what `formRegion` ends a block before in
 * long mode, so the interpreter runs the rest. Apart from the emitter, as the
 * former takes it on every thread a region is formed on, a worker's included.
 */

import { isX87Opcode } from '../decode/decoder.js';

/** @typedef {import('../decode/decoder.js').Instruction} Instruction */

/** The long-mode instructions this emitter translates so far, by mnemonic. */
export const LONG_OPS = new Set([
    'nop', 'mov', 'movzx', 'movsx', 'movsxd', 'lea', 'add', 'adc', 'sub', 'sbb', 'cmp', 'and',
    'or', 'xor', 'test', 'inc', 'dec', 'neg', 'not', 'push', 'pop', 'jmp', 'call', 'ret', 'hlt',
    'shl', 'sal', 'shr', 'sar', 'rol', 'ror', 'rcl', 'rcr', 'imul', 'mul', 'div', 'idiv',
    'xchg', 'popcnt', 'cwde', 'cdq', 'leave', 'bsf', 'bsr', 'bswap', 'prefetch', 'prefetchw',
    'prefetchnta', 'prefetcht0', 'prefetcht1', 'prefetcht2', 'lfence', 'mfence', 'sfence', 'pause',
    'clflush', 'rdtsc',
    'emms', 'ldmxcsr', 'stmxcsr', 'bt', 'bts', 'btr', 'btc',
    'clc', 'stc', 'cmc', 'cld', 'std', 'lahf', 'sahf', 'pushf', 'popf', 'xadd', 'cmpxchg',
    'cmpxchg8b', 'cmpxchg16b', 'movnti', 'shld', 'shrd', 'loop', 'loope', 'loopne', 'jecxz',
]);

/**
 * The x87 instructions long mode leaves to the interpreter: the emitter's own
 * (`x87.js`'s `LEFT_OUT`), and the environment's and the whole state's images,
 * whose tag word the emitter derives from a register's double where the
 * interpreter keeps the class of what was loaded.
 */
export const X87_LEFT = new Set(['fxsave', 'fxrstor', 'fbld', 'fbstp', 'fnstenv', 'fstenv',
    'fldenv', 'fnsave', 'fsave', 'frstor']);

/** The string instructions, `rep` and DF either way. */
export const STRING_OPS = new Set(['movs', 'stos', 'lods', 'cmps', 'scas']);

/**
 * What a `lock` prefix may stand on: its plain form on one executor, one
 * indivisible access under the atomic variant (`emitLockedLong`).
 */
export const LOCKABLE = new Set(['add', 'adc', 'and', 'btc', 'btr', 'bts', 'cmpxchg', 'cmpxchg8b',
    'cmpxchg16b',
    'dec', 'inc', 'neg', 'not', 'or', 'sbb', 'sub', 'xor', 'xadd', 'xchg']);

/**
 * The SIMD operations the long-mode emitter leaves to the interpreter: those
 * that address memory through a register of their own (edi).
 */
export const LONG_SIMD_LEFT = new Set(['maskmovq', 'maskmovdqu']);

/** The SIMD operations whose general operand may be a quadword register. */
export const LONG_SIMD_QUAD = new Set(['movd', 'cvtsi2ss', 'cvtsi2sd', 'cvttss2si', 'cvtss2si',
    'cvttsd2si', 'cvtsd2si', 'pextrd', 'pinsrd']);

/**
 * Whether the emitter translates a long-mode instruction: its operation one
 * it has a quadword's case for, its operands general registers, immediates,
 * memory addressed at 64 bits and direct targets. Forming ends a block before
 * any other (`formRegion`'s `translates`, its default in long mode), which the
 * interpreter runs.
 *
 * @param {Instruction} instruction
 */
export function translatesLong(instruction){
    const { op, operands, prefixes, cc } = instruction;
    if (op === 'crt')
    {
        // A C runtime operation (`crt.js`), at either width.
        return true;
    }
    if (prefixes.lock && (!LOCKABLE.has(op) || instruction.memory !== true)
        || (op === 'jmp' || op === 'call') && operands[0].kind !== 'rel'
        && operands[0].size !== 8)
    {
        return false;
    }
    if (isX87Opcode(instruction.opcode))
    {
        // The x87 emitter's (`x87.js`), which leaves the whole state's images
        // and packed BCD to the interpreter.
        return !X87_LEFT.has(op) && flatMemory(operands);
    }
    let simd = LONG_SIMD_QUAD.has(op);
    let quadRegister = false;
    for (let at = 0; at < operands.length; at++)
    {
        const { kind, size } = operands[at];
        simd ||= kind === 'xmm' || kind === 'mm';
        quadRegister ||= kind === 'reg' && size === 8;
    }
    if (simd)
    {
        // A general register other SIMD operations read or write as a dword only.
        if (LONG_SIMD_LEFT.has(op) || quadRegister && !LONG_SIMD_QUAD.has(op))
        {
            return false;
        }
    }
    else if (STRING_OPS.has(op))
    {
        // rsi, rdi and rcx as quadwords, and a source of a segment with no base.
        return flatMemory(operands);
    }
    else if (op === 'out')
    {
        // `out dx, eax`, the host's call channel where dx names the trap port.
        return operands[0].kind === 'reg' && operands[1].size === 4;
    }
    else if (!LONG_OPS.has(op) && !(cc !== undefined && (op.startsWith('j') && op !== 'jecxz'
        || op.startsWith('cmov') || op.startsWith('set'))))
    {
        return false;
    }
    for (let at = 0; at < operands.length; at++)
    {
        const { kind, size, addressSize } = operands[at];
        if (!(kind === 'reg' && size > 0 || kind === 'xmm' || kind === 'mm' || kind === 'imm'
            || kind === 'rel' || kind === 'mem' && (addressSize === 64 || op === 'lea')))
        {
            return false;
        }
    }
    return true;
}

/**
 * Whether every memory operand of `operands` is addressed at 64 bits in a segment with no
 * base. Loops rather than `every` with a closure: forming asks it of every instruction.
 *
 * @param {Instruction['operands']} operands
 */
function flatMemory(operands){
    for (let at = 0; at < operands.length; at++)
    {
        const { kind, addressSize, segment } = operands[at];
        if (kind === 'mem' && !(addressSize === 64 && segment !== 4 && segment !== 5))
        {
            return false;
        }
    }
    return true;
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * register-values - the registers a walk over instructions follows, each against the value it
 * began with, and what an instruction does to them. A module of its own: `memory.js` and
 * `region.js` import each other, and each makes some as it loads; and a runtime that emits
 * nothing follows them too (`runtime/seam.js`).
 */

import { isX87Opcode } from '../decode/decoder.js';
import { CRT_EFFECTS } from '../helpers.js';

/**
 * @typedef {{ sym: Int32Array, delta: Float64Array, next: { n: number },
 *     isym?: Int32Array, iscale?: Int32Array, cuts: number }} Values
 *     what each register holds: a value the planner cannot see into (`sym`),
 *     moved by a known amount (`delta`); in a long-mode loop's plan also
 *     another such value times a scale (`isym`, -1 for none, `iscale`), and
 *     how many values a dword write cut to their low half (`cuts`, the rows in `memory.js`)
 */

/** @param {number} regs @returns {Values} */
const newValues = regs=>({ sym: new Int32Array(regs), delta: new Float64Array(regs),
    next: { n: 0 }, isym: undefined, iscale: undefined, cuts: 0 });

/**
 * The registers one walk follows, of each width: a thread's, for its walks one after another.
 * Each that may run inside another has its own (`PLANNED`, `CHANGED`, `TURNED`).
 */
export class RegisterValues {
    narrow = newValues(8);
    wide = newValues(16);

    /** Those of a width, no value given yet (`freshValues`). @param {number} regs */
    of(regs){
        const values = regs === 16 ? this.wide : this.narrow;
        values.next.n = 0;
        values.cuts = 0;
        return values;
    }
}

/** Each entry starts with distinct register values.
 * @param {Values} values */
export function freshValues(values){
    const { sym, delta, next } = values;
    for (let r = 0; r < sym.length; r++)
    {
        sym[r] = next.n++;
        delta[r] = 0;
    }
    return values;
}

/** Integer operations whose memory destination is read and written. */
export const INT_RW = new Set([
    'add', 'sub', 'adc', 'sbb', 'and', 'or', 'xor', 'inc', 'dec', 'not', 'neg',
    'shl', 'shr', 'sar', 'rol', 'ror', 'rcl', 'rcr', 'shld', 'shrd',
]);
/** Integer operations that write their first operand and no other register. */
export const INT_WRITE_DST = new Set([
    ...INT_RW, 'mov', 'movzx', 'movsx', 'movsxd', 'imul', 'bsf', 'bsr', 'bswap',
    'cvttss2si', 'cvtss2si', 'cvttsd2si', 'cvtsd2si', 'movmskps', 'movmskpd', 'pmovmskb',
]);
/** Integer operations that write no register. */
export const INT_PURE = new Set(['cmp', 'test', 'nop', 'bt']);
/** The string instructions by the pointers they move. */
export const STRING_POINTERS = new Map([
    ['movs', [6, 7]], ['cmps', [6, 7]], ['lods', [6]], ['stos', [7]], ['scas', [7]],
]);
/** @param {import('../decode/decoder.js').Operand} operand */
export const isXmm = operand=>operand.kind === 'xmm';

/**
 * A number the decoder gives, as a small integer where it is one: its operands'
 * fields hold doubles (some values pass 2^30), and a double stored into the
 * planner's registers turned their arrays to doubles, each read of them then a
 * number made anew.
 *
 * @param {number} value
 */
export function smallOf(value){
    return (value | 0) === value ? value | 0 : value;
}

/**
 * A register given a value of its own.
 *
 * @param {Values} values @param {number} r
 */
export function bumpReg(values, r){
    values.sym[r] = values.next.n++;
    values.delta[r] = 0;
    if (values.isym)
    {
        values.isym[r] = -1;
    }
}

/**
 * A register given another's value, moved by `by`.
 *
 * @param {Values} values @param {number} r @param {number} from @param {number} by
 */
export function copyReg(values, r, from, by){
    values.sym[r] = values.sym[from];
    values.delta[r] = values.delta[from] + by;
    if (values.isym && values.iscale)
    {
        values.isym[r] = values.isym[from];
        values.iscale[r] = values.iscale[from];
    }
}

/** Operations that write no general register. */
const FLAGS_ONLY = new Set(['cld', 'std', 'clc', 'stc', 'cmc', 'sahf']);
/** By operation, whether `effect` knows what it writes from the operation alone. */
/** @type {Map<string, boolean>} */
const KNOWN_OPS = new Map();

/**
 * What an instruction does to the registers the planner follows: moved by a constant, copied from
 * another with an offset, or given a value of its own, as every one is by an operation not known.
 * `forward`: DF is known clear, so a string instruction moves its pointers by its size. `word`: a
 * register's width; in long mode a dword write gives a value of its own, for it zero-extends.
 *
 * @param {import('../decode/decoder.js').Instruction} ins @param {Values} values
 * @param {boolean} [forward] @param {4 | 8} [word]
 */
export function effect(ins, values, forward = false, word = 4){
    const { op, operands, prefixes } = ins;
    const dst = operands[0], src = operands[1];
    const { sym, delta } = values;
    const reg32 = dst?.kind === 'reg' && dst.size === word ? /** @type {number} */ (dst.reg) : -1;
    const from = src?.kind === 'reg' && src.size === word ? /** @type {number} */ (src.reg) : -1;
    const pointers = STRING_POINTERS.get(op);
    if (pointers !== undefined && !prefixes.address)
    {
        const repeat = prefixes.rep || prefixes.repne;
        for (let k = 0; k < pointers.length; k++)
        {
            const r = pointers[k];
            if (forward && !repeat)
            {
                delta[r] += ins.size;
            }
            else
            {
                bumpReg(values, r);
            }
        }
        if (repeat)
        {
            bumpReg(values, 1);
        }
        if (op === 'lods')
        {
            bumpReg(values, 0);
        }
        return;
    }
    if (op === 'push' && (ins.size === word || ins.size === 2) && dst.kind !== 'seg')
    {
        delta[4] -= ins.size;
        return;
    }
    if (op === 'pop' && reg32 >= 0)
    {
        delta[4] += word;
        bumpReg(values, reg32);
        return;
    }
    if ((op === 'pushf' || op === 'popf' || op === 'call' || op === 'ret') && !prefixes.operand)
    {
        // A call pushes its return address; a return pops it, and imm16 more.
        delta[4] += op === 'pushf' || op === 'call' ? -word
            : word + (op === 'ret' && dst?.kind === 'imm'
                ? smallOf(/** @type {number} */ (dst.value)) : 0);
        return;
    }
    if (op === 'leave' && !prefixes.operand)
    {
        copyReg(values, 4, 5, word);
        bumpReg(values, 5);
        return;
    }
    if ((op === 'add' || op === 'sub') && reg32 >= 0 && src.kind === 'imm')
    {
        delta[reg32] += (op === 'add' ? 1 : -1) * smallOf(/** @type {number} */ (src.value));
        return;
    }
    if ((op === 'inc' || op === 'dec') && reg32 >= 0)
    {
        delta[reg32] += op === 'inc' ? 1 : -1;
        return;
    }
    if (op === 'mov' && reg32 >= 0 && from >= 0)
    {
        copyReg(values, reg32, from, 0);
        return;
    }
    if (op === 'xchg' && reg32 >= 0 && from >= 0)
    {
        const held = sym[reg32], by = delta[reg32];
        const heldIndex = values.isym?.[reg32] ?? -1, heldScale = values.iscale?.[reg32] ?? 1;
        copyReg(values, reg32, from, 0);
        sym[from] = held;
        delta[from] = by;
        if (values.isym && values.iscale)
        {
            values.isym[from] = heldIndex;
            values.iscale[from] = heldScale;
        }
        return;
    }
    if (op === 'lea' && reg32 >= 0)
    {
        if ((src.base ?? -1) >= 0 && (src.index ?? -1) < 0
            && src.addressSize !== (word === 8 ? 32 : 16) && !src.rip)
        {
            copyReg(values, reg32, /** @type {number} */ (src.base), smallOf(src.disp ?? 0));
        }
        else
        {
            bumpReg(values, reg32);
        }
        return;
    }
    if (op === 'crt')
    {
        // A C runtime operation (`crt.js`): what it writes, and esp as it moves it.
        const { writes, esp } = CRT_EFFECTS[/** @type {import('../helpers.js').Crt} */ (ins.crt)];
        for (let m = 0; m < writes.length; m++)
        {
            const r = writes[m];
            bumpReg(values, r);
        }
        if (esp === null)
        {
            bumpReg(values, 4);
        }
        else
        {
            delta[4] += esp;
        }
        return;
    }
    if (op === 'cdq' || op === 'cwde')
    {
        bumpReg(values, op === 'cdq' ? 2 : 0);
        return;
    }
    if ((op === 'imul' && operands.length === 1) || op === 'mul' || op === 'div'
        || op === 'idiv' || op === 'rdtsc')
    {
        // edx:eax.
        bumpReg(values, 0);
        bumpReg(values, 2);
        return;
    }
    if (op === 'loop' || op === 'loope' || op === 'loopne')
    {
        if (prefixes.address)
        {
            bumpReg(values, 1);
        }
        else
        {
            delta[1]--;
        }
        return;
    }
    if (FLAGS_ONLY.has(op))
    {
        return;
    }
    if (op === 'pcmpistri' || op === 'pcmpestri')
    {
        // Its answer goes to ecx, which is no operand it is read by.
        bumpReg(values, 1);
        return;
    }
    let byOp = KNOWN_OPS.get(op);
    if (byOp === undefined)
    {
        byOp = INT_WRITE_DST.has(op) || INT_PURE.has(op) || op.startsWith('j')
            || op.startsWith('set') || op.startsWith('cmov');
        KNOWN_OPS.set(op, byOp);
    }
    const known = byOp || isX87Opcode(ins.opcode) || operands.some(isXmm);
    if (!known || op === 'push' || op === 'pop')
    {
        for (let r = 0; r < sym.length; r++)
        {
            bumpReg(values, r);
        }
        return;
    }
    if (dst?.kind === 'reg' && !INT_PURE.has(op))
    {
        bumpReg(values, /** @type {number} */ (dst.reg));
    }
}

/** What writes its first operand and no register else, every set and cmov beside. */
const FIRST_ALONE = new Set([...INT_RW, ...INT_PURE, 'mov', 'movzx', 'movsx', 'movsxd', 'lea',
    'bsf', 'bsr', 'bswap', 'imul']);

/**
 * Whether an instruction is known to leave a register as it was. Of few operations, and the same
 * in both emitters (`plan.rs`): of any other the answer is no.
 *
 * @param {import('../decode/decoder.js').Instruction} ins @param {number} r  not the stack's
 */
export function leavesAlone({ op, operands }, r){
    if (op === 'push')
    {
        return true;
    }
    const dst = operands[0];
    return (FIRST_ALONE.has(op) ? op !== 'imul' || operands.length > 1
        : op.startsWith('set') || op.startsWith('cmov'))
        && (dst?.kind !== 'reg' || dst.reg !== r || INT_PURE.has(op));
}

/** Of a few instructions looked at (`registersChanged`). */
const CHANGED = new RegisterValues();

/**
 * The registers a block leaves holding other values than it found (`effect`),
 * as a mask: one moved and moved back -- `add ebx, 4`, `sub ebx, 4` -- holds
 * its own again, one popped or written from memory never does.
 *
 * @param {import('../decode/decoder.js').Instruction[]} instructions
 * @param {4 | 8} [word]  (`effect`)
 */
export function registersChanged(instructions, word = 4){
    const values = freshValues(CHANGED.of(word === 8 ? 16 : 8));
    for (let k = 0; k < instructions.length; k++)
    {
        effect(instructions[k], values, false, word);
    }
    let mask = 0;
    for (let r = 0; r < values.sym.length; r++)
    {
        mask |= values.sym[r] !== r || values.delta[r] !== 0 ? 1 << r : 0;
    }
    return mask;
}

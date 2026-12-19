/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * x87-stack - what an x87 or MMX instruction does to the register stack: where it moves
 * the top, which registers `fxch` swaps, and which stack words it reads and leaves
 * (`stackUse`). Forming notes each instruction's effect as a number (`stackEffect`) and
 * folds a block's into one transition, which the tracker (`trackRegion`) applies without
 * the block's records (`afterBlock`).
 */

import { isX87Opcode } from '../decode/decoder.js';

/** @typedef {import('../decode/decoder.js').Instruction} Instruction */
/** @typedef {import('../decode/decoder.js').Operand} Operand */

/** @param {Instruction} instruction */
export function isX87(instruction){
    return isX87Opcode(instruction.opcode);
}

/** The instructions this step leaves to the other executor. */
const LEFT_OUT = new Set([
    'fxsave', 'fxrstor', 'fbld',
]);

/**
 * A stack state as one integer, as the planning's tables hold it per block: the top in
 * bits 0-2, register k's local in bits 3k+3 to 3k+5. Never negative: -1 is no state.
 */
export const IDENTITY = 0o76543210 << 3;
/** @param {number} packed @param {number} k */
export const slotOf = (packed, k)=>packed >> 3 * k + 3 & 7;
/** @param {number} packed @param {number} top */
export const withTop = (packed, top)=>packed & ~7 | top & 7;

/** @param {readonly Operand[]} operands */
export function hasMm(operands){
    for (let i = 0; i < operands.length; i++)
    {
        if (operands[i].kind === 'mm')
        {
            return true;
        }
    }
    return false;
}

/** An effect's bits 0-2: how far the top moves, modulo 8. */
const MOVES = 7;
/** Bits 3-5: the ST(i) `fxch` swaps with ST(0). */
const SWAPS = 3;
/** The top set to zero: an MMX instruction, as the processor does, `fninit`, `fnsave`. */
const RESETS = 1 << 6;
/** Left to the other executor: the tracking ends. */
const STOPS = 1 << 7;
/** An x87 instruction that reads a register before it pushes or marks one (`stackUse`). */
const READS = 1 << 8;
/** One that pushes, marks a register or leaves every one known, reading none first. */
const SETTLES = 1 << 9;
/** How many bits an effect takes. */
export const EFFECT_BITS = 10;

/**
 * What an instruction does to the top and the permutation, as an effect: 0 for one that
 * does nothing to them.
 * @param {Instruction} instruction
 */
function topEffect(instruction){
    const { op, operands } = instruction;
    if (!isX87(instruction))
    {
        // An MMX instruction puts the stack in the MMX state, as the processor
        // does: the top at zero and every register held, and `emms` the top at
        // zero and every register empty. The hold is the run-time empty mask
        // the instruction's own emission sets; the top is the tracker's, so the
        // x87 after it in the region is compiled for a top of zero.
        return op === 'emms' || hasMm(operands) ? RESETS : 0;
    }
    if (LEFT_OUT.has(op))
    {
        return STOPS;
    }
    switch (op)
    {
        case 'fld': case 'fild': case 'fld1': case 'fldz': case 'fldpi': case 'fldl2e':
        case 'fldln2': case 'fldlg2': case 'fldl2t': case 'fxtract': case 'fsincos':
        case 'fptan': case 'fdecstp':
            return 7;
        case 'fpatan': case 'fyl2x': case 'fyl2xp1':
        case 'fstp': case 'fistp': case 'fisttp': case 'fbstp': case 'faddp': case 'fsubp':
        case 'fsubrp': case 'fmulp': case 'fdivp': case 'fdivrp': case 'fcomp': case 'fucomp':
        case 'fcomip': case 'fucomip': case 'ffreep': case 'ficomp': case 'fincstp':
            return 1;
        case 'fcompp': case 'fucompp':
            return 2;
        case 'fxch':
            return (/** @type {number} */ (operands[1].reg) & 7) << SWAPS;
        case 'fninit': case 'fnsave':
            return RESETS;
        default:
            return 0;
    }
}

/**
 * What an instruction does to the stack, as forming notes it of each (`Notes`): its effect
 * on the top and the permutation, and for an x87 one whether it reads a register before
 * it pushes or marks one - what the code after a call is looked at for (`topAfterCall`).
 * @param {Instruction} instruction
 */
export function stackEffect(instruction){
    const effect = topEffect(instruction);
    if (!isX87(instruction))
    {
        return effect;
    }
    const use = stackUse(instruction, 0, FORMING);
    return effect | (use.sourceCount > 0 ? READS
        : use.pushes || use.whole !== null || use.markCount > 0 ? SETTLES : 0);
}

/**
 * A packed state after an effect: -1 where the tracking ends.
 * @param {number} effect @param {number} state
 */
function applyEffect(effect, state){
    if ((effect & STOPS) !== 0)
    {
        return -1;
    }
    if ((effect & RESETS) !== 0)
    {
        return withTop(state, 0);
    }
    const swapped = effect >> SWAPS & 7;
    if (swapped !== 0)
    {
        const a = state & 7;
        const c = a + swapped & 7;
        const held = slotOf(state, a);
        return state & ~(7 << 3 * a + 3 | 7 << 3 * c + 3)
            | slotOf(state, c) << 3 * a + 3 | held << 3 * c + 3;
    }
    return withTop(state, (state & 7) + (effect & MOVES));
}

/**
 * The packed state after one instruction: -1 where the tracking ends.
 * @param {Instruction} instruction @param {number} state
 */
export const stepPacked = (instruction, state)=>applyEffect(topEffect(instruction), state);

/**
 * A block's transition, folded from its instructions' effects in order: `stack` the state
 * it leaves from the identity at top 0 up to its first reset (-1 where the tracking ends
 * in it), `reset` the state after that reset from the identity at top 0 (-1 for none),
 * `reads` whether the first of its x87 instructions to read or settle a register reads.
 * Every x87 instruction moves the top and the registers relative to the top, so the part
 * before a reset is the same at any top turned by it; past a reset the top is known.
 */
export class StackFold {
    constructor(){
        this.stack = IDENTITY;
        this.reset = -1;
        this.look = 0;
    }

    /** Back to a block with no instruction: one fold serves every block formed. */
    begin(){
        this.stack = IDENTITY;
        this.reset = -1;
        this.look = 0;
        return this;
    }

    /** @param {number} effect */
    add(effect){
        if (effect === 0)
        {
            return;
        }
        if (this.look === 0)
        {
            this.look = effect & (READS | SETTLES);
        }
        if (this.stack < 0)
        {
            return;
        }
        if ((effect & STOPS) !== 0)
        {
            this.stack = -1;
        }
        else if (this.reset < 0 && (effect & RESETS) !== 0)
        {
            // Its registers in their places at top 0: what comes after is told by those.
            this.reset = IDENTITY;
        }
        else if (this.reset >= 0)
        {
            this.reset = applyEffect(effect, this.reset);
        }
        else
        {
            this.stack = applyEffect(effect, this.stack);
        }
    }

    get reads(){
        return this.look === READS;
    }
}

/**
 * The packed state a block leaves from the one it starts in, by its transition: -1 where
 * the tracking ends in it.
 * @param {{ x87Stack: number, x87Reset: number }} block @param {number} state
 */
export function afterBlock({ x87Stack: stack, x87Reset: reset }, state){
    if (stack < 0)
    {
        return -1;
    }
    const top = state & 7;
    let after = withTop(state, top + (stack & 7));
    if (stack >> 3 !== IDENTITY >> 3)
    {
        // Register k of the identity's frame is register k + top of this one.
        after = top + (stack & 7) & 7;
        for (let k = 0; k < 8; k++)
        {
            after |= slotOf(state, slotOf(stack, k) + top & 7) << 3 * (k + top & 7) + 3;
        }
    }
    if (reset < 0)
    {
        return after;
    }
    let past = reset & 7;
    for (let k = 0; k < 8; k++)
    {
        past |= slotOf(after, slotOf(reset, k)) << 3 * k + 3;
    }
    return past;
}

/**
 * What one x87 instruction does to the stack words, as its lowering has it:
 * the ST(i) it reads (checked for an empty register, `guard`), the ST(i) it
 * writes, whether it pushes (checked for a held one, C1 cleared), and the
 * physical registers it leaves held (1), empty (0) or either (-1), in order.
 * A register written is held after it, as the processor tags it: a source
 * found empty is written the indefinite. Every one written is also a source,
 * so the guard decides it held on both its ways.
 *
 * A record of it is made once for each reader and written over by each `stackUse`.
 *
 * @typedef {Object} StackUse
 * @property {number} sourceCount
 * @property {number[]} sources  the first `sourceCount`
 * @property {number} writeCount
 * @property {number[]} writes   the first `writeCount`
 * @property {boolean} pushes
 * @property {number} markCount
 * @property {number[]} markAt    the physical register of each mark, the first `markCount`
 * @property {number[]} markHeld  each mark's held (1), empty (0) or either (-1)
 * @property {'empty' | 'unknown' | null} whole  every register left empty, or unknown
 * @property {'keep' | 'clear' | 'lost'} c1  C1 after it, beside its push's clear
 */

/** @returns {StackUse} */
export const stackUseRecord = ()=>({ sourceCount: 0, sources: [0, 0, 0, 0], writeCount: 0,
    writes: [0, 0], pushes: false, markCount: 0, markAt: [0, 0, 0, 0, 0, 0, 0, 0],
    markHeld: [0, 0, 0, 0, 0, 0, 0, 0], whole: null, c1: 'keep' });
/** Forming's (`stackEffect`). */
const FORMING = stackUseRecord();

/** @param {StackUse} use @param {number} physical @param {number} held */
function markUse(use, physical, held){
    use.markAt[use.markCount] = physical;
    use.markHeld[use.markCount++] = held;
}
/** @param {StackUse} use @param {number} i */
function sourceOf(use, i){
    use.sources[use.sourceCount++] = i;
}
/** @param {StackUse} use @param {number} top @param {number} [held] */
function pushUse(use, top, held = 1){
    use.pushes = true;
    markUse(use, (top - 1) & 7, held);
}
/** @param {StackUse} use @param {number} top @param {number} [times] */
function popUse(use, top, times = 1){
    for (let k = 0; k < times; k++)
    {
        markUse(use, (top + k) & 7, 0);
    }
}
/**
 * Reads ST(a), and ST(b) when not negative, and writes them, held from then on: the
 * sources become the distinct ones of the sources before and these.
 *
 * @param {StackUse} use @param {number} top @param {number} a @param {number} [b]
 */
function writeUse(use, top, a, b = -1){
    const { sources } = use;
    let count = 0;
    for (let k = 0; k < use.sourceCount + 2; k++)
    {
        const i = k < use.sourceCount ? sources[k] : k === use.sourceCount ? a : b;
        let seen = i < 0;
        for (let m = 0; !seen && m < count; m++)
        {
            seen = sources[m] === i;
        }
        if (!seen)
        {
            sources[count++] = i;
        }
    }
    use.sourceCount = count;
    use.writes[0] = a;
    use.writes[1] = b;
    use.writeCount = b < 0 ? 1 : 2;
    markUse(use, (top + a) & 7, 1);
    if (b >= 0)
    {
        markUse(use, (top + b) & 7, 1);
    }
}

/**
 * @param {Instruction} instruction @param {number} top  the stack's before it
 * @param {StackUse} use  written over
 * @returns {StackUse}
 */
export function stackUse(instruction, top, use){
    const { op, operands } = instruction;
    const dst = operands[0];
    const src = operands[1];
    use.sourceCount = 0;
    use.writeCount = 0;
    use.pushes = false;
    use.markCount = 0;
    use.whole = null;
    use.c1 = 'keep';
    switch (op)
    {
        case 'fwait': case 'fnop': case 'fnclex': case 'fldcw': case 'fnstsw': case 'fnstcw':
        case 'fnstenv':
            return use;
        case 'fincstp': case 'fdecstp':
            use.c1 = 'clear';
            return use;
        case 'fninit': case 'fnsave':
            use.whole = 'empty';
            use.c1 = 'clear';
            return use;
        case 'fld':
            if (src.kind === 'x87')
            {
                sourceOf(use, Number(src.reg));
            }
            pushUse(use, top);
            return use;
        case 'fild': case 'fld1': case 'fldz': case 'fldpi': case 'fldl2e': case 'fldln2':
        case 'fldlg2': case 'fldl2t':
            pushUse(use, top);
            return use;
        case 'fst': case 'fstp':
            sourceOf(use, 0);
            if (dst.kind === 'x87')
            {
                markUse(use, (top + Number(dst.reg)) & 7, 1);
            }
            popUse(use, top, op === 'fstp' ? 1 : 0);
            return use;
        case 'fist': case 'fistp': case 'fisttp':
            sourceOf(use, 0);
            popUse(use, top, op === 'fist' ? 0 : 1);
            return use;
        case 'fbstp':
            sourceOf(use, 0);
            popUse(use, top);
            return use;
        case 'fxch':
            writeUse(use, top, 0, Number(src.reg));
            use.c1 = 'clear';
            return use;
        case 'fcmovb': case 'fcmove': case 'fcmovbe': case 'fcmovu':
        case 'fcmovnb': case 'fcmovne': case 'fcmovnbe': case 'fcmovnu':
            sourceOf(use, 0);
            sourceOf(use, Number(src.reg));
            writeUse(use, top, 0);
            return use;
        case 'ffree': case 'ffreep':
            markUse(use, (top + Number(dst.reg)) & 7, 0);
            popUse(use, top, op === 'ffreep' ? 1 : 0);
            return use;
        case 'fchs': case 'fabs':
            writeUse(use, top, 0);
            use.c1 = 'clear';
            return use;
        case 'fsqrt': case 'frndint': case 'f2xm1': case 'fsin': case 'fcos':
            writeUse(use, top, 0);
            return use;
        case 'fsincos': case 'fptan':
            // The push is on the paths that compute; out of the reduction
            // range the register is left as it was.
            writeUse(use, top, 0);
            pushUse(use, top, -1);
            return use;
        case 'fxtract':
            writeUse(use, top, 0);
            pushUse(use, top);
            return use;
        case 'fscale':
            sourceOf(use, 0);
            sourceOf(use, 1);
            writeUse(use, top, 0);
            return use;
        case 'fprem': case 'fprem1':
            sourceOf(use, 0);
            sourceOf(use, 1);
            writeUse(use, top, 0);
            use.c1 = 'lost';
            return use;
        case 'fpatan': case 'fyl2x': case 'fyl2xp1':
            sourceOf(use, 0);
            sourceOf(use, 1);
            writeUse(use, top, 1);
            popUse(use, top);
            return use;
        case 'fadd': case 'fsub': case 'fsubr': case 'fmul': case 'fdiv': case 'fdivr':
        case 'faddp': case 'fsubp': case 'fsubrp': case 'fmulp': case 'fdivp': case 'fdivrp':
        case 'fiadd': case 'fisub': case 'fisubr': case 'fimul': case 'fidiv': case 'fidivr':
        {
            const target = dst.kind === 'x87' ? Number(dst.reg) : 0;
            sourceOf(use, target);
            if (src.kind === 'x87')
            {
                sourceOf(use, Number(src.reg));
            }
            writeUse(use, top, target);
            popUse(use, top, op.endsWith('p') ? 1 : 0);
            return use;
        }
        case 'fcom': case 'fcomp': case 'fcompp': case 'fucom': case 'fucomp': case 'fucompp':
        case 'ftst': case 'ficom': case 'ficomp':
            sourceOf(use, 0);
            if (op === 'fcompp' || op === 'fucompp')
            {
                sourceOf(use, 1);
            }
            else if (op !== 'ftst' && op !== 'ficom' && op !== 'ficomp' && src.kind === 'x87')
            {
                sourceOf(use, Number(src.reg));
            }
            popUse(use, top, op.endsWith('pp') ? 2 : op.endsWith('p') ? 1 : 0);
            use.c1 = 'clear';
            return use;
        case 'fcomi': case 'fcomip': case 'fucomi': case 'fucomip':
            sourceOf(use, 0);
            sourceOf(use, Number(src.reg));
            popUse(use, top, op.endsWith('p') ? 1 : 0);
            use.c1 = 'clear';
            return use;
        case 'fxam':
            use.c1 = 'lost';
            return use;
        default:
            // fldenv, frstor, and whatever else: nothing is known after it.
            use.whole = 'unknown';
            use.c1 = 'lost';
            return use;
    }
}

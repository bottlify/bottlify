/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Low bytes of eax, ecx, edx and ebx kept apart from their registers. Code that moves bytes
 * through `al` or `cl` seldom reads the register round them, and merging each into it took two
 * operations and tied the byte to the old value. Such a byte lies in a local of its own and is
 * owed to the register: paid where the register is read whole and on a way out, never where it
 * is written whole first. A block may start with bytes owed (`owedInto`), so a loop pays no turn.
 */

import { u8Table } from './workspace.js';
import { FLAGS, JUMP, RESET } from './edges.js';

/** @typedef {import('../decode/decoder.js').Instruction} Instruction */

/** The registers with a low byte, eax to ebx, as bits. */
const BYTE_REGS = 15;
/**
 * The instructions that touch no register but their operands and write what they write on
 * every way through: a byte of theirs may be owed. Before any other all are paid.
 */
const PLAIN = new Set(['mov', 'movzx', 'movsx', 'lea', 'add', 'sub', 'and', 'or', 'xor', 'cmp',
    'test', 'inc', 'dec', 'not', 'neg', 'push', 'nop', 'jmp']);
/** And these by a constant: by `cl` one of nothing writes nothing. */
const SHIFTS = new Set(['shl', 'shr', 'sar']);
/** Of those, the ones that write their first operand and do not read it. */
const WRITES_ALONE = new Set(['mov', 'movzx', 'movsx', 'lea']);
/** And those that write none of theirs. */
const READS_ALONE = new Set(['cmp', 'test', 'push', 'nop', 'jmp']);

/** @param {Instruction} instruction */
export const owesBytes = instruction=>(PLAIN.has(instruction.op)
    || SHIFTS.has(instruction.op) && instruction.operands[1]?.kind === 'imm'
    || instruction.cc !== undefined && instruction.op.startsWith('j'))
    && !instruction.prefixes.lock && !instruction.prefixes.rep;

/** Whether an instruction names one of the four bytes first, as one that writes it does.
 * @param {Instruction} instruction */
export function writesLow({ operands }){
    const to = operands[0];
    return to !== undefined && to.kind === 'reg' && to.size === 1 && to.high !== true
        && /** @type {number} */ (to.reg) < 4;
}

/**
 * What a plain instruction does to the four registers, as bits: `whole` read by more than
 * their low byte, `written` whole, `changed` in any way but by its low byte alone, `bytes`
 * whose low byte it writes.
 */
export const touched = { whole: 0, written: 0, changed: 0, bytes: 0 };

/** @param {Instruction} instruction */
export function touch(instruction){
    const { op, operands } = instruction;
    touched.whole = touched.written = touched.changed = touched.bytes = 0;
    for (let k = 0; k < operands.length; k++)
    {
        const operand = operands[k];
        if (operand.kind === 'mem')
        {
            touched.whole |= bitOf(operand.base) | bitOf(operand.index);
            continue;
        }
        if (operand.kind !== 'reg')
        {
            continue;
        }
        const bit = bitOf(operand.reg);
        const low = operand.size === 1 && operand.high !== true;
        const writes = k === 0 && !READS_ALONE.has(op);
        if (low)
        {
            touched.bytes |= writes ? bit : 0;
            continue;
        }
        touched.changed |= writes ? bit : 0;
        if (writes && operand.size === 4)
        {
            touched.written |= bit;
            touched.whole |= WRITES_ALONE.has(op) ? 0 : bit;
        }
        else
        {
            // A word or a high byte written leaves the rest of the register as it was.
            touched.whole |= bit;
        }
    }
    return touched;
}

/** @param {number | undefined} reg @returns {number} */
const bitOf = reg=>(reg !== undefined && reg >= 0 && reg < 4 ? 1 << reg : 0);

/** Whether any instruction of them writes a low byte alone.
 * @param {import('../region.js').Block[]} blocks */
function anyWritesLow(blocks){
    for (let i = 0; i < blocks.length; i++)
    {
        const { instructions } = blocks[i];
        for (let k = 0; k < instructions.length; k++)
        {
            if (writesLow(instructions[k]))
            {
                return true;
            }
        }
    }
    return false;
}

/**
 * By block, the registers whose byte is owed as it starts: those every way into it leaves so,
 * and at a loop's head every way back, whose ways in from before it take the byte out once.
 *
 * @param {import('../region.js').Block[]} blocks  in emitting order
 * @param {import('./edges.js').BlockEdges} edges
 * @returns {Uint8Array | null}  null where none starts so
 */
export function owedInto(blocks, edges){
    // Most regions write no such byte, and pay for no more than this look.
    if (!anyWritesLow(blocks))
    {
        return null;
    }
    const count = blocks.length;
    // What a block leaves owed whatever came in, and what it lets through.
    const gives = u8Table(count);
    const passes = u8Table(count);
    let any = 0;
    for (let i = 0; i < count; i++)
    {
        let owed = 0;
        let through = BYTE_REGS;
        const { instructions } = blocks[i];
        for (let k = 0; k < instructions.length; k++)
        {
            if (!owesBytes(instructions[k]))
            {
                owed = through = 0;
                continue;
            }
            const { whole, written, bytes } = touch(instructions[k]);
            owed = owed & ~(whole | written) | bytes;
            through &= ~(whole | written | bytes);
        }
        gives[i] = owed;
        passes[i] = through;
        any |= owed;
    }
    if (any === 0)
    {
        return null;
    }
    const { first, to } = edges.lists(FLAGS | JUMP | RESET, true);
    const into = u8Table(count);
    let found = 0;
    for (let changed = true; changed;)
    {
        changed = false;
        for (let i = 0; i < count; i++)
        {
            let back = BYTE_REGS;
            let before = BYTE_REGS;
            let loops = false;
            for (let k = first[i]; k < first[i + 1]; k++)
            {
                const from = to[k];
                const left = gives[from] | into[from] & passes[from];
                if (from >= i)
                {
                    loops = true;
                    back &= left;
                }
                else
                {
                    before &= left;
                }
            }
            const owed = loops ? back : first[i] === first[i + 1] ? 0 : before;
            if (owed !== into[i])
            {
                into[i] = owed;
                found |= owed;
                changed = true;
            }
        }
    }
    return found === 0 ? null : into;
}

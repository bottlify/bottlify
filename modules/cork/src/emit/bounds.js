/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The most a register can hold at an instruction, by what its own block wrote into it before: a
 * byte widened, masked, shifted, scaled and added is an index with an end, so the reads it
 * places lie between the ends of a table, whichever byte it was.
 */

/** @typedef {import('../decode/decoder.js').Instruction} Instruction */
/** @typedef {import('../decode/decoder.js').Operand} Operand */

const UNKNOWN = Infinity;
/** What writes no register. */
const WRITES_NONE = new Set(['cmp', 'test', 'nop', 'push']);
/** What writes no register but its first operand's, on every way through. */
const WRITES_FIRST = new Set(['mov', 'movzx', 'movsx', 'lea', 'add', 'sub', 'and', 'or', 'xor',
    'inc', 'dec', 'not', 'neg', 'shl', 'shr', 'sar']);

/**
 * @param {Instruction[]} instructions  a block's @param {number} at  where the register is read
 * @param {number} reg
 * @returns {number}  no more than `2 ** 31`, or Infinity where nothing says
 */
export function mostAt(instructions, at, reg){
    let low = 0;
    for (let k = at - 1; k >= 0; k--)
    {
        const { op, operands, prefixes } = instructions[k];
        const [to] = operands;
        const first = WRITES_FIRST.has(op);
        if (WRITES_NONE.has(op) || first && (to.kind !== 'reg' || to.reg !== reg))
        {
            continue;
        }
        if (!first || prefixes.lock || to.size !== 4 && (to.size !== 1 || to.high === true))
        {
            return UNKNOWN;
        }
        if (to.size === 4)
        {
            const above = mostWritten(instructions, k);
            // A byte written over it since leaves what lies above that byte.
            const most = low === 0 ? above : Math.floor(above / 256) * 256 + low;
            return most <= 2 ** 31 ? most : UNKNOWN;
        }
        // The low byte alone: the rest is what it was.
        low = 0xff;
    }
    return UNKNOWN;
}

/** What instruction `k` leaves in the whole register it writes, at the most.
 * @param {Instruction[]} instructions @param {number} k @returns {number} */
function mostWritten(instructions, k){
    const { op, operands: [to, by] } = instructions[k];
    /** @param {Operand | undefined} operand */
    const most = operand=>operand === undefined ? UNKNOWN
        : operand.kind === 'imm' ? Number(operand.value) >= 0 ? Number(operand.value) : UNKNOWN
            : operand.kind === 'reg' && operand.size === 4 && operand.reg !== undefined
                ? mostAt(instructions, k, operand.reg) : UNKNOWN;
    const count = by?.kind === 'imm' ? Number(by.value) & 31 : -1;
    switch (op)
    {
        case 'movzx':
            return 2 ** (8 * by.size) - 1;
        case 'mov':
            return most(by);
        case 'and':
            return Math.min(most(to), most(by));
        case 'xor':
            return by.kind === 'reg' && by.reg === to.reg && by.size === 4 ? 0 : UNKNOWN;
        case 'shr':
            return count < 0 ? UNKNOWN : Math.floor(Math.min(most(to), 2 ** 32 - 1) / 2 ** count);
        case 'shl':
            return count < 0 ? UNKNOWN : most(to) * 2 ** count;
        case 'add':
            return most(to) + most(by);
        case 'inc':
            return most(to) + 1;
        case 'lea':
        {
            const { base = -1, index = -1, scale = 1, disp = 0, addressSize } = by;
            return addressSize === 16 || disp < 0 ? UNKNOWN
                : (base < 0 ? 0 : mostAt(instructions, k, base))
                    + (index < 0 ? 0 : mostAt(instructions, k, index) * scale) + disp;
        }
        default:
            return UNKNOWN;
    }
}

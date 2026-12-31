/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What an instruction is, read by the translator's own decoder (`emit-rust/decode.rs`) in the
 * interpreter's module (`run_read.rs`): for the unwinder, which follows a routine of ours by its
 * bytes.
 */

import { OPERATIONS } from './operations.built.js';

/** The longest instruction there is. */
const LONGEST = 15;
/** `readInstruction`'s words: the operation and the count, then so many an operand. */
const [HEAD, WORDS, OPERANDS] = [2, 7, 3];
/** The bytes a reader keeps: the instruction's, then what it is. */
const SAID_AT = 16;
export const INSTRUCTION_BYTES = SAID_AT + 4 * (HEAD + WORDS * OPERANDS) + 4;
/** The operands' kinds by the numbers of `decode.rs`. */
const KINDS = ['none', 'reg', 'mem', 'imm', 'rel', 'none', 'seg', 'x87', 'xmm', 'mm'];

/** `base` and `index` are -1 for none; `disp` is from them, or an address's low 32 bits where it
 * has neither; `target` is a branch's, `value` an immediate's low 32 bits.
 * @typedef {{ kind: string, size: number, reg: number, base: number, index: number,
 *     disp: number, target: number, value: number }} ReadOperand */
/** @typedef {{ op: string, length: number, operands: ReadOperand[], refused?: boolean }}
 *     ReadInstruction  a condition's operation is `jcc`, `setcc` or `cmovcc` */

const REFUSED = Object.freeze({ op: '', length: 0, operands: [], refused: true });

/**
 * The instruction at an address, by the module's `readInstruction`.
 *
 * @param {(from: any, eip: number, out: any) => number} readInstruction
 * @param {(at: number) => any} place  an address as the module is handed one
 * @param {DataView} view  over the memory @param {number} at  where its `INSTRUCTION_BYTES` lie
 * @param {(address: number) => number} read @param {number} address
 * @returns {ReadInstruction}
 */
export function instructionBy(readInstruction, place, view, at, read, address){
    for (let k = 0; k < LONGEST; k++)
    {
        view.setUint8(at + k, read(address + k));
    }
    const said = at + SAID_AT;
    const length = readInstruction(place(at), address | 0, place(said));
    if (length === 0)
    {
        return REFUSED;
    }
    const word = (/** @type {number} */ k)=>view.getInt32(said + 4 * k, true);
    // An address is told in its block of 4 GiB, and what lies past the block above it.
    const block = address - (address >>> 0);
    return { op: OPERATIONS[word(0)], length,
        operands: Array.from({ length: word(1) }, (_, k)=>{
            const from = HEAD + WORDS * k;
            const value = word(from + 5);
            return { kind: KINDS[word(from)], size: word(from + 1), reg: word(from + 2),
                base: word(from + 3), index: word(from + 4), disp: value, value: value >>> 0,
                target: block + word(from + 6) * 2 ** 32 + (value >>> 0) };
        }) };
}

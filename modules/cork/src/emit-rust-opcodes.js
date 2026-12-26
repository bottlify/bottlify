/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The opcodes the Rust tells of, by their numbers (`Ins::opcode` of `decode.rs`), in the text the
 * decoder names them by. */

/** @param {number} byte */
const hex = byte=>byte.toString(16).padStart(2, '0');

/** By an opcode's bits from the 13th and from the 9th (`Ins.opcode` of `decode.rs`). */
const PREFIXES = ['', '66 ', 'f3 ', 'f2 '];
/** @type {Record<number, string>} */
const MAPS = { 9: '38 ', 10: '3a ' };

/** Two instructions of zeros in a row, a page's fill; and what is longer than an instruction. */
const ZEROS = 0xfffe, NAMELESS = 0xffff;

/** An opcode as the decoder names it. @param {number} opcode */
export function opcodeText(opcode){
    if (opcode >= ZEROS)
    {
        return opcode === NAMELESS ? '' : '00 00';
    }
    if (opcode & 0x8000)
    {
        return `${hex(0xd8 | opcode >> 8 & 7)} ${hex(opcode & 255)}`;
    }
    const map = opcode >> 9 & 15;
    const start = `${PREFIXES[opcode >> 13]}${opcode & 256 ? '0f ' : ''}${MAPS[map] ?? ''}`;
    return `${start}${hex(opcode & 255)}${map > 0 && map < 9 ? ` /${map - 1}` : ''}`;
}

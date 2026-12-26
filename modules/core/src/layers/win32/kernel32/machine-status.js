/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { wholeAddress } from '../common/pointers.js';

/** The legacy prefixes an instruction may carry ahead of its opcode. */
const PREFIXES = new Set([0x26, 0x2e, 0x36, 0x3e, 0x64, 0x65, 0x66, 0x67, 0xf0, 0xf2, 0xf3]);

/** One-byte opcodes ring 3 may not run: port I/O, CLI, STI, HLT. */
const PRIVILEGED = new Set([0x6c, 0x6d, 0x6e, 0x6f, 0xe4, 0xe5, 0xe6, 0xe7, 0xec, 0xed, 0xee,
    0xef, 0xf4, 0xfa, 0xfb]);

/** Two-byte ones: CLTS, INVD, WBINVD, MOV to and from CRn and DRn, WRMSR, RDMSR. */
const PRIVILEGED_0F = new Set([0x06, 0x08, 0x09, 0x20, 0x21, 0x22, 0x23, 0x30, 0x32]);

/**
 * Whether the instruction at the fault is one a user-mode thread may not run
 * - port I/O, CLI, STI, HLT, a control or debug register, a descriptor
 * table load, an MSR - which Windows reports as STATUS_PRIVILEGED_INSTRUCTION
 * rather than an illegal one. A packer's handler may tell the two apart: one
 * that decrypts with the code it is handed unpacked garbage here. The stores
 * that read the machine (SGDT, SIDT, SLDT, STR, SMSW) are allowed at ring 3.
 *
 * @param {(address: number, length: number) => Uint8Array} read
 * @param {number} eip @param {boolean} [long]  64-bit code, with a REX prefix or not
 * @returns {boolean}
 */
export function privilegedAt(read, eip, long = false){
    const bytes = read(wholeAddress(eip), 16);
    let at = 0;
    while (at < 14 && PREFIXES.has(bytes[at]))
    {
        at++;
    }
    at += long && bytes[at] >> 4 === 4 ? 1 : 0;
    if (bytes[at] !== 0x0f)
    {
        return PRIVILEGED.has(bytes[at]);
    }
    const opcode = bytes[at + 1];
    const reg = bytes[at + 2] >> 3 & 7;
    // 0F 00 /2 LLDT, /3 LTR; 0F 01 /2 LGDT, /3 LIDT, /6 LMSW, /7 INVLPG.
    return PRIVILEGED_0F.has(opcode)
        || (opcode === 0x00 && (reg === 2 || reg === 3))
        || (opcode === 0x01 && (bytes[at + 2] >> 6 !== 3 || reg === 6)
            && (reg === 2 || reg === 3 || reg === 6 || reg === 7));
}

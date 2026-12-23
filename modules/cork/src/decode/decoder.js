/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Bytes at a guest address -> one decoded instruction, or a refusal naming
 * the opcode.
 *
 * The decoder resolves prefixes, the opcode maps, the modrm/SIB addressing
 * forms (32-bit, and the 16-bit forms an address-size prefix selects) and
 * the immediates, and hands back the instruction with its operands as
 * records, its length, the flags it reads, writes and leaves undefined, and
 * how it can fault. It never guesses: an encoding the table does not hold,
 * a form outside user mode, a prefix on an instruction that has no meaning
 * for it, or a run past fifteen bytes is a `Refusal`, counted by opcode so
 * the table grows from what programs actually execute.
 *
 * The mode is a parameter: 32-bit, or 64-bit long mode (`MODE_64`), where a REX
 * prefix widens the operand to 64 bits and names the eight further registers,
 * the near branches and the stack operations default to 64 bits, an address is
 * 64 bits wide (32 with the address-size prefix) and may be RIP-relative, and
 * the encodings the mode dropped are #UD. Records of either mode have the same
 * shape: a 64-bit operand is size 8 and its register 0-15; an 8-byte immediate
 * carries its high half in `upper`; a RIP-relative operand has `rip` set and its
 * absolute address in `disp`.
 */

import {
    ByMod, CONDITIONS, DF, Group, I, ONE_BYTE, Prefixed, SYS, THREE_BYTE_38, THREE_BYTE_3A,
    TWO_BYTE, X87,
} from './table.js';

/** The longest an instruction may be; the processor faults past it. */
const MAX_LENGTH = 15;

/** The eight general registers by index; byte registers 4..7 are AH CH DH BH. */
export const REGISTERS = Object.freeze(['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi']);
/** The sixteen general registers of long mode by index. */
export const REGISTERS64 = Object.freeze(['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi',
    'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15']);
const SEGMENTS = Object.freeze(['es', 'cs', 'ss', 'ds', 'fs', 'gs']);

/**
 * Registers, implicit string and XLAT addresses and small immediates are frozen
 * and shared. Compare operands by their fields, never by identity.
 *
 * @typedef {Object} Operand
 * @property {'reg' | 'mem' | 'imm' | 'rel' | 'seg' | 'x87' | 'mm' | 'xmm'} kind
 * @property {number} size          in bytes (0 for a register with no data width, as
 *                                  `lea`'s source)
 * @property {number} [reg]         register index, for reg/seg/x87/mm/xmm (0-15 in long mode)
 * @property {boolean} [high]       a byte register that is the high byte (AH..BH): never
 *                                  with a REX prefix, where 4..7 are SPL, BPL, SIL, DIL
 * @property {number} [base]        mem: base register index, or -1
 * @property {number} [index]       mem: index register index, or -1
 * @property {number} [scale]       mem: 1, 2, 4 or 8
 * @property {number} [disp]        mem: signed displacement
 * @property {number} [segment]     mem: segment register index the access is relative to
 * @property {16 | 32 | 64} [addressSize]
 * @property {true} [rip]           mem: RIP-relative, `disp` already the absolute address
 * @property {number} [value]       imm: the value, sign-extended where the form says so;
 *                                  of an 8-byte immediate the low 32 bits, unsigned
 * @property {number} [upper]       imm: of an 8-byte immediate the high 32 bits, unsigned;
 *                                  mem: of a 64-bit offset (`mov al, [moffs64]`) the high
 *                                  32 bits, `disp` its low 32 unsigned
 * @property {number} [target]      rel: the absolute target
 */

/**
 * @typedef {Object} Instruction
 * @property {number} eip
 * @property {number} length
 * @property {string} op
 * @property {Operand[]} operands
 * @property {number} size          the main operand size after prefixes: 1, 2, 4 (8/16 for SIMD)
 * @property {number} flagsRead
 * @property {number} flagsWritten
 * @property {number} flagsUndefined
 * @property {'none' | 'divide' | 'invalid' | 'trap' | 'halt'} faults
 * @property {boolean} memory       whether any operand is a memory operand
 * @property {{ lock: boolean, rep: boolean, repne: boolean, segment: number, operand: boolean,
 *              address: boolean, rex?: number }} prefixes  `rex` in long mode: the REX
 *              byte, or 0; frozen, the one record of its combination every instruction
 *              decoded with it shares, as a register's operand is
 * @property {number} [cc]          for jcc/setcc/cmovcc/fcmovcc
 * @property {string} opcode        the opcode bytes as text, "0f 2e", for a report
 * @property {{ name: string, address: number, length: number }} [helper]
 *           set on the instructions a call to a compiler's runtime helper is formed as (helpers.js)
 *           and on a call to an import thunk formed as the call through its slot
 * @property {number} [thunk]       that thunk's address: the call retires its jump as well
 * @property {import('../helpers.js').Crt} [crt]  of a `crt`: the C runtime operation a call
 *           to a function the dictionary knows is formed as (`emit/crt.js`)
 * @property {number} [crtWord]  of a `crt`: the address its helper reads a dword at as it
 *           runs (`RuntimeHelper.word`)
 * @property {{ name: string, address: number, length: number }} [stub]  of a `crt` formed
 *     for a call to an import's thunk (`jmp [slot]`): the thunk's bytes, which the region takes
 * @property {number} [crtSlot]  of a `crt` formed for a `call [slot]`: that slot, which
 *           must still hold `crtTarget`, the function's address, as it runs
 * @property {number} [crtTarget]
 * @property {number} [crtSlotBytes]  The slot's bytes: 4, or 8 in long mode.
 * @property {boolean} [crtPrecise]  of a `crt`: its helper's `precise`
 * @property {number} [crtLead]  of a `crt`: the instructions formed for the call before it
 *           (`RuntimeHelper.lead`), uncounted where it leaves before the call
 * @property {boolean} [crtWordInBlock]  that address is RIP-relative's: an offset in a space's
 *           code block, as the code's addresses are (`codeBase`)
 */

/**
 * @typedef {Object} Refusal
 * @property {true} refused
 * @property {number} eip
 * @property {string} opcode
 * @property {string} reason
 * @property {boolean} invalid  the encoding is no instruction at all, and a
 *     processor raises #UD on it -- as against one this decoder does not know
 */

/**
 * The slots of the one-byte groups that name no instruction on any x86: a
 * processor raises #UD there, and a program may run one on purpose (a
 * protection's probe, a deliberate trap its own handler answers).
 */
const INVALID_SLOTS = new Set([
    ...[2, 3, 4, 5, 6, 7].map(reg=>`fe /${reg}`), 'ff /7',
    ...[1, 2, 3, 4, 5, 6, 7].flatMap(reg=>[`8f /${reg}`, `c6 /${reg}`, `c7 /${reg}`]),
]);

/** Refusals whose encoding a processor rejects with #UD whatever it supports. */
const INVALID_REASONS = new Set(['no such segment register', 'register form only',
    'memory form only', 'lock on a register form', 'lock on no locked operation',
    'a load of CS', 'not in 64-bit mode']);

/**
 * The instructions a lock prefix may take, and only with a memory destination
 * (the SDM's LOCK): any other is #UD.
 */
export const LOCKABLE = new Set(['add', 'adc', 'and', 'btc', 'btr', 'bts', 'cmpxchg', 'cmpxchg8b',
    'cmpxchg16b', 'dec', 'inc', 'neg', 'not', 'or', 'sbb', 'sub', 'xor', 'xadd', 'xchg']);

/**
 * The one-byte opcodes long mode dropped: the pushes and pops of ES, CS, SS and
 * DS, the decimal adjusts, pusha/popa, bound, the 82 alias of group 1, the far
 * call and jump, les/lds (the VEX prefixes there, and this processor has no
 * AVX), into, aam/aad and salc. 40..4F are REX prefixes and 63 is movsxd.
 */
const LONG_INVALID = new Set([0x06, 0x07, 0x0e, 0x16, 0x17, 0x1e, 0x1f, 0x27, 0x2f, 0x37, 0x3f,
    0x60, 0x61, 0x62, 0x82, 0x9a, 0xc4, 0xc5, 0xce, 0xd4, 0xd5, 0xd6, 0xea]);

/**
 * In long mode, the near branches: their operand size is 64 bits whatever
 * the prefixes say (as Intel's processors decode them), and their offset
 * stays 8 or 32 bits, sign-extended.
 */
const LONG_BRANCHES = new Set(['e8', 'e9', 'eb', 'c2', 'c3', 'e0', 'e1', 'e2', 'e3', 'ff /2',
    'ff /4', ...Array.from({ length: 16 }, (_, cc)=>(0x70 + cc).toString(16)),
    ...Array.from({ length: 16 }, (_, cc)=>`0f ${(0x80 + cc).toString(16)}`)]);
/**
 * In long mode, the stack operations: 64 bits by default, 16 with the
 * operand-size prefix, never 32.
 */
const LONG_STACK = new Set(['68', '6a', '8f /0', 'ff /6', '9c', '9d', 'c8', 'c9', '0f a0', '0f a1',
    '0f a8', '0f a9', ...Array.from({ length: 16 }, (_, reg)=>(0x50 + reg).toString(16))]);

/** movsxd, which long mode puts where arpl was. */
const MOVSXD = I('movsxd', 'Gv,Ed');
/** 90 with REX.B: xchg r8, rax, no longer a nop. */
const XCHG_R8 = I('xchg', 'eAX,Zv');
/** 0F C7 /1 with REX.W: the sixteen-byte compare and exchange. */
const CMPXCHG16B = I('cmpxchg16b', 'Mdq', 'cmpxchg8b');

/**
 * What a table entry's forms need, worked out once an entry: whether they take
 * a modrm byte, and each form's size letters, x87 memory size and whether it
 * names a fixed register (AL, DX, ES...) -- the string work the operand loop
 * would otherwise do for every instruction.
 *
 * @typedef {{ needsModrm: boolean, string: boolean,
 *     forms: { form: string, first: string, letter: string, x87: number, fixed: boolean }[] }} Plan
 * @type {WeakMap<object, Plan>}
 */
const plans = new WeakMap();

/** @param {import('./table.js').Entry} entry @returns {Plan} */
function planOf(entry){
    let plan = plans.get(entry);
    if (plan === undefined)
    {
        // The forms that live in a modrm byte, and only those: a fixed segment
        // register (ES, GS) shares its first letter with the r/m and reg forms.
        const needsModrm = entry.forms.some(form=>
            /^(E[a-z]?$|G[a-z]$|M[a-z]*$|Q[a-z]$|W[a-z]+$|U[a-z]+$|N[a-z]$|V[a-z]+$|P[a-z]$|Sw$|STi$)/
                .test(form) || /^m\d/.test(form));
        plan = {
            needsModrm, string: isString(entry.op),
            forms: entry.forms.map(form=>({ form, first: form[0], letter: form.slice(1),
                x87: x87Size(form), fixed: /^[A-Z][A-Z]$|^eAX$|^1$|^Xlat$|^E[ACD]X$|^XMM0$/.test(form) })),
        };
        plans.set(entry, plan);
    }
    return plan;
}

const MODE_32 = Object.freeze({ bits: /** @type {32 | 64} */ (32) });
/** Long mode, for a 64-bit program. */
export const MODE_64 = Object.freeze({ bits: /** @type {32 | 64} */ (64) });

// The instruction being decoded: whose bytes, where it starts, how far it has
// been read, its modrm byte once fetched (-1 before) and its memory operand
// once resolved. Module state rather than closures made for every instruction,
// which a region's forming decodes by the thousand.
/** @type {(address: number) => number} */
let source = ()=>0;
let origin = 0;
let cursor = 0;
let modrmByte = -1;
/** @type {Operand | null} */
let rmOperand = null;
/** Whether `rmOperand` went into the instruction already: a second form naming it takes a
 * copy, the first the record itself. */
let rmTaken = false;
/** Whether the instruction is decoded in long mode, and its REX byte there (0 for none). */
let long = false;
let rex = 0;

/** The instruction's next byte. @returns {number} */
function next(){
    if (cursor - origin >= MAX_LENGTH)
    {
        throw new TooLong();
    }
    return source(cursor++) & 0xff;
}

/** The modrm byte, read the first time it is asked for. */
function fetchModrm(){
    if (modrmByte < 0)
    {
        modrmByte = next();
    }
    return modrmByte;
}

/**
 * @param {(address: number) => number} read   one byte of guest memory
 * @param {number} eip
 * @param {{ bits: 32 | 64 }} [mode]
 * @returns {Instruction | Refusal}
 */
export function decode(read, eip, mode = MODE_32){
    return decodeInto(read, eip, mode, undefined);
}

/** @param {(address: number) => number} read @param {number} eip
 * @param {{ bits: 32 | 64 }} mode @param {DecodeSlot | undefined} slot */
function decodeInto(read, eip, mode, slot){
    const outerSlot = scratch;
    scratch = slot;
    // Put back afterwards, so a reader that decodes does not lose its own
    // instruction, and nothing holds on to this one's reader.
    const outerSource = source;
    const outerOrigin = origin;
    const outerCursor = cursor;
    const outerModrm = modrmByte;
    const outerRm = rmOperand;
    const outerTaken = rmTaken;
    const outerLong = long;
    const outerRex = rex;
    source = read;
    origin = eip;
    cursor = eip;
    modrmByte = -1;
    rmOperand = null;
    rmTaken = false;
    long = mode.bits === 64;
    rex = 0;
    try
    {
        return decodeAt(eip);
    }
    catch (e){
        if (e instanceof TooLong)
        {
            return refusal(eip, '', 'longer than fifteen bytes');
        }
        throw e;
    }
    finally
    {
        scratch = outerSlot;
        source = outerSource;
        origin = outerOrigin;
        cursor = outerCursor;
        modrmByte = outerModrm;
        rmOperand = outerRm;
        rmTaken = outerTaken;
        long = outerLong;
        rex = outerRex;
    }
}

/** One instruction and its mutable operands have the same lifetime. */
class DecodeSlot {
    /** @type {Instruction} */
    instruction = { eip: 0, length: 0, op: '', operands: [], size: 0,
        flagsRead: 0, flagsWritten: 0, flagsUndefined: 0, faults: 'none',
        memory: false, prefixes: { lock: false, rep: false, repne: false, segment: -1,
            operand: false, address: false }, opcode: '', cc: undefined };
    /** @type {Operand | undefined} */
    memory;
    /** @type {Operand | undefined} */
    rip;
    /** @type {Operand | undefined} */
    relative;
    /** ENTER's second immediate is a byte, always shared. @type {Operand | undefined} */
    immediate;
    /** @type {Operand | undefined} */
    immediate64;
    /** @type {Operand | undefined} */
    offset64;
}

/** @type {DecodeSlot | undefined} */
let scratch;
const SCRATCH = [new DecodeSlot(), new DecodeSlot()];

/** A worker consumes one region before forming the next. Bound the records
 * held between jobs even if a single region is unusually large. */
export class DecodeWorkspace {
    /** @type {DecodeSlot[]} */
    slots = [];
    used = 0;

    /** @param {(address: number) => number} read @param {number} eip
     * @param {{ bits: 32 | 64 }} [mode] */
    decode(read, eip, mode = MODE_32){
        const at = this.used++;
        const slot = at < 1024 ? this.slots[at] ??= new DecodeSlot() : undefined;
        return decodeInto(read, eip, mode, slot);
    }
}

/**
 * `decode` for a caller that keeps nothing of the answer past its next `decodeScratch`: the
 * instruction's record, its operands' array and its modrm memory operand are one rewritten
 * each time, where a record each was most of what a callee's test made.
 *
 * @param {(address: number) => number} read @param {number} eip
 * @param {{ bits: 32 | 64 }} [mode] @param {0 | 1} [slot]
 * @returns {Instruction | Refusal}
 */
export function decodeScratch(read, eip, mode = MODE_32, slot = 0){
    return decodeInto(read, eip, mode, SCRATCH[slot]);
}

class TooLong extends Error {}

/** @param {number} eip @param {string} opcode @param {string} reason @returns {Refusal} */
function refusal(eip, opcode, reason){
    const invalid = INVALID_REASONS.has(reason)
        || (reason === 'not in table' && INVALID_SLOTS.has(opcode));
    return { refused: true, eip, opcode, reason, invalid };
}

/**
 * The memory operand of the modrm byte at `size`, its addressing bytes read the
 * first time; a register form's register, or null where only memory will do.
 *
 * @param {number} size @param {'reg' | 'mm' | 'xmm'} regKind @param {boolean} memoryOnly
 * @param {number} segment @param {16 | 32 | 64} addressSize
 * @returns {Operand | null}
 */
function resolveRm(size, regKind, memoryOnly, segment, addressSize){
    const m = fetchModrm();
    if (m >= 0xc0)
    {
        if (memoryOnly)
        {
            return null;
        }
        // REX.B reaches the eight further general and xmm registers, never an mm one.
        return register(regKind, m & 7 | (regKind === 'mm' ? 0 : (rex & 1) << 3), size);
    }
    if (rmOperand === null)
    {
        rmOperand = long ? memory64(m, next, segment, /** @type {32 | 64} */ (addressSize))
            : addressSize === 32 ? memory32(m, next, segment) : memory16(m, next, segment);
    }
    if (rmTaken)
    {
        return { ...rmOperand, size };
    }
    rmTaken = true;
    rmOperand.size = size;
    return rmOperand;
}

/** `d9 c0` and the like, by x87 opcode and modrm, each made once. @type {string[]} */
const X87_TEXT = [];
/** `0f 1f` and the like, by the second byte. @type {string[]} */
const TWO_TEXT = [];
/** @type {string[]} */
const THREE_38_TEXT = [];
/** @type {string[]} */
const THREE_3A_TEXT = [];
/** A group member's `81 /7`, by the opcode's text and the reg field. @type {Map<string, string[]>} */
const GROUP_TEXT = new Map();
/** `66 0f 6f` and the like, by the mandatory prefix and the opcode's text without it. */
const PREFIXED_TEXT = { '66': new Map(), f2: new Map(), f3: new Map() };

/**
 * @param {number} eip
 * @returns {Instruction | Refusal}
 */
function decodeAt(eip){
    // The prefixes as they are met, put into the instruction's record at its end (`prefixesOf`).
    let lockPrefix = false;
    let repPrefix = false;
    let repnePrefix = false;
    let segment = -1;
    let operandPrefix = false;
    let addressPrefix = false;
    let opcode = next();
    // In long mode a REX byte counts only right before the opcode: a legacy
    // prefix after it voids it.
    let rexByte = 0;
    for (;;)
    {
        if (long && opcode >= 0x40 && opcode <= 0x4f)
        {
            rexByte = opcode;
        }
        else if (opcode === 0x66)
        {
            operandPrefix = true;
            rexByte = 0;
        }
        else if (opcode === 0x67)
        {
            addressPrefix = true;
            rexByte = 0;
        }
        else if (opcode === 0xf0)
        {
            lockPrefix = true;
            rexByte = 0;
        }
        else if (opcode === 0xf2)
        {
            repnePrefix = true;
            repPrefix = false;
            rexByte = 0;
        }
        else if (opcode === 0xf3)
        {
            repPrefix = true;
            repnePrefix = false;
            rexByte = 0;
        }
        else if (opcode === 0x26 || opcode === 0x2e || opcode === 0x36 || opcode === 0x3e)
        {
            // Long mode ignores the ES, CS, SS and DS overrides: every one is flat.
            if (!long)
            {
                segment = opcode >> 3 & 3;
            }
            rexByte = 0;
        }
        else if (opcode === 0x64 || opcode === 0x65)
        {
            segment = opcode - 0x64 + 4;
            rexByte = 0;
        }
        else
        {
            break;
        }
        opcode = next();
    }

    rex = rexByte;
    let operandSize = long && (rexByte & 8) !== 0 ? 8 : operandPrefix ? 2 : 4;
    const addressSize = long ? (addressPrefix ? 32 : 64) : addressPrefix ? 16 : 32;
    if (long && LONG_INVALID.has(opcode))
    {
        return refusal(eip, hex(opcode), 'not in 64-bit mode');
    }

    /** @type {import('./table.js').Entry | Group | ByMod | Prefixed | typeof SYS | null} */
    let entry;
    let opcodeText;
    // The register an opcode's low three bits name (`inc eax` is 0x40+0),
    // taken from the last opcode byte -- the second one in the 0F map.
    let zReg = opcode & 7 | (rexByte & 1) << 3;
    if (opcode >= 0xd8 && opcode <= 0xdf)
    {
        const map = X87[opcode - 0xd8];
        const m = fetchModrm();
        entry = m < 0xc0 ? map.mem[m >> 3 & 7] : (map.reg[m] ?? null);
        opcodeText = X87_TEXT[(opcode - 0xd8) << 8 | m] ??= `${hex(opcode)} ${hex(m)}`;
    }
    else if (opcode === 0x0f)
    {
        const second = next();
        zReg = second & 7 | (rexByte & 1) << 3;
        /** `crc32` and `movbe` (0F 38 F0, F1), whose 66 is an operand size. */
        let sized = false;
        if (second === 0x38 || second === 0x3a)
        {
            const third = next();
            zReg = third & 7 | (rexByte & 1) << 3;
            opcodeText = (second === 0x38 ? THREE_38_TEXT : THREE_3A_TEXT)[third]
                ??= `0f ${hex(second)} ${hex(third)}`;
            entry = (second === 0x38 ? THREE_BYTE_38 : THREE_BYTE_3A)[third];
            sized = second === 0x38 && (third === 0xf0 || third === 0xf1);
        }
        else
        {
            opcodeText = TWO_TEXT[second] ??= `0f ${hex(second)}`;
            entry = TWO_BYTE[second];
        }
        if (entry instanceof Prefixed)
        {
            // A mandatory prefix is not a repeat or an operand size here.
            const key = sized ? (repnePrefix ? 'f2' : repPrefix ? 'f3' : '')
                : repPrefix ? 'f3' : repnePrefix ? 'f2' : operandPrefix ? '66' : '';
            const variant = entry.variants[key];
            if (variant === undefined)
            {
                return refusal(eip, `${key ? `${key} ` : ''}${opcodeText}`, 'not in table');
            }
            if (key !== '')
            {
                repPrefix = false;
                repnePrefix = false;
                if (!sized)
                {
                    operandPrefix = false;
                }
                const texts = PREFIXED_TEXT[/** @type {'66' | 'f2' | 'f3'} */ (key)];
                let text = texts.get(opcodeText);
                if (text === undefined)
                {
                    text = `${key} ${opcodeText}`;
                    texts.set(opcodeText, text);
                }
                opcodeText = text;
            }
            entry = variant;
            if (sized && operandPrefix)
            {
                // The operand size takes the 66: a word.
                operandSize = 2;
            }
        }
    }
    else
    {
        entry = long && opcode === 0x63 ? MOVSXD
            : long && opcode === 0x90 && (rexByte & 1) !== 0 && !repPrefix ? XCHG_R8
                : ONE_BYTE[opcode];
        opcodeText = hex(opcode);
    }

    if (entry instanceof Group)
    {
        const reg = fetchModrm() >> 3 & 7;
        entry = entry.entries[reg];
        let texts = GROUP_TEXT.get(opcodeText);
        if (texts === undefined)
        {
            texts = [];
            GROUP_TEXT.set(opcodeText, texts);
        }
        opcodeText = texts[reg] ??= `${opcodeText} /${reg}`;
    }
    if (entry instanceof ByMod)
    {
        entry = fetchModrm() >= 0xc0 ? entry.register : entry.memory;
    }
    if (entry === null || entry === undefined)
    {
        return refusal(eip, opcodeText, 'not in table');
    }
    if (entry === SYS)
    {
        return refusal(eip, opcodeText, 'not user mode');
    }
    if (long)
    {
        if (LONG_BRANCHES.has(opcodeText))
        {
            operandSize = 8;
        }
        else if (LONG_STACK.has(opcodeText))
        {
            operandSize = operandPrefix ? 2 : 8;
        }
        else if (opcodeText === '0f c7 /1' && (rexByte & 8) !== 0)
        {
            entry = CMPXCHG16B;
        }
    }

    // Operands, in the table's order; the modrm and its addressing bytes
    // come before any immediate whichever operand names them first, so the
    // modrm-bearing forms are resolved in a first pass.
    /** @type {Operand[]} */
    let operands;
    if (scratch !== undefined)
    {
        operands = scratch.instruction.operands;
        operands.length = entry.forms.length;
    }
    else
    {
        operands = new Array(entry.forms.length);
    }
    let memory = false;
    let mainSize = 0;
    const plan = planOf(entry);
    if (plan.needsModrm)
    {
        fetchModrm();
    }
    /** A relative operand's displacement, until the instruction's end is known. */
    let relative = 0;

    for (let index = 0; index < plan.forms.length; index++)
    {
        const { form, first, letter: sizeLetter, x87, fixed } = plan.forms[index];
        /** @type {Operand | null} */
        let operand;
        // The x87 forms first: their letters collide with the segment and
        // memory forms' initials.
        if (form === 'STi')
        {
            operand = registerOf('x87', 10, fetchModrm() & 7);
        }
        else if (form === 'ST' || form === 'ST0')
        {
            operand = registerOf('x87', 10, 0);
        }
        else if (x87 > 0)
        {
            operand = resolveRm(x87, 'reg', true, segment, addressSize);
        }
        else if (fixed)
        {
            // A fixed register (AL, DX, ES...): the segment names start with
            // the letters of the r/m and segment-field forms.
            operand = fixedOperand(form, operandSize, segment, addressSize);
            if (operand === null)
            {
                throw new Error(`decoder: unknown operand form "${form}"`);
            }
        }
        else switch (first)
        {
            case 'E':
            case 'M':
                operand = resolveRm(gpSize(sizeLetter, operandSize), 'reg', first === 'M', segment,
                    addressSize);
                break;
            case 'G':
                operand = register('reg', fetchModrm() >> 3 & 7 | (rexByte & 4) << 1,
                    gpSize(sizeLetter, operandSize));
                break;
            case 'S':
            {
                const reg = fetchModrm() >> 3 & 7;
                if (reg > 5)
                {
                    return refusal(eip, opcodeText, 'no such segment register');
                }
                operand = registerOf('seg', 2, reg);
                break;
            }
            case 'Z':
                operand = register('reg', zReg, gpSize(sizeLetter, operandSize));
                break;
            case 'I':
                operand = immediate(sizeLetter, operandSize, next);
                break;
            case 'J':
            {
                // The value `bs` or `zs` immediates take, as `immediate` reads them.
                const size = long ? 4 : operandSize;
                const displacement = sizeLetter === 'b'
                    ? (size === 2 ? next() << 24 >> 24 & 0xffff : (next() << 24 >> 24) >>> 0)
                    : size === 2 ? readU16(next) << 16 >> 16 : readU32(next) | 0;
                operand = scratch?.relative ?? { kind: 'rel', size: 0, target: 0 };
                operand.size = long ? 8 : 4;
                if (scratch)
                {
                    scratch.relative = operand;
                }
                // The target is relative to the end of the instruction, which
                // is known only once every byte is consumed: patched below.
                // Signed in long mode, where the target is not taken mod 2^32.
                relative = long ? displacement | 0 : displacement;
                break;
            }
            case 'O':
            {
                const size = gpSize(sizeLetter, operandSize);
                const disp = addressSize === 32 || addressSize === 64 ? readU32(next)
                    : readU16(next);
                const at = segment >= 0 ? segment : 3;
                // Only a quadword offset has an upper half. Keep its shape separate.
                if (addressSize === 64)
                {
                    const upper = readU32(next);
                    operand = scratch?.offset64 ?? { kind: 'mem', size, base: -1, index: -1,
                        scale: 1, disp, segment: at, addressSize, upper };
                    if (scratch)
                    {
                        scratch.offset64 = operand;
                        operand.size = size;
                        operand.disp = disp;
                        operand.segment = at;
                        operand.upper = upper;
                    }
                }
                else
                {
                    operand = memoryOperand(false, -1, -1, 1, disp, at, addressSize);
                    operand.size = size;
                }
                break;
            }
            case 'X':
                operand = stringOperand(
                    6, gpSize(sizeLetter, operandSize), segment, 3, addressSize);
                break;
            case 'Y':
                operand = stringOperand(7, gpSize(sizeLetter, operandSize), -1, 0, addressSize);
                break;
            case 'P':
                operand = register('mm', fetchModrm() >> 3 & 7, 8);
                break;
            case 'Q':
                operand = resolveRm(8, 'mm', false, segment, addressSize);
                break;
            case 'N':
                operand = resolveRm(8, 'mm', false, segment, addressSize);
                if (operand?.kind === 'mem')
                {
                    return refusal(eip, opcodeText, 'register form only');
                }
                break;
            case 'V':
                operand = register('xmm', fetchModrm() >> 3 & 7 | (rexByte & 4) << 1,
                    simdSize(sizeLetter));
                break;
            case 'W':
                operand = resolveRm(simdSize(sizeLetter), 'xmm', false, segment, addressSize);
                break;
            case 'U':
                operand = resolveRm(simdSize(sizeLetter), 'xmm', false, segment, addressSize);
                if (operand?.kind === 'mem')
                {
                    return refusal(eip, opcodeText, 'register form only');
                }
                break;
            default:
                operand = fixedOperand(form, operandSize, segment, addressSize);
                if (operand === null)
                {
                    throw new Error(`decoder: unknown operand form "${form}"`);
                }
        }
        if (operand === null)
        {
            return refusal(eip, opcodeText, 'memory form only');
        }
        if (operand.kind === 'mem')
        {
            memory = true;
        }
        // The main size follows the first operand, except a segment register:
        // `push es` moves a dword unless the prefix says a word, and
        // `mov ax, ds` writes the operand size.
        if (index === 0 && operand.kind !== 'seg')
        {
            mainSize = operand.size;
        }
        operands[index] = operand;
    }

    const length = cursor - eip;
    for (let index = 0; index < operands.length; index++)
    {
        const operand = operands[index];
        if (operand.kind === 'rel')
        {
            operand.target = long ? eip + length + relative : (eip + length + relative) >>> 0;
        }
        else if (operand.rip)
        {
            const target = eip + length + /** @type {number} */ (operand.disp);
            operand.disp = addressSize === 32 ? target >>> 0 : target;
        }
    }
    if (lockPrefix && !memory)
    {
        return refusal(eip, opcodeText, 'lock on a register form');
    }
    if (lockPrefix && (!LOCKABLE.has(entry.op) || operands[0]?.kind !== 'mem'))
    {
        return refusal(eip, opcodeText, 'lock on no locked operation');
    }
    // CS is loaded only by a far transfer: `mov cs` is #UD (the SDM's MOV).
    if (operands[0]?.kind === 'seg' && operands[0].reg === 1 && entry.op === 'mov')
    {
        return refusal(eip, opcodeText, 'a load of CS');
    }

    const flags = entry.flags;
    if (scratch !== undefined)
    {
        const one = scratch.instruction;
        one.eip = eip;
        one.length = length;
        one.op = entry.op;
        one.size = mainSize || operandSize;
        one.flagsRead = flags.r | (plan.string ? DF : 0);
        one.flagsWritten = flags.w;
        one.flagsUndefined = flags.u;
        one.faults = entry.faults;
        one.memory = memory;
        one.prefixes = prefixesOf(lockPrefix, repPrefix, repnePrefix, segment, operandPrefix,
            addressPrefix, long ? rexByte : -1);
        one.opcode = opcodeText;
        one.cc = entry.cc;
        return one;
    }
    const instruction = {
        eip,
        length,
        op: entry.op,
        operands,
        size: mainSize || operandSize,
        flagsRead: flags.r | (plan.string ? DF : 0),
        flagsWritten: flags.w,
        flagsUndefined: flags.u,
        faults: entry.faults,
        memory,
        prefixes: prefixesOf(lockPrefix, repPrefix, repnePrefix, segment, operandPrefix,
            addressPrefix, long ? rexByte : -1),
        opcode: opcodeText,
    };
    if (entry.cc !== undefined)
    {
        /** @type {Instruction} */ (instruction).cc = entry.cc;
    }
    return instruction;
}

/**
 * Every combination of prefixes met, frozen, by the key `prefixesOf` makes of it: an
 * instruction's record takes the one of its combination, which a program has a few dozen
 * of, rather than one of its own.
 * @type {Instruction['prefixes'][]}
 */
const PREFIX_RECORDS = [];

/**
 * The record of the prefixes with `rexByte` (a long-mode instruction's REX byte, 0 for none;
 * -1 outside long mode, whose records have no `rex`), made the first time it is met.
 *
 * @param {boolean} lock @param {boolean} rep @param {boolean} repne @param {number} segment
 * @param {boolean} operand @param {boolean} address @param {number} rexByte
 * @returns {Instruction['prefixes']}
 */
function prefixesOf(lock, rep, repne, segment, operand, address, rexByte){
    const key = (lock ? 1 : 0) | (rep ? 2 : 0) | (repne ? 4 : 0) | (operand ? 8 : 0)
        | (address ? 16 : 0) | segment + 1 << 5
        | (rexByte < 0 ? 0 : rexByte === 0 ? 1 : 2 + (rexByte & 0xf)) << 8;
    return PREFIX_RECORDS[key] ??= Object.freeze(rexByte < 0
        ? { lock, rep, repne, segment, operand, address }
        : { lock, rep, repne, segment, operand, address, rex: rexByte });
}

const STRING_OPS = new Set(['movs', 'cmps', 'stos', 'lods', 'scas']);
/** @param {string} op */
const isString = op=>STRING_OPS.has(op);

/**
 * Whether an opcode text (`Instruction.opcode`) is an x87 one: an escape byte
 * d8..df with its modrm (`d9 c0`), or the wait (`9b`) -- what
 * `/^(9b$|d[89a-f] )/` answers, without a regular expression on every
 * instruction the emitter and the planner ask about.
 *
 * @param {string} text
 */
export function isX87Opcode(text){
    if (text.length <= 2)
    {
        return text === '9b';
    }
    const second = text.charCodeAt(1);
    return text.charCodeAt(0) === 0x64 && text.charCodeAt(2) === 0x20
        && (second === 0x38 || second === 0x39 || (second >= 0x61 && second <= 0x66));
}

/** Every byte as two hex digits, for the opcode text a record carries. */
const HEX = Array.from({ length: 256 }, (_, value)=>value.toString(16).padStart(2, '0'));
/** @param {number} value */
const hex = value=>HEX[value];

/**
 * The operands that name a register, x87 one or segment register, frozen, each made the
 * first time it is met: a record of their own is what a decoded instruction made most of,
 * and they hold no more than the register. By `kind`, then size and index (`registerOf`).
 * @type {Record<Operand['kind'], Operand[]>}
 */
const REGISTER_OPERANDS = { reg: [], mem: [], imm: [], rel: [], seg: [], x87: [], mm: [], xmm: [] };

/**
 * The operand of register `reg` of `kind` at `size` bytes (below 32), `high` for a byte
 * register that is the high byte.
 *
 * @param {Operand['kind']} kind @param {number} size @param {number} reg
 * @param {boolean} [high]
 * @returns {Operand}
 */
function registerOf(kind, size, reg, high){
    return REGISTER_OPERANDS[kind][(size << 5 | reg) << 1 | (high ? 1 : 0)] ??= Object.freeze(
        high === undefined ? { kind, size, reg } : { kind, size, reg, high });
}

/** The one immediate a form names outright, the shift count of `d1 /4`'s `1`. */
const ONE = Object.freeze({ kind: /** @type {const} */ ('imm'), size: 1, value: 1 });

/**
 * @param {'reg' | 'mm' | 'xmm'} kind @param {number} index @param {number} size
 * @returns {Operand}
 */
function register(kind, index, size){
    if (kind === 'reg' && size === 1)
    {
        // With any REX prefix, 4..7 are the low bytes of SP, BP, SI and DI.
        return rex !== 0 ? registerOf(kind, size, index, false)
            : registerOf(kind, size, index & 3, index >= 4);
    }
    return registerOf(kind, size, index);
}

/** @param {string} letter @param {number} operandSize */
function gpSize(letter, operandSize){
    switch (letter)
    {
        case 'b': return 1;
        case 'w': return 2;
        case 'd': return 4;
        // A dword, or a qword with REX.W.
        case 'y': return operandSize === 8 ? 8 : 4;
        case 'q': return 8;
        case 'dq': return 16;
        case 'v': case 'z': return operandSize;
        case 'a': return operandSize * 2;
        case '': return 0;
        default: throw new Error(`decoder: unknown size letter "${letter}"`);
    }
}

/** @param {string} letter */
function simdSize(letter){
    switch (letter)
    {
        case 'b': return 1;
        case 'w': return 2;
        case 'ss': case 'd': return 4;
        case 'sd': case 'q': return 8;
        case 'ps': case 'pd': case 'dq': case 'x': return 16;
        default: throw new Error(`decoder: unknown SIMD size "${letter}"`);
    }
}

/** @param {string} form */
function x87Size(form){
    switch (form)
    {
        case 'm16int': case 'Mw': return 2;
        case 'm32fp': case 'm32int': return 4;
        case 'm64fp': case 'm64int': return 8;
        case 'm80fp': case 'm80bcd': return 10;
        case 'Menv': return 28;
        case 'Msave': return 108;
        default: return 0;
    }
}

/** @param {() => number} byte */
function readU16(byte){
    return byte() | byte() << 8;
}

/** @param {() => number} byte */
function readU32(byte){
    return (byte() | byte() << 8 | byte() << 16 | byte() << 24) >>> 0;
}

/**
 * The immediates of a byte's value, frozen, each made the first time it is met, as the
 * register operands are (`registerOf`): by size, then value. Any other is a record of
 * its own.
 * @type {Operand[]}
 */
const SMALL_IMMEDIATES = [];

/** @param {number} size @param {number} value @returns {Operand} */
function imm(size, value){
    if (value >= 0 && value < 256)
    {
        return SMALL_IMMEDIATES[size << 8 | value] ??= Object.freeze({ kind: 'imm', size, value });
    }
    if (scratch)
    {
        const operand = scratch.immediate ??= { kind: 'imm', size, value };
        operand.size = size;
        operand.value = value;
        return operand;
    }
    return isSmall(value) ? { kind: 'imm', size, value } : { kind: 'imm', value, size };
}

/**
 * Whether a number is one V8 keeps as a small integer (31 bits where pointers are
 * compressed, as in Chrome). An operand whose number passes it is made in a shape of its
 * own (its fields in another order): one such number stored in the common shape turned
 * that field to doubles for every operand, and each read of it in code V8 has not
 * optimised made a number anew - every immediate and displacement the emitter reads.
 *
 * @param {number} value
 */
const isSmall = value=>value >= -0x40000000 && value < 0x40000000;

/**
 * An 8-byte immediate: its low half and its high half (`upper`), in the shape its low
 * half fits (`isSmall`).
 * @param {number} value @param {number} upper @returns {Operand}
 */
function imm64(value, upper){
    if (scratch)
    {
        const operand = scratch.immediate64 ??= { kind: 'imm', size: 8, value, upper };
        operand.value = value;
        operand.upper = upper;
        return operand;
    }
    return isSmall(value) ? { kind: 'imm', size: 8, value, upper }
        : { kind: 'imm', value, size: 8, upper };
}

/**
 * @param {string} letter  b: unsigned byte; bs: sign-extended byte; w: word;
 *     z: 16/32 by operand size; zs: the same, signed; v: like z.
 * @param {number} operandSize
 * @param {() => number} byte
 * @returns {Operand}
 */
function immediate(letter, operandSize, byte){
    switch (letter)
    {
        case 'b': return imm(1, byte());
        case 'bs':
        {
            const value = byte() << 24 >> 24;
            if (operandSize === 8)
            {
                return imm64(value >>> 0, value < 0 ? 0xffffffff : 0);
            }
            return imm(operandSize, operandSize === 2 ? value & 0xffff : value >>> 0);
        }
        case 'w': return imm(2, readU16(byte));
        case 'z':
        case 'v':
            if (operandSize === 8)
            {
                // `Iv` is the one 8-byte immediate (mov r64, imm64); `Iz`
                // stays four bytes, sign-extended.
                if (letter === 'v')
                {
                    const low = readU32(byte);
                    return imm64(low, readU32(byte));
                }
                const value = readU32(byte) | 0;
                return imm64(value >>> 0, value < 0 ? 0xffffffff : 0);
            }
            return imm(operandSize, operandSize === 2 ? readU16(byte) : readU32(byte));
        case 'zs':
            return imm(operandSize,
                operandSize === 2 ? readU16(byte) << 16 >> 16 : readU32(byte) | 0);
        default: throw new Error(`decoder: unknown immediate form "${letter}"`);
    }
}

/**
 * The 32-bit modrm/SIB addressing forms.
 *
 * @param {number} modrm @param {() => number} byte @param {number} segmentOverride
 * @returns {Operand}
 */
function memory32(modrm, byte, segmentOverride){
    const mod = modrm >> 6;
    const rm = modrm & 7;
    let base = -1;
    let index = -1;
    let scale = 1;
    let disp = 0;
    if (rm === 4)
    {
        const sib = byte();
        scale = 1 << (sib >> 6);
        index = sib >> 3 & 7;
        if (index === 4)
        {
            index = -1;
        }
        base = sib & 7;
        if (base === 5 && mod === 0)
        {
            base = -1;
            disp = readU32(byte) | 0;
        }
    }
    else if (rm === 5 && mod === 0)
    {
        disp = readU32(byte) | 0;
    }
    else
    {
        base = rm;
    }
    if (mod === 1)
    {
        disp = byte() << 24 >> 24;
    }
    else if (mod === 2)
    {
        disp = readU32(byte) | 0;
    }
    // A stack-based address defaults to SS, which is flat here like DS; the
    // segment is recorded for the emitter's `fs:` folding and for a report.
    const segment = segmentOverride >= 0 ? segmentOverride : (base === 4 || base === 5 ? 2 : 3);
    return memoryOperand(false, base, index, scale, disp, segment, 32);
}

/**
 * A slot keeps normal and RIP-relative operands separate so an absolute
 * address cannot change the shape of an ordinary displacement.
 *
 * @param {boolean} rip @param {number} base @param {number} index @param {number} scale
 * @param {number} disp @param {number} segment @param {16 | 32 | 64} addressSize
 * @returns {Operand}
 */
function memoryOperand(rip, base, index, scale, disp, segment, addressSize){
    let operand = rip ? scratch?.rip : scratch?.memory;
    if (operand === undefined)
    {
        operand = rip
            ? { kind: 'mem', rip: true, size: 0, base, index, scale, disp, segment, addressSize }
            : { kind: 'mem', size: 0, base, index, scale, disp, segment, addressSize };
        if (scratch)
        {
            scratch[rip ? 'rip' : 'memory'] = operand;
        }
        return operand;
    }
    operand.size = 0;
    operand.base = base;
    operand.index = index;
    operand.scale = scale;
    operand.disp = disp;
    operand.segment = segment;
    operand.addressSize = addressSize;
    return operand;
}

/**
 * Long mode's modrm/SIB forms: REX.B and REX.X reach the further registers,
 * `mod 00 rm 101` is RIP-relative (its `disp` made absolute once the
 * instruction's length is known), and a SIB base of 101 under `mod 00` is a
 * bare disp32 whatever REX.B says, as is an index of 100 no index, whatever
 * REX.X says not. The address is 64 bits, or 32 with the address-size prefix.
 *
 * @param {number} modrm @param {() => number} byte @param {number} segmentOverride
 * @param {32 | 64} addressSize
 * @returns {Operand}
 */
function memory64(modrm, byte, segmentOverride, addressSize){
    const mod = modrm >> 6;
    const rm = modrm & 7;
    const extendBase = (rex & 1) << 3;
    let base = -1;
    let index = -1;
    let scale = 1;
    let disp = 0;
    let rip = false;
    if (rm === 4)
    {
        const sib = byte();
        scale = 1 << (sib >> 6);
        index = sib >> 3 & 7 | (rex & 2) << 2;
        if (index === 4)
        {
            index = -1;
        }
        base = sib & 7 | extendBase;
        if ((sib & 7) === 5 && mod === 0)
        {
            base = -1;
            disp = readU32(byte) | 0;
        }
    }
    else if (rm === 5 && mod === 0)
    {
        rip = true;
        disp = readU32(byte) | 0;
    }
    else
    {
        base = rm | extendBase;
    }
    if (mod === 1)
    {
        disp = byte() << 24 >> 24;
    }
    else if (mod === 2)
    {
        disp = readU32(byte) | 0;
    }
    const segment = segmentOverride >= 0 ? segmentOverride : (base === 4 || base === 5 ? 2 : 3);
    return memoryOperand(rip, base, index, scale, disp, segment, addressSize);
}

/**
 * The 16-bit addressing forms an address-size prefix selects.
 *
 * @param {number} modrm @param {() => number} byte @param {number} segmentOverride
 * @returns {Operand}
 */
function memory16(modrm, byte, segmentOverride){
    const mod = modrm >> 6;
    const rm = modrm & 7;
    // [bx+si] [bx+di] [bp+si] [bp+di] [si] [di] [bp]/disp16 [bx]
    const bases = [3, 3, 5, 5, -1, -1, 5, 3];
    const indexes = [6, 7, 6, 7, 6, 7, -1, -1];
    let base = bases[rm];
    const index = indexes[rm];
    let disp = 0;
    if (mod === 0 && rm === 6)
    {
        base = -1;
        disp = readU16(byte);
    }
    else if (mod === 1)
    {
        disp = byte() << 24 >> 24;
    }
    else if (mod === 2)
    {
        disp = readU16(byte) << 16 >> 16;
    }
    const segment = segmentOverride >= 0 ? segmentOverride : (base === 5 ? 2 : 3);
    return memoryOperand(false, base, index, 1, disp, segment, 16);
}

/**
 * Implicit addresses for strings and XLAT have no displacement.
 *
 * @param {number} reg @param {number} size @param {number} override @param {number} fallback
 * @param {16 | 32 | 64} addressSize
 * @returns {Operand}
 */
function stringOperand(reg, size, override, fallback, addressSize){
    const segment = override >= 0 ? override : fallback;
    const key = ((addressSize | size) << 6) | reg << 3 | segment;
    return STRING_OPERANDS[key] ??= Object.freeze({
        kind: 'mem', size, base: reg, index: reg === 3 ? 0 : -1, scale: 1, disp: 0,
        segment, addressSize,
    });
}

/** Like registers, implicit addresses have only a fixed set of forms. @type {Operand[]} */
const STRING_OPERANDS = [];

/**
 * The forms that name a fixed register.
 *
 * @param {string} form @param {number} operandSize
 * @param {number} segmentOverride @param {16 | 32 | 64} addressSize
 * @returns {Operand | null}
 */
function fixedOperand(form, operandSize, segmentOverride, addressSize){
    switch (form)
    {
        case 'AL': return register('reg', 0, 1);
        case 'CL': return register('reg', 1, 1);
        case 'AX': return register('reg', 0, 2);
        case 'DX': return register('reg', 2, 2);
        case 'eAX': return register('reg', 0, operandSize);
        case 'EAX': return register('reg', 0, 4);
        case 'ECX': return register('reg', 1, 4);
        case 'EDX': return register('reg', 2, 4);
        case 'XMM0': return register('xmm', 0, 16);
        case '1': return ONE;
        case 'ES': case 'CS': case 'SS': case 'DS': case 'FS': case 'GS':
            return registerOf('seg', 2, SEGMENTS.indexOf(form.toLowerCase()));
        case 'Xlat':
            return stringOperand(3, 1, segmentOverride, 3, addressSize);
        default:
            return null;
    }
}

export { CONDITIONS };

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether the thread on the processor only goes round: it comes back to the instruction it stood
 * at with the registers and flags it had, having written nothing and asked neither the clock nor
 * the host. What it does next is then what it did, for ever, until another writes what it reads:
 * a proof, where a share of the time it ran would be a guess (`roadmap/decisions.md` A392).
 *
 * The instructions looked at are run, one at a time, so nothing is to be put back.
 */

/** Instructions that change nothing but registers and flags, where they name no memory to write. */
const PLAIN = new Set(['mov', 'movzx', 'movsx', 'movsxd', 'lea', 'nop', 'pause', 'jmp', 'bt',
    'add', 'sub', 'and', 'or', 'xor', 'inc', 'dec', 'neg', 'not', 'shl', 'shr', 'sar', 'rol',
    'ror', 'cdq', 'cwde', 'bswap', 'cmov', 'set', 'j']);
/** Those that name memory first and only read it. */
const LOOKS = new Set(['cmp', 'test', 'bt']);
const CF = 1;
const ZF = 0x40;
/** Where Windows has a program read the time with no call (KUSER_SHARED_DATA), by page. */
const CLOCK_PAGE = 0x7ffe0;
/** @param {any} operand */
const isMemory = operand=>operand.kind === 'mem';
/** @param {any} operand */
const isRegister = operand=>operand.kind === 'reg';
/** One of none of the kinds a look may meet. @param {any} operand */
const isStrange = operand=>operand.kind !== 'mem' && operand.kind !== 'reg'
    && operand.kind !== 'imm' && operand.kind !== 'rel';
/** Segments with a base of their own, a thread's block: no clock lies there. */
const FS = 4;

/** The general registers of a thread as an instruction numbers them, two words each, then its flags. */
const SHORT = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
const LONG = ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11',
    'r12', 'r13', 'r14', 'r15'];
const WORDS = 33;

/**
 * @param {{ bits: 32 | 64, decode: (eip: number) => any, step: () => number, eip: () => number,
 *     half: (name: string, high: boolean) => number, flags: () => number }} machine  `step` runs
 *     the instruction at `eip`: how many ran; `half` reads a register's dword; `decode` throws
 *     where no instruction is to be had
 */
export function createStillLoop({ bits, decode, step, eip, half, flags: flagsWord }){
    const names = bits === 64 ? LONG : SHORT;
    /** @param {Uint32Array} into */
    const words = into=>{
        for (let reg = 0; reg < names.length; reg++)
        {
            into[reg * 2] = half(names[reg], false);
            into[reg * 2 + 1] = half(names[reg], true);
        }
        into[WORDS - 1] = flagsWord();
    };
    /** @param {number} at */
    const read = at=>{
        try
        {
            return decode(at);
        }
        catch {
            // Bytes that are no instruction, or not to be had: nothing is proved.
            return null;
        }
    };
    const first = new Uint32Array(WORDS);
    const before = new Uint32Array(WORDS);
    const after = new Uint32Array(WORDS);
    /** @param {Uint32Array} one @param {Uint32Array} other */
    const alike = (one, other)=>{
        for (let i = 0; i < WORDS; i++)
        {
            if (one[i] !== other[i])
            {
                return false;
            }
        }
        return true;
    };
    /** What a register of an address adds to it, 0 for none. @param {number} reg
     * @param {number} size  the address's */
    const part = (reg, size)=>(reg < 0 ? 0
        : before[reg * 2] + (size === 64 ? before[reg * 2 + 1] * 2 ** 32 : 0));
    /** The address `mem` names, by the registers `before` it. @param {any} mem */
    const addressOf = mem=>{
        const size = mem.addressSize;
        const at = part(mem.base, size) + part(mem.index, size) * mem.scale + mem.disp;
        return size === 64 ? at : at >>> 0;
    };
    /** Whether `one` may be run here: it reads no clock, and what it may write is judged once it
     * ran (`wrote`). @param {any} one */
    const looksOnly = one=>{
        const { op, operands, prefixes } = one;
        if (op === undefined || one.faults !== 'none' && one.faults !== undefined)
        {
            return false;
        }
        const mem = operands.find(isMemory);
        if (operands.some(isStrange))
        {
            return false;
        }
        if (mem === undefined || op === 'lea')
        {
            return PLAIN.has(op) || LOOKS.has(op) || /^(?:j|set|cmov)/.test(op);
        }
        if (mem.segment < FS && Math.floor(addressOf(mem) / 4096) === CLOCK_PAGE)
        {
            return false;
        }
        return LOOKS.has(op) || op === 'cmpxchg' || op === 'xchg'
            || (op === 'bts' || op === 'btr') && prefixes.lock
            || operands[0] !== mem && (PLAIN.has(op) || op.startsWith('cmov'));
    };
    /**
     * Whether `one`, run between `before` and `after`, changed the memory it names: told by what
     * the instruction itself says of the value it met. One that wrote back what was there did not.
     *
     * @param {any} one
     */
    const wrote = ({ op, operands })=>{
        const flags = after[WORDS - 1];
        if (!operands.some(isMemory))
        {
            return false;
        }
        if (op === 'cmpxchg')
        {
            return (flags & ZF) !== 0;
        }
        if (op === 'xchg')
        {
            const { reg } = operands.find(isRegister);
            const at = reg * 2;
            return before[at] !== after[at] || before[at + 1] !== after[at + 1];
        }
        return op === 'bts' ? (flags & CF) === 0 : op === 'btr' && (flags & CF) !== 0;
    };
    /** Instructions the last look ran. */
    let ran = 0;
    return {
        ran: ()=>ran,
        /**
         * @param {number} most  instructions to look at
         * @returns {boolean}
         */
        stands(most){
            ran = 0;
            const start = eip();
            words(first);
            after.set(first);
            while (ran < most)
            {
                before.set(after);
                const one = read(eip());
                if (one === null || !looksOnly(one))
                {
                    return false;
                }
                const stepped = step();
                ran += stepped;
                words(after);
                if (stepped !== 1 || wrote(one))
                {
                    return false;
                }
                if (eip() === start)
                {
                    // Come round changed, it counts or computes: one round tells most.
                    return alike(first, after);
                }
            }
            return false;
        },
    };
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where a routine of ours has its caller's frame at each instruction: read off its own bytes,
 * x86-64 or i386, as no unwind data comes with it. Every way through is followed from the entry,
 * noting how far RSP is from where the call left it and what holds what each kept register had.
 * What is not known for certain is not answered. One thing is taken as given: a store through
 * another register, or RSP with an index, touches no slot a kept register is saved in; the gate
 * that stops every routine at each instruction would show one.
 */

/** @typedef {{ kind: string, size: number, reg: number, base: number, index: number,
 *     disp: number, target: number, value: number }} Operand */
/** @typedef {{ op: string, length: number, operands?: Operand[], refused?: boolean }} Instruction */

const [RAX, RCX, RDX, RBX, RSP, RSI, RDI] = [0, 1, 2, 3, 4, 6, 7];
/** The registers a callee keeps: RBX, RBP, RSI, RDI, R12 to R15, and XMM6 to XMM15 past XMM. */
export const XMM = 16;
export const KEPT = Object.freeze([3, 5, 6, 7, 12, 13, 14, 15,
    ...Array.from({ length: 10 }, (_, i)=>XMM + 6 + i)]);
/** An i386 one, EBX, EBP, ESI and EDI. */
const KEPT_32 = Object.freeze([3, 5, 6, 7]);
/** Where an x64 call's first arguments are; an i386 one's are on the stack. */
const ARGUMENTS = Object.freeze([1, 2, 8, 9]);
const NONE = -1;
/** RAX, RCX, RDX, R8 to R11, XMM0 to XMM5: a routine called may change them. */
const VOLATILE = Object.freeze([0, 1, 2, 8, 9, 10, 11, ...[0, 1, 2, 3, 4, 5].map(i=>XMM + i)]);

/** Instructions that only read their operands. */
const READS = new Set(['cmp', 'test', 'bt', 'ucomisd', 'ucomiss', 'comisd', 'comiss', 'nop',
    'cld', 'std', 'fld', 'fild', 'fxch', 'fprem', 'fsin', 'fcos', 'fptan', 'fpatan', 'fscale',
    'fyl2x', 'f2xm1', 'frndint', 'fxtract', 'fld1', 'fldcw', 'ldmxcsr', 'mfence', 'lfence',
    'sfence', 'pause']);
/** Instructions that write their first operand alone. */
const WRITES = new Set(['mov', 'movzx', 'movsx', 'movsxd', 'lea', 'add', 'sub', 'adc', 'sbb',
    'and', 'or', 'xor', 'not', 'neg', 'inc', 'dec', 'shl', 'shr', 'sar', 'rol', 'ror', 'bsf',
    'bsr', 'bswap', 'shld', 'shrd', 'movsd', 'movss', 'movd', 'movq', 'movups', 'movupd',
    'movaps', 'movapd',
    'movdqu', 'movdqa', 'addsd', 'subsd', 'mulsd', 'divsd', 'addss', 'subss', 'mulss', 'divss',
    'sqrtsd', 'sqrtss', 'xorpd', 'xorps', 'andpd', 'andps', 'orpd', 'orps', 'andnpd', 'pxor',
    'pand', 'por', 'cvtss2sd', 'cvtsd2ss', 'cvtsi2sd', 'cvtsi2ss', 'cvttsd2si', 'cvttss2si',
    'cvtsd2si', 'fstp', 'fst', 'fistp', 'fisttp', 'fnstcw', 'stmxcsr', 'unpcklps', 'shufps',
    'punpckldq', 'minsd', 'maxsd', 'minss', 'maxss', 'bts', 'btr', 'btc']);
/** Those too, by the start of the name: `cmovs`, `setz`. */
const writesFirst = (/** @type {string} */ op)=>WRITES.has(op) || /^(cmov|set)/.test(op);
/** Those that write registers they do not name, as well as every operand they do. */
const HIDDEN = new Map(Object.entries({ cmpxchg: [RAX], xadd: [], xchg: [], mul: [RAX, RDX],
    imul: [RAX, RDX], div: [RAX, RDX], idiv: [RAX, RDX], cwde: [RAX], cdqe: [RAX], cdq: [RDX],
    cqo: [RDX], cwd: [RDX], rdtsc: [RAX, RDX], cpuid: [RAX, RCX, RDX, RBX], fnstsw: [RAX],
    cmpxchg8b: [RAX, RDX], cmpxchg16b: [RAX, RDX], movs: [RSI, RDI, RCX], stos: [RDI, RCX],
    scas: [RDI, RCX], cmps: [RSI, RDI, RCX], lods: [RAX, RSI] }));
/** A copy of a whole register, or of sixteen bytes. */
const COPIES = new Set(['mov', 'movdqu', 'movdqa', 'movups', 'movaps']);
/** Of `HIDDEN`, those a fault leaves in the middle, their registers moved on. */
const STRINGS = new Set(['movs', 'stos', 'scas', 'cmps', 'lods']);
const ENDS = new Set(['ret', 'int3', 'ud2', 'hlt', 'out']);

/**
 * What is known before an instruction: RSP less where the call left it, whose
 * entry value each register holds, and whose each stack slot, by its offset from there.
 */
class Frame {
    /** A pointer's bytes: a push's, and a general register's. @type {4 | 8} */
    word;
    sp = 0;
    /** @type {number[]} */
    held = Array.from({ length: 32 }, (_, i)=>i);
    /** @type {Map<number, number>} */
    slots = new Map();

    /** @param {4 | 8} word */
    constructor(word){
        this.word = word;
    }

    copy(){
        const made = new Frame(this.word);
        made.sp = this.sp;
        made.held = this.held.slice();
        made.slots = new Map(this.slots);
        return made;
    }

    /** A store of `size` bytes at `at`. @param {number} at @param {number} size @param {number} whose */
    store(at, size, whose = NONE){
        for (const slot of [...this.slots.keys()])
        {
            const wide = /** @type {number} */ (this.slots.get(slot)) >= XMM ? 16 : this.word;
            if (slot < at + size && at < slot + wide)
            {
                this.slots.delete(slot);
            }
        }
        if (whose !== NONE)
        {
            this.slots.set(at, whose);
        }
    }

    /** RSP goes to `sp`: what lies below it is nobody's. @param {number} sp */
    move(sp){
        this.sp = sp;
        for (const slot of [...this.slots.keys()])
        {
            if (slot < sp)
            {
                this.slots.delete(slot);
            }
        }
    }

    /**
     * What both ways here agree on; null where nothing was lost, so that a loop ends.
     *
     * @param {Frame} other @returns {Frame | null}
     */
    meet(other){
        if (other.sp !== this.sp)
        {
            throw new Unknown('two ways meet with different stacks');
        }
        const made = this.copy();
        let lost = false;
        made.held.forEach((whose, reg)=>{
            if (whose !== NONE && other.held[reg] !== whose)
            {
                made.held[reg] = NONE;
                lost = true;
            }
        });
        for (const [slot, whose] of this.slots)
        {
            if (other.slots.get(slot) !== whose)
            {
                made.slots.delete(slot);
                lost = true;
            }
        }
        return lost ? made : null;
    }
}

/** A routine that does something not followed here. */
class Unknown extends Error {}

/** @param {Operand | undefined} operand  its number among the thirty-two, NONE for memory */
const registerOf = operand=>(operand?.kind === 'reg' ? operand.reg
    : operand?.kind === 'xmm' ? XMM + operand.reg : NONE);
/** @param {Operand | undefined} operand */
const onStack = operand=>operand?.kind === 'mem' && operand.base === RSP && operand.index < 0;

/**
 * `frame` as the instruction leaves it.
 *
 * @param {Frame} frame @param {Instruction} instruction
 */
function run(frame, { op, operands = [] }){
    const [to, from] = operands;
    const written = registerOf(to);
    if (op === 'push')
    {
        const whose = to.kind === 'reg' ? frame.held[to.reg] : NONE;
        frame.sp -= frame.word;
        frame.store(frame.sp, frame.word, whose);
        return;
    }
    if (op === 'pop' || op === 'popf')
    {
        const whose = frame.slots.get(frame.sp) ?? NONE;
        frame.move(frame.sp + frame.word);
        if (written === RSP || op === 'pop' && written === NONE)
        {
            throw new Unknown('a pop into memory or RSP');
        }
        if (op === 'pop')
        {
            frame.held[written] = whose;
        }
        return;
    }
    if (op === 'pushf')
    {
        frame.sp -= frame.word;
        frame.store(frame.sp, frame.word);
        return;
    }
    if (op === 'call')
    {
        if (frame.word === 4)
        {
            throw new Unknown('a call, which may take its arguments off the stack');
        }
        VOLATILE.forEach(reg=>{
            frame.held[reg] = NONE;
        });
        // The home space the routine called may write.
        frame.store(frame.sp, 32);
        return;
    }
    if (written === RSP)
    {
        const by = from?.kind === 'imm' && op === 'add' ? from.value | 0
            : from?.kind === 'imm' && op === 'sub' ? -(from.value | 0)
                : op === 'lea' && onStack(from) ? from.disp : null;
        if (by === null && !READS.has(op))
        {
            throw new Unknown(`RSP by ${op}`);
        }
        frame.move(frame.sp + (by ?? 0));
        return;
    }
    const hidden = HIDDEN.get(op);
    if (hidden === undefined && !writesFirst(op))
    {
        if (!READS.has(op))
        {
            throw new Unknown(op);
        }
        return;
    }
    const wide = Math.max(written, registerOf(from)) >= XMM ? 16 : frame.word;
    const whole = COPIES.has(op) && to.size === wide;
    const whose = !whole ? NONE : onStack(from) ? frame.slots.get(frame.sp + from.disp) ?? NONE
        : registerOf(from) === NONE ? NONE : frame.held[registerOf(from)];
    for (const operand of hidden === undefined ? [to] : operands)
    {
        const reg = registerOf(operand);
        if (reg !== NONE)
        {
            frame.held[reg] = whose;
        }
        else if (onStack(operand))
        {
            frame.store(frame.sp + operand.disp, operand.size, whose);
        }
    }
    hidden?.forEach(reg=>{
        frame.held[reg] = NONE;
    });
}

/**
 * The register an i386 routine has its own address in: what it calls to that end is a move of
 * where it returns to and the return, which leaves the stack as it was. NONE for any other.
 *
 * @param {(at: number) => Instruction} instructionAt @param {number} at
 */
function ownAddressIn(instructionAt, at){
    const moved = instructionAt(at);
    const [to, from] = moved.operands ?? [];
    return moved.op === 'mov' && to?.kind === 'reg' && onStack(from) && from.disp === 0
        && instructionAt(at + moved.length).op === 'ret' ? to.reg : NONE;
}

/**
 * What is known before each instruction of the routine at `from` that its entry reaches, and
 * the routines within it that it calls.
 *
 * @param {(at: number) => Instruction} instructionAt
 * @param {number} from @param {number} to  past its last byte @param {4 | 8} word
 * @returns {Map<number, { frame: Frame, op: string }>}
 * @throws {Unknown}
 */
function framesOf(instructionAt, from, to, word){
    /** @type {Map<number, { frame: Frame, op: string }>} */
    const known = new Map();
    /** @type {{ at: number, frame: Frame }[]} */
    const ways = [{ at: from, frame: new Frame(word) }];
    for (let way = ways.pop(); way !== undefined; way = ways.pop())
    {
        let { at, frame } = way;
        for (;;)
        {
            if (at < from || at >= to)
            {
                throw new Unknown('runs past its end');
            }
            const been = known.get(at);
            const met = been ? been.frame.meet(frame) : frame;
            if (met === null)
            {
                break;
            }
            const instruction = instructionAt(at);
            if (instruction.refused)
            {
                throw new Unknown('no instruction');
            }
            const { op, length, operands } = instruction;
            known.set(at, { frame: met, op });
            const next = met.copy();
            const target = operands?.[0]?.kind === 'rel' ? operands[0].target : null;
            const inside = target !== null && target >= from && target < to;
            const own = op === 'call' && inside && word === 4 ? ownAddressIn(instructionAt, target)
                : NONE;
            // Or a call of what comes after it, which pops where it was: a push of that.
            const after = op === 'call' && word === 4 && target === at + length;
            if (own !== NONE || after)
            {
                if (after)
                {
                    next.sp -= word;
                    next.store(next.sp, word);
                }
                else
                {
                    next.held[own] = NONE;
                }
                at += length;
                frame = next;
                continue;
            }
            if (op === 'call' && inside)
            {
                ways.push({ at: target, frame: new Frame(word) });
            }
            if (ENDS.has(op) || op === 'jmp' && !inside)
            {
                break;
            }
            if (op[0] === 'j' || op.startsWith('loop'))
            {
                if (op.startsWith('loop'))
                {
                    next.held[RCX] = NONE;
                }
                if (inside)
                {
                    ways.push({ at: target, frame: next.copy() });
                }
                if (op === 'jmp')
                {
                    break;
                }
            }
            else
            {
                run(next, instruction);
            }
            at += length;
            frame = next;
        }
    }
    return known;
}

/** A byte of the routine's code, zero past its end: an instruction is read fifteen bytes long.
 * @param {{ u8: (address: number) => number }} guest @param {{ to: number }} routine
 * @param {number} at */
export const codeOf = (guest, { to }, at)=>(at < to ? guest.u8(at) : 0);

/** @typedef {{ up: number, kept: { reg: number, held?: number, at?: number }[] }} CallerFrame */

/**
 * The general registers as they were when the routine was entered, by their numbers.
 *
 * @template {number | bigint} T
 * @param {CallerFrame} frame @param {T[]} gpr  as it was stopped
 * @param {number} sp @param {(address: number) => T} read  a pointer's width of the stack
 * @param {(sp: number) => T} valueOf
 * @returns {T[]}
 */
export function registersAtEntry({ up, kept }, gpr, sp, read, valueOf){
    const made = gpr.slice();
    for (const { reg, held, at } of kept)
    {
        if (reg < XMM)
        {
            made[reg] = at === undefined ? gpr[/** @type {number} */ (held)] : read(sp + at);
        }
    }
    made[RSP] = valueOf(sp + up);
    return made;
}

/**
 * Where the caller's frame is with the routine stopped at `pc`: how far above RSP the return
 * address lies, and what holds each kept register's value, a register by its number or memory
 * `at` that far above RSP. Null where that is not known for every one.
 *
 * @param {(at: number) => Instruction} instructionAt
 * @param {{ from: number, to: number }} routine @param {number} pc
 * @param {{ word?: 4 | 8, args?: number }} [what]  `args`: of so many, those in registers too
 * @returns {CallerFrame | null}
 */
export function callerFrameAt(instructionAt, { from, to }, pc, { word = 8, args = 0 } = {}){
    let here;
    try
    {
        here = framesOf(instructionAt, from, to, word).get(pc);
    }
    catch (e){
        if (!(e instanceof Unknown))
        {
            throw e;
        }
        return null;
    }
    if (here === undefined)
    {
        return null;
    }
    const { frame, op } = here;
    const held = frame.held.slice();
    (STRINGS.has(op) ? HIDDEN.get(op) ?? [] : []).forEach(reg=>{
        held[reg] = NONE;
    });
    /** @type {{ reg: number, held?: number, at?: number }[]} */
    const kept = [];
    for (const reg of word === 4 ? KEPT_32 : [...KEPT, ...ARGUMENTS.slice(0, args)])
    {
        const slot = [...frame.slots].find(([, whose])=>whose === reg);
        // An XMM register's is where it was, or on the stack.
        const register = held[reg] === reg ? reg : reg < XMM ? held.indexOf(reg) : NONE;
        if (register === NONE && slot === undefined)
        {
            return null;
        }
        kept.push(register !== NONE ? { reg, held: register }
            : { reg, at: /** @type {[number, number]} */ (slot)[0] - frame.sp });
    }
    return { up: 0 - frame.sp, kept };
}

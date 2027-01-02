/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A call's arguments decoded by their declared kind, one parameter at a time, into what every
 * handler takes: the dwords of the 32-bit signature (`args`), each the value its type says -
 * an address, a DWORD and a handle unsigned, a WORD its sixteen bits, an int by its sign -
 * whichever width called, and a 64-bit caller's high dwords beside them (`args.high`).
 *
 * A function's declaration says what its arguments are (`shapeOf`, system/signature.js);
 * `argumentPlan` turns it into one kind per slot once, at registration. `valueOf` is the one
 * place a kind is read: `readLongArguments` gives it an x86-64 call's slots,
 * `typedArguments` a 32-bit call's stack, and a test's or a check's call goes through
 * `typedArguments` too, its high dwords given.
 */

/**
 * The kinds a slot is read as. `WORD` is a dword the declaration says nothing
 * more of: its slot's low dword with its sign, the high one beside it.
 */
export const ArgumentKind = Object.freeze({
    WORD: 0,
    /** An address: whole where its high half names one past 4 GiB. */
    PTR: 1,
    /** An unsigned pointer-sized size: the largest dword where it is past one. */
    SIZE: 2,
    /** Eight bytes in one slot - an integer or a structure that small: two dwords. */
    QUAD: 3,
    F32: 4,
    F64: 5,
    /** A structure wider than eight bytes: the slot points at the caller's copy. */
    STRUCT: 6,
    /** A signed pointer-sized integer, whole. */
    IPTR: 7,
    /** An unsigned one. */
    UPTR: 8,
    /** An unsigned dword, a handle among them. */
    U32: 9,
    U16: 10,
    I16: 11,
    U8: 12,
    I8: 13,
});

/** A dword's kinds as a declaration names them (`Shape.dwords`). */
const DWORD_KINDS = Object.freeze({ u32: ArgumentKind.U32, handle: ArgumentKind.U32,
    u16: ArgumentKind.U16, i16: ArgumentKind.I16, u8: ArgumentKind.U8, i8: ArgumentKind.I8 });

/**
 * A function's slots, in order: each one's kind, the first of its dwords in
 * the 32-bit signature, and how many those are; `typed`, the slots a 32-bit
 * caller's dword is not the value of as it stands, null for none.
 *
 * @typedef {{ kinds: Uint8Array, word: Uint16Array, words: Uint8Array,
 *     count: number, typed: Uint8Array | null }} ArgumentPlan
 */

/**
 * What a function declares of its arguments (`HostFunction`), its dwords the
 * 32-bit signature's count.
 *
 * @typedef {{ quadwords?: number[] | null, floats?: Record<number, 'f32' | 'f64'> | null,
 *     structs?: Record<number, number> | null, addresses?: number[] | null,
 *     sizes?: number[] | null, numbers?: Record<number, 'iptr' | 'uptr'> | null,
 *     dwords?: Record<number, keyof typeof DWORD_KINDS> | null }} Declared
 */

/**
 * The kinds whose dwords on a 32-bit stack are the value already: signed, or bits of a wider one.
 *
 * @type {ReadonlySet<number>}
 */
const AS_THEY_STAND = new Set([ArgumentKind.WORD, ArgumentKind.QUAD, ArgumentKind.F32,
    ArgumentKind.F64, ArgumentKind.STRUCT, ArgumentKind.IPTR]);

/** The slots of the plan being made, as many as a call can have. */
const MOST_SLOTS = 256;
const found = { kinds: new Uint8Array(MOST_SLOTS), word: new Uint16Array(MOST_SLOTS),
    words: new Uint8Array(MOST_SLOTS) };
/**
 * Every plan made, by its hash: the thousands of functions have some hundred between them.
 *
 * @type {Map<number, ArgumentPlan & { next?: any }>}
 */
const plans = new Map();

/** @param {ArgumentPlan} plan */
const isFound = ({ kinds, words })=>{
    for (let slot = 0; slot < kinds.length; slot++)
    {
        if (kinds[slot] !== found.kinds[slot] || words[slot] !== found.words[slot])
        {
            return false;
        }
    }
    return true;
};

/** What the dword `word` of a call begins. @param {number} word @param {Declared} declared */
function kindAt(word, declared){
    const { quadwords, floats, structs, addresses, sizes, numbers, dwords } = declared;
    if (structs?.[word] !== undefined)
    {
        return ArgumentKind.STRUCT;
    }
    const float = floats?.[word];
    if (float !== undefined)
    {
        return float === 'f64' ? ArgumentKind.F64 : ArgumentKind.F32;
    }
    if (quadwords?.includes(word))
    {
        return ArgumentKind.QUAD;
    }
    if (addresses?.includes(word))
    {
        return ArgumentKind.PTR;
    }
    if (sizes?.includes(word))
    {
        return ArgumentKind.SIZE;
    }
    const number = numbers?.[word];
    if (number !== undefined)
    {
        return number === 'iptr' ? ArgumentKind.IPTR : ArgumentKind.UPTR;
    }
    const dword = dwords?.[word];
    return dword === undefined ? ArgumentKind.WORD : DWORD_KINDS[dword];
}

/**
 * The slots of a signature of `count` dwords, by what it declares: a
 * quadword or a double one slot of two dwords, a structure one slot holding a
 * pointer to it, any other dword a slot of its own. Alike for functions declared alike.
 *
 * @param {number} count @param {Declared} declared
 * @returns {ArgumentPlan}
 */
export function argumentPlan(count, declared){
    let slots = 0;
    let typed = 0;
    let hash = count;
    for (let word = 0; word < count;)
    {
        const kind = kindAt(word, declared);
        if (slots === MOST_SLOTS)
        {
            throw new RangeError(`bridge: a call of more than ${MOST_SLOTS} arguments`);
        }
        const words = kind === ArgumentKind.STRUCT ? declared.structs?.[word] ?? 1
            : kind === ArgumentKind.F64 || kind === ArgumentKind.QUAD ? 2 : 1;
        typed += AS_THEY_STAND.has(kind) ? 0 : 1;
        found.kinds[slots] = kind;
        found.word[slots] = word;
        found.words[slots++] = words;
        hash = Math.imul(hash ^ kind << 8 ^ words, 0x01000193);
        word += words;
    }
    const alike = plans.get(hash);
    for (let plan = alike; plan; plan = plan.next)
    {
        if (plan.count === count && plan.kinds.length === slots && isFound(plan))
        {
            return plan;
        }
    }
    const kinds = found.kinds.slice(0, slots);
    const plan = { typed: typed > 0 ? new Uint8Array(typed) : null, kinds,
        word: found.word.slice(0, slots), words: found.words.slice(0, slots), count,
        next: alike };
    for (let slot = 0, at = 0; slot < slots; slot++)
    {
        if (plan.typed && !AS_THEY_STAND.has(kinds[slot]))
        {
            plan.typed[at++] = slot;
        }
    }
    plans.set(hash, plan);
    return plan;
}

/** The high halves an address can have: user space ends below 2^53 (and Windows' below 2^47). */
const ADDRESS_HIGH = 2 ** 21;

/**
 * Where an x86-64 call's first four arguments are when the trap reads them:
 * RCX, RDX -- which the stub keeps in R11 before it spends DX -- R8 and R9.
 */
const REGISTERS = Object.freeze(['rcx', 'r11', 'r8', 'r9']);

/**
 * An address as a slot holds it, unsigned: whole where its high half names one past 4 GiB, its
 * low dword where the high half is zero, a sign's ones or an integer's leftover.
 *
 * @param {number} low @param {number} high
 */
const addressOf = (low, high)=>(high !== 0 && high < ADDRESS_HIGH
    ? high * 2 ** 32 + (low >>> 0) : low >>> 0);

/**
 * A pointer-sized integer as a slot holds it: a number, or a bigint where a number would drop
 * its low bits (as system/layout.js reads such a field).
 *
 * @param {number} low @param {number} high @param {boolean} signed
 */
const numberOf = (low, high, signed)=>{
    const value = (signed ? high | 0 : high >>> 0) * 2 ** 32 + (low >>> 0);
    return Number.isSafeInteger(value) ? value
        : BigInt(signed ? high | 0 : high >>> 0) << 32n | BigInt(low >>> 0);
};

/**
 * The value a slot of a kind holds, from its two dwords.
 *
 * @param {number} kind @param {number} low @param {number} high  0 from a 32-bit caller
 * @returns {number | bigint}
 */
function valueOf(kind, low, high){
    switch (kind)
    {
        case ArgumentKind.PTR:
            return addressOf(low, high);
        case ArgumentKind.U32:
            return low >>> 0;
        case ArgumentKind.SIZE:
            // A size past a dword is the largest one: a handler clamps, never wraps.
            return high !== 0 ? 0xffffffff : low >>> 0;
        case ArgumentKind.UPTR:
            return numberOf(low, high, false);
        case ArgumentKind.IPTR:
            return numberOf(low, high, true);
        case ArgumentKind.U16:
            return low & 0xffff;
        case ArgumentKind.I16:
            return low << 16 >> 16;
        case ArgumentKind.U8:
            return low & 0xff;
        case ArgumentKind.I8:
            return low << 24 >> 24;
        default:
            return low | 0;
    }
}

/**
 * Makes each argument read as a dword the value its kind says, in place: a 32-bit call's, or a
 * 64-bit one's whose high dwords its caller lays out itself (a test, a check).
 *
 * @param {ArgumentPlan} plan @param {any[]} args @param {number[]} [high]
 */
export function typedArguments(plan, args, high){
    const { typed, kinds, word } = plan;
    if (high !== undefined)
    {
        for (let slot = 0; slot < kinds.length; slot++)
        {
            const at = word[slot];
            args[at] = valueOf(kinds[slot], args[at], high[at]);
        }
    }
    else if (typed !== null)
    {
        for (let i = 0; i < typed.length; i++)
        {
            const at = word[typed[i]];
            args[at] = valueOf(kinds[typed[i]], args[at], 0);
        }
    }
}

/** The dwords at RSP before an x86-64 call's fifth slot: its return address, the home space. */
const LONG_STACK_WORDS = 10;
/** The dwords from RSP on that a call of `slots` has there. @param {number} slots */
export const longStackWords = slots=>(slots > 4 ? LONG_STACK_WORDS + (slots - 4) * 2 : 2);

/**
 * Reads an x86-64 call's arguments as the x64 convention passes them - the
 * first four slots in RCX, RDX (kept in R11), R8 and R9, a float among them in
 * its XMM register, the rest on the stack past the return address and the 32
 * bytes of home space - each slot by its kind (`argumentPlan`), into `args`
 * and its high dwords into `high`. An XMM register and a structure's copy
 * leave `high` as it was: they have no general register's high half.
 *
 * @param {ArgumentPlan} plan
 * @param {{ readRegHalf(name: string, high: boolean): number,
 *     readXmm(index: number): ArrayLike<number> }} cpu
 * @param {{ readU32(address: number): number }} memory
 * @param {number} rsp  the trap's RSP, its return address there
 * @param {(number | bigint)[]} args @param {number[]} high
 * @param {ArrayLike<number> | null} [stack]  the dwords from RSP on, read at once: none read here
 */
export function readLongArguments(plan, cpu, memory, rsp, args, high, stack = null){
    const { kinds, word: first, words: sizes, count } = plan;
    for (let slot = 0; slot < kinds.length; slot++)
    {
        const kind = kinds[slot];
        const word = first[slot];
        const words = sizes[slot];
        const onStack = rsp + 8 + 0x20 + (slot - 4) * 8;
        const at = LONG_STACK_WORDS + (slot - 4) * 2;
        if (kind === ArgumentKind.STRUCT)
        {
            // The caller's copy, wherever its address is: a stack lies below
            // 4 GiB, and a copy the caller keeps past it is read there.
            const copy = slot < 4
                ? addressOf(cpu.readRegHalf(REGISTERS[slot], false) >>> 0,
                    cpu.readRegHalf(REGISTERS[slot], true) >>> 0)
                : stack !== null ? addressOf(stack[at] >>> 0, stack[at + 1] >>> 0)
                    : addressOf(memory.readU32(onStack), memory.readU32(onStack + 4) >>> 0);
            for (let k = 0; k < words && word + k < count; k++)
            {
                args[word + k] = copy === 0 ? 0 : memory.readU32(copy + k * 4) | 0;
            }
            continue;
        }
        let low;
        let upper;
        if (slot < 4 && (kind === ArgumentKind.F32 || kind === ArgumentKind.F64))
        {
            const lanes = cpu.readXmm(slot);
            args[word] = lanes[0] | 0;
            if (words === 2 && word + 1 < count)
            {
                args[word + 1] = lanes[1] | 0;
            }
            continue;
        }
        if (slot < 4)
        {
            low = cpu.readRegHalf(REGISTERS[slot], false);
            upper = cpu.readRegHalf(REGISTERS[slot], true) >>> 0;
        }
        else if (stack !== null)
        {
            low = stack[at] | 0;
            upper = stack[at + 1] >>> 0;
        }
        else
        {
            low = memory.readU32(onStack) | 0;
            upper = memory.readU32(onStack + 4) >>> 0;
        }
        high[word] = upper;
        args[word] = valueOf(kind, low, upper);
        if (words === 2 && word + 1 < count)
        {
            args[word + 1] = upper | 0;
        }
    }
}

/** Result kinds whose dword answer RAX takes zero-extended: an address, an unsigned integer. */
const ZERO_EXTENDED = new Set(['pointer', 'ptr', 'u8', 'u16', 'u32']);
/**
 * Result kinds whose dword answer RAX takes by its sign: a signed integer, a
 * handle the host makes up (INVALID_HANDLE_VALUE is -1 whole), a signed
 * pointer-sized integer (LRESULT), and a size - its errors are `(size_t)-1`
 * and `(size_t)-2`, which only a sign-extension makes the quadword a 64-bit
 * caller compares against. `void` answers nothing a caller reads.
 */
const SIGN_EXTENDED = new Set(['i8', 'i16', 'i32', 'handle', 'iptr', 'size', 'void']);

/**
 * Whether RAX takes a function's dword answer zero-extended in a 64-bit
 * process, by the kind of its result (`returns`, a kind of
 * system/signature.js; `'pointer'` the address kind as the specs write it,
 * none a signed dword). A function with guest code declares the type its
 * source does, so that a caller cannot tell which of the two answered. A kind
 * no dword answer places - a float, a quadword, a structure, a misspelling -
 * throws: its answer would be widened by a sign it does not have.
 *
 * @param {{ name?: string, returns?: string }} fn
 */
export function zeroExtendsOf(fn){
    const kind = fn.returns;
    if (kind === undefined || SIGN_EXTENDED.has(kind))
    {
        return false;
    }
    if (ZERO_EXTENDED.has(kind))
    {
        return true;
    }
    throw new Error(`bridge: ${fn.name} returns '${kind}', a kind RAX does not take from a`
        + ' dword answer');
}

/**
 * RAX as a 64-bit call's answer leaves it, as the function's result kind has
 * it (`zeroExtendsOf`): a bigint whole; a quadword answered the 32-bit way,
 * its high half for EDX (`high`), the two halves whole; a zero-extended kind
 * by its low dword, or whole where the handler answered an address past
 * 4 GiB; any other sign-extended, a LONG_PTR past a dword whole.
 *
 * @param {number | bigint} result @param {number | null} high @param {boolean} zeroExtends
 * @returns {bigint}
 */
export function longAnswer(result, high, zeroExtends){
    if (typeof result === 'bigint')
    {
        return BigInt.asUintN(64, result);
    }
    return BigInt(answerHigh(result, high, zeroExtends) >>> 0) << 32n | BigInt(result >>> 0);
}

/**
 * The high dword of a `longAnswer` that is a number, the low one being the number's own: the
 * bridge writes RAX by the two, as a bigint made for each call's answer is garbage.
 *
 * @param {number} result @param {number | null} high @param {boolean} zeroExtends
 */
export const answerHigh = (result, high, zeroExtends)=>high ?? Math.floor(
    (zeroExtends ? unsignedAddress(result) : signedAnswer(result)) / 2 ** 32);

/**
 * An answer of any other kind as RAX takes it: a dword by its sign, a pointer-sized integer past
 * one as the handler answered it.
 *
 * @param {number} result
 */
export const signedAnswer = result=>(Math.abs(result) >= 2 ** 32 && Number.isSafeInteger(result)
    ? result : result | 0);

/**
 * An answer of a zero-extended kind as a number RAX takes: a dword by its low
 * 32 bits, whatever sign it was computed with, and an address past 4 GiB a
 * handler answered whole as it is.
 *
 * @param {number} result
 */
export const unsignedAddress = result=>(result >= 2 ** 32 && result < 2 ** 53 ? result
    : result >>> 0);

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A call's arguments decoded by their declared kind, one parameter at a time, into what every
 * handler takes: the dwords of the 32-bit signature (`args`), each the value its type says -
 * an address, a DWORD and a handle unsigned, a WORD its sixteen bits, an int by its sign -
 * whichever width called.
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
    /** What a caller passed past a variadic's declared arguments: the address of the first. */
    LIST: 14,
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
 *     dwords?: Record<number, keyof typeof DWORD_KINDS> | null, list?: boolean }} Declared
 */

/**
 * The kinds whose dwords on a 32-bit stack are the value already: signed, or bits of a wider one.
 *
 * @type {ReadonlySet<number>}
 */
const AS_THEY_STAND = new Set([ArgumentKind.WORD, ArgumentKind.QUAD, ArgumentKind.F32,
    ArgumentKind.F64, ArgumentKind.STRUCT, ArgumentKind.IPTR]);

/**
 * The slots of a signature of `count` dwords, by what it declares: a
 * quadword or a double one slot of two dwords, a structure one slot holding a
 * pointer to it, any other dword a slot of its own, a variadic's list one more past them.
 *
 * @param {number} count @param {Declared} declared
 * @returns {ArgumentPlan}
 */
export function argumentPlan(count, declared){
    const { quadwords, floats, structs, addresses, sizes, numbers, dwords, list } = declared;
    /** @type {number[][]} */
    const slots = [];
    for (let word = 0; word < count;)
    {
        const float = floats?.[word];
        const struct = structs?.[word];
        const [kind, words] = struct !== undefined ? [ArgumentKind.STRUCT, struct]
            : float === 'f64' ? [ArgumentKind.F64, 2]
                : float === 'f32' ? [ArgumentKind.F32, 1]
                    : quadwords?.includes(word) ? [ArgumentKind.QUAD, 2]
                        : addresses?.includes(word) ? [ArgumentKind.PTR, 1]
                            : sizes?.includes(word) ? [ArgumentKind.SIZE, 1]
                                : numbers?.[word] === 'iptr' ? [ArgumentKind.IPTR, 1]
                                    : numbers?.[word] === 'uptr' ? [ArgumentKind.UPTR, 1]
                                        : dwords?.[word] ? [DWORD_KINDS[dwords[word]], 1]
                                            : [ArgumentKind.WORD, 1];
        slots.push([kind, word, words]);
        word += words;
    }
    if (list)
    {
        slots.push([ArgumentKind.LIST, count, 1]);
    }
    const typed = slots.flatMap(([kind], slot)=>(AS_THEY_STAND.has(kind) ? [] : [slot]));
    return {
        typed: typed.length > 0 ? Uint8Array.from(typed) : null,
        kinds: Uint8Array.from(slots, slot=>slot[0]),
        word: Uint16Array.from(slots, slot=>slot[1]),
        words: Uint8Array.from(slots, slot=>slot[2]),
        count: list ? count + 1 : count,
    };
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
        case ArgumentKind.LIST:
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

/** The high dword of a value as the host holds it. @param {number | bigint} value */
const highDword = value=>(typeof value === 'bigint'
    ? Number(BigInt.asUintN(32, value >> 32n)) : Math.floor(value / 2 ** 32) >>> 0);
/** Its low one, by its sign. @param {number | bigint} value */
const lowDword = value=>(typeof value === 'bigint' ? Number(BigInt.asIntN(32, value)) : value | 0);

/**
 * The arguments of a call the host makes, each what the bridge would hand of a program's in a
 * process of the same width: the caller holds one whole, a bigint among them, or as a dword of
 * either sign.
 *
 * @param {ArgumentPlan} plan @param {(number | bigint)[]} values
 * @param {4 | 8} width  a pointer's bytes there
 * @returns {any[]}
 */
export function wholeArguments({ kinds, word, words }, values, width){
    /** @type {any[]} */
    const args = values.slice();
    for (let slot = 0; slot < kinds.length; slot++)
    {
        const at = word[slot];
        if (args[at] === undefined)
        {
            continue;
        }
        // The dwords of a wider value lie side by side, each its bits.
        for (let more = 1; more < words[slot] && args[at + more] !== undefined; more++)
        {
            args[at + more] = lowDword(args[at + more]);
        }
        const kind = kinds[slot];
        const value = args[at];
        // A size the host worked out may be past a dword at either width: the largest there is.
        const high = width === 8 || kind === ArgumentKind.SIZE && value > 0xffffffff
            ? highDword(value) : 0;
        args[at] = width === 4 && AS_THEY_STAND.has(kind) ? lowDword(value)
            : valueOf(kind, lowDword(value), high);
    }
    return args;
}

/**
 * Reads an x86-64 call's arguments as the x64 convention passes them - the
 * first four slots in RCX, RDX (kept in R11), R8 and R9, a float among them in
 * its XMM register, the rest on the stack past the return address and the 32
 * bytes of home space - each slot by its kind (`argumentPlan`), into `args`.
 *
 * @param {ArgumentPlan} plan
 * @param {{ readRegHalf(name: string, high: boolean): number,
 *     readXmm(index: number): ArrayLike<number> }} cpu
 * @param {{ readU32(address: number): number,
 *     writeU32(address: number, value: number): void }} memory
 * @param {number} rsp  the trap's RSP, its return address there
 * @param {(number | bigint)[]} args
 */
export function readLongArguments(plan, cpu, memory, rsp, args){
    const { kinds, word: first, words: sizes, count } = plan;
    for (let slot = 0; slot < kinds.length; slot++)
    {
        const kind = kinds[slot];
        const word = first[slot];
        const words = sizes[slot];
        const stack = rsp + 8 + slot * 8;
        if (kind === ArgumentKind.LIST)
        {
            // The caller leaves room for the four, and "the callee is responsible for dumping the
            // register parameters into their shadow space if needed" (Microsoft, x64 calling
            // convention): with them there, the slots lie in a row.
            for (let home = slot; home < REGISTERS.length; home++)
            {
                memory.writeU32(rsp + 8 + home * 8,
                    cpu.readRegHalf(REGISTERS[home], false) >>> 0);
                memory.writeU32(rsp + 12 + home * 8,
                    cpu.readRegHalf(REGISTERS[home], true) >>> 0);
            }
            args[word] = stack;
            continue;
        }
        if (kind === ArgumentKind.STRUCT)
        {
            // The caller's copy, wherever its address is: a stack lies below
            // 4 GiB, and a copy the caller keeps past it is read there.
            const at = slot < 4
                ? addressOf(cpu.readRegHalf(REGISTERS[slot], false) >>> 0,
                    cpu.readRegHalf(REGISTERS[slot], true) >>> 0)
                : addressOf(memory.readU32(stack), memory.readU32(stack + 4) >>> 0);
            for (let k = 0; k < words && word + k < count; k++)
            {
                args[word + k] = at === 0 ? 0 : memory.readU32(at + k * 4) | 0;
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
        else
        {
            low = memory.readU32(stack) | 0;
            upper = memory.readU32(stack + 4) >>> 0;
        }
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

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * MIDL's type format strings, read: what a description says of the value it
 * describes. No value and no buffer is touched here; `ndr.js` walks those.
 *
 * A structure the same in memory and in the buffer is described flat. One
 * that is not - any with a pointer in a 64-bit process, eight bytes in memory
 * and four in the buffer - lists its members one by one, with their padding.
 */

import { RPC_STATUS, RpcException } from './rpc-status.js';

/** Format characters. */
export const FC = Object.freeze({
    BYTE: 0x01,
    CHAR: 0x02,
    SMALL: 0x03,
    USMALL: 0x04,
    WCHAR: 0x05,
    SHORT: 0x06,
    USHORT: 0x07,
    LONG: 0x08,
    ULONG: 0x09,
    FLOAT: 0x0a,
    HYPER: 0x0b,
    DOUBLE: 0x0c,
    ENUM16: 0x0d,
    ENUM32: 0x0e,
    IGNORE: 0x0f,
    ERROR_STATUS_T: 0x10,
    RP: 0x11,
    UP: 0x12,
    OP: 0x13,
    FP: 0x14,
    STRUCT: 0x15,
    PSTRUCT: 0x16,
    CSTRUCT: 0x17,
    CPSTRUCT: 0x18,
    CVSTRUCT: 0x19,
    BOGUS_STRUCT: 0x1a,
    CARRAY: 0x1b,
    CVARRAY: 0x1c,
    SMFARRAY: 0x1d,
    LGFARRAY: 0x1e,
    SMVARRAY: 0x1f,
    LGVARRAY: 0x20,
    BOGUS_ARRAY: 0x21,
    C_CSTRING: 0x22,
    C_WSTRING: 0x25,
    CSTRING: 0x26,
    WSTRING: 0x29,
    ENCAPSULATED_UNION: 0x2a,
    NON_ENCAPSULATED_UNION: 0x2b,
    IP: 0x2f,
    AUTO_HANDLE: 0x33,
    POINTER: 0x36,
    ALIGNM2: 0x37,
    ALIGNM4: 0x38,
    ALIGNM8: 0x39,
    STRUCTPAD1: 0x3d,
    STRUCTPAD7: 0x43,
    STRING_SIZED: 0x44,
    NO_REPEAT: 0x46,
    FIXED_REPEAT: 0x47,
    VARIABLE_REPEAT: 0x48,
    FIXED_OFFSET: 0x49,
    VARIABLE_OFFSET: 0x4a,
    PP: 0x4b,
    EMBEDDED_COMPLEX: 0x4c,
    DEREFERENCE: 0x54,
    DIV_2: 0x55,
    MULT_2: 0x56,
    ADD_1: 0x57,
    SUB_1: 0x58,
    CALLBACK: 0x59,
    CONSTANT_IID: 0x5a,
    END: 0x5b,
    PAD: 0x5c,
    USER_MARSHAL: 0xb4,
    RANGE: 0xb7,
    INT3264: 0xb8,
    UINT3264: 0xb9,
});

/** Characters nothing here reads, for saying which one a format has. */
const UNREAD = Object.freeze({ BYTE_COUNT_POINTER: 0x2c, TRANSMIT_AS: 0x2d, REPRESENT_AS: 0x2e,
    HARD_STRUCT: 0xb1, TRANSMIT_AS_PTR: 0xb2, REPRESENT_AS_PTR: 0xb3, PIPE: 0xb5 });
/** @type {Map<number, string>} */
const NAMES = new Map(Object.entries({ ...FC, ...UNREAD }).map(([name, fc])=>[fc, `FC_${name}`]));

/** A pointer's attribute byte. */
export const POINTER = Object.freeze({
    ALLOCATE_ALL_NODES: 0x01,
    DONT_FREE: 0x02,
    ALLOCED_ON_STACK: 0x04,
    SIMPLE_POINTER: 0x08,
    DEREF: 0x10,
});

/** @type {Set<number>} */
export const POINTER_TYPES = new Set([FC.RP, FC.UP, FC.OP, FC.FP]);

/** A union's arms, the default's offset where the union has none. */
const NO_DEFAULT = 0xffff;

/** The most members, repeats and elements a description is read to, so damage cannot loop. */
const MOST_MEMBERS = 4096;

/**
 * @typedef {Object} BaseType
 * @property {number} memory  Bytes it takes in memory.
 * @property {number} wire    Bytes it takes in the buffer, and its alignment there.
 */

/** @param {number} memory @param {number} [wire] @returns {BaseType} */
const base = (memory, wire = memory)=>Object.freeze({ memory, wire });

/** The base types whose size in memory is the pointer's, four bytes in the buffer.
 * @type {Set<number>} */
const POINTER_SIZED = new Set([FC.INT3264, FC.UINT3264, FC.IGNORE]);

/** @type {Map<number, BaseType>} */
const BASE_TYPES = new Map([
    [FC.BYTE, base(1)], [FC.CHAR, base(1)], [FC.SMALL, base(1)], [FC.USMALL, base(1)],
    [FC.WCHAR, base(2)], [FC.SHORT, base(2)], [FC.USHORT, base(2)],
    [FC.LONG, base(4)], [FC.ULONG, base(4)], [FC.FLOAT, base(4)], [FC.ENUM32, base(4)],
    [FC.ERROR_STATUS_T, base(4)],
    // An enum16 is an int in memory and two bytes in the buffer.
    [FC.ENUM16, base(4, 2)],
    [FC.HYPER, base(8)], [FC.DOUBLE, base(8)],
]);

/**
 * A pointer in a flat structure or array.
 *
 * @typedef {Object} PointerEntry
 * @property {number} memory  Where the pointer is, from the start of what holds it.
 * @property {number} buffer  Where its ID is in the buffer, likewise.
 * @property {number} format  Its four-byte description.
 */

/**
 * A member of a complex structure or array element: a base type by its
 * character (`format` 0), or a value by its description.
 *
 * @typedef {{ at: number, fc: number, format: number }} Member
 */

/**
 * An array as its description says: `fixed` its elements where neither
 * `conformance` nor a header counts them, each of `conformance` and
 * `variance` the correlation's address or 0. Its elements are flat bytes with
 * the pointers `layout` names (0 for none), or `members` walked one by one.
 *
 * @typedef {{ alignment: number, elementSize: number, fixed: number, conformance: number,
 *     variance: number, layout: number, members: Member[] | null }} ArrayFormat
 */

/**
 * A structure as its description says: flat bytes with `pointers`, or
 * `members` walked one by one; `array` a trailing conformant array's
 * description, or 0, whose elements a flat one's `layout` covers too.
 *
 * @typedef {{ alignment: number, size: number, layout: number, members: Member[] | null,
 *     array: number }} StructFormat
 */

/**
 * @param {import('../common/guest.js').Guest} guest
 * @param {(what: string) => Error} unsupported  what a description this cannot read throws
 */
export function createFormats(guest, unsupported){
    const width = /** @type {4 | 8} */ (guest.pointerSize);
    const pointerSized = base(width, 4);

    /** @param {number} at */
    const unknownType = at=>{
        const fc = guest.u8(at);
        return unsupported(`format character ${NAMES.get(fc) ?? 'without a name'} (0x${
            fc.toString(16).padStart(2, '0')})`);
    };

    /** @param {number} fc @returns {BaseType | null} */
    const baseType = fc=>BASE_TYPES.get(fc) ?? (POINTER_SIZED.has(fc) ? pointerSized : null);

    /** A description an offset at `at` leads to, from where the offset is. @param {number} at */
    const follow = at=>at + guest.i16(at);

    /** @param {number} format */
    const pointeeOf = format=>((guest.u8(format + 1) & POINTER.SIMPLE_POINTER) !== 0
        ? format + 2 : follow(format + 2));

    /**
     * A pointer layout (FC_PP FC_PAD ... FC_END), as the pointers it names,
     * from the first element in range, in memory as in the buffer.
     *
     * @param {number} at  The FC_PP.
     * @param {number} count  Elements, for a variable repeat.
     * @returns {PointerEntry[]}
     */
    const pointerLayout = (at, count)=>{
        /** @type {PointerEntry[]} */
        const pointers = [];
        let cursor = at + 2;
        for (let guard = 0; guard < MOST_MEMBERS; guard++)
        {
            const kind = guest.u8(cursor);
            if (kind === FC.END)
            {
                return pointers;
            }
            if (kind === FC.NO_REPEAT)
            {
                pointers.push({ memory: guest.i16(cursor + 2), buffer: guest.i16(cursor + 4),
                    format: cursor + 6 });
                cursor += 10;
                continue;
            }
            if (kind !== FC.FIXED_REPEAT && kind !== FC.VARIABLE_REPEAT)
            {
                throw unknownType(cursor);
            }
            const fixed = kind === FC.FIXED_REPEAT;
            const iterations = fixed ? guest.u16(cursor + 2) : count;
            const header = fixed ? cursor + 4 : cursor + 2;
            const increment = guest.u16(header);
            const toArray = guest.i16(header + 2);
            const each = guest.u16(header + 4);
            for (let element = 0; element < iterations; element++)
            {
                for (let index = 0; index < each; index++)
                {
                    const entry = header + 6 + index * 8;
                    pointers.push({
                        memory: toArray + element * increment + guest.i16(entry),
                        buffer: toArray + element * increment + guest.i16(entry + 2),
                        format: entry + 4,
                    });
                }
            }
            cursor = header + 6 + each * 8;
        }
        throw new RpcException(RPC_STATUS.S_INTERNAL_ERROR, 'a pointer layout without an end');
    };

    /**
     * The members a complex description lists, each where memory has it, and
     * the bytes they come to. A structure's FC_POINTER takes its description
     * from `pointers`, the list after the members; an array's element has it
     * in place.
     *
     * @param {number} at @param {number} correlation  a correlation descriptor's bytes
     * @param {number} [pointers]
     * @returns {{ members: Member[], size: number }}
     */
    const membersOf = (at, correlation, pointers = 0)=>{
        /** @type {Member[]} */
        const members = [];
        let size = 0;
        let cursor = at;
        let described = pointers;
        for (let guard = 0; guard < MOST_MEMBERS; guard++)
        {
            const fc = guest.u8(cursor);
            const type = baseType(fc);
            if (type)
            {
                members.push({ at: size, fc, format: 0 });
                size += type.memory;
                cursor++;
            }
            else if (fc === FC.END)
            {
                return { members, size };
            }
            else if (fc === FC.PAD)
            {
                cursor++;
            }
            else if (fc === FC.POINTER)
            {
                members.push({ at: size, fc: guest.u8(described), format: described });
                described += 4;
                size += width;
                cursor++;
            }
            else if (POINTER_TYPES.has(fc))
            {
                members.push({ at: size, fc, format: cursor });
                size += width;
                cursor += 4;
            }
            else if (fc >= FC.ALIGNM2 && fc <= FC.ALIGNM8)
            {
                const to = 2 << (fc - FC.ALIGNM2);
                size = Math.ceil(size / to) * to;
                cursor++;
            }
            else if (fc >= FC.STRUCTPAD1 && fc <= FC.STRUCTPAD7)
            {
                size += fc - FC.STRUCTPAD1 + 1;
                cursor++;
            }
            else if (fc === FC.EMBEDDED_COMPLEX)
            {
                size += guest.u8(cursor + 1);
                const format = follow(cursor + 2);
                members.push({ at: size, fc: guest.u8(format), format });
                size += memorySize(format, correlation);
                cursor += 4;
            }
            else
            {
                throw unknownType(cursor);
            }
        }
        throw new RpcException(RPC_STATUS.S_INTERNAL_ERROR, 'a member list without an end');
    };

    /** The pointer layout at an address where a description may have one, or 0. @param {number} at */
    const layoutAt = at=>(guest.u8(at) === FC.PP ? at : 0);

    /** A complex array's correlation: absent where its descriptor is all ones. @param {number} at */
    const present = at=>(guest.u32(at) === 0xffffffff ? 0 : at);

    /**
     * @param {number} format @param {number} correlation  a correlation descriptor's bytes
     * @returns {ArrayFormat}
     */
    const arrayFormat = (format, correlation)=>{
        const fc = guest.u8(format);
        const alignment = guest.u8(format + 1) + 1;
        const first = format + 4;
        switch (fc)
        {
            case FC.SMFARRAY:
                return { alignment, elementSize: 1, fixed: guest.u16(format + 2), conformance: 0,
                    variance: 0, layout: layoutAt(first), members: null };
            case FC.LGFARRAY:
                return { alignment, elementSize: 1, fixed: guest.u32(format + 2), conformance: 0,
                    variance: 0, layout: layoutAt(format + 6), members: null };
            case FC.CARRAY:
                return { alignment, elementSize: guest.u16(format + 2), fixed: 0,
                    conformance: first, variance: 0, layout: layoutAt(first + correlation),
                    members: null };
            case FC.CVARRAY:
                return { alignment, elementSize: guest.u16(format + 2), fixed: 0,
                    conformance: first, variance: first + correlation,
                    layout: layoutAt(first + 2 * correlation), members: null };
            case FC.BOGUS_ARRAY: {
                const { members, size } = membersOf(first + 2 * correlation, correlation);
                return { alignment, elementSize: size, fixed: guest.u16(format + 2),
                    conformance: present(first), variance: present(first + correlation),
                    layout: 0, members };
            }
            default:
                throw unknownType(format);
        }
    };

    /** @param {number} format @param {number} correlation @returns {StructFormat} */
    const structFormat = (format, correlation)=>{
        const fc = guest.u8(format);
        const alignment = guest.u8(format + 1) + 1;
        const size = guest.u16(format + 2);
        switch (fc)
        {
            case FC.STRUCT:
                return { alignment, size, layout: 0, members: null, array: 0 };
            case FC.PSTRUCT:
                return { alignment, size, layout: layoutAt(format + 4), members: null, array: 0 };
            case FC.CSTRUCT:
            case FC.CPSTRUCT:
            case FC.CVSTRUCT:
                return { alignment, size, layout: layoutAt(format + 6), members: null,
                    array: follow(format + 4) };
            default:
                return { alignment, size, layout: 0,
                    members: membersOf(format + 8, correlation, follow(format + 6)).members,
                    array: guest.i16(format + 4) === 0 ? 0 : follow(format + 4) };
        }
    };

    /**
     * A union's arm for a discriminant: a base type's character, a
     * description, or neither for an arm that holds nothing; and the alignment
     * an [ms_union] gives every arm in the buffer.
     *
     * @param {number} arms  The size-and-arms description.
     * @param {number} value
     * @returns {{ fc: number, format: number, alignment: number } | null}
     */
    const unionArm = (arms, value)=>{
        const counted = guest.u16(arms + 2);
        const count = counted & 0x0fff;
        const alignment = (counted >> 12) + 1;
        let at = arms + 4;
        let index = 0;
        while (index < count && guest.u32(at) !== value >>> 0)
        {
            at += 6;
            index++;
        }
        const entry = index < count ? at + 4 : at;
        const offset = guest.u16(entry);
        if (index === count && offset === NO_DEFAULT)
        {
            throw new RpcException(RPC_STATUS.S_INVALID_TAG, `no arm for the tag ${value}`);
        }
        if (offset === 0)
        {
            return null;
        }
        if (offset >> 8 === 0x80)
        {
            return { fc: offset & 0xff, format: 0, alignment };
        }
        const format = follow(entry);
        return { fc: guest.u8(format), format, alignment };
    };

    /**
     * The bytes a value of this type takes in memory, where the format alone
     * says; 0 where it depends on the value.
     *
     * @param {number} format @param {number} correlation  a correlation descriptor's bytes
     * @returns {number}
     */
    const memorySize = (format, correlation)=>{
        const fc = guest.u8(format);
        const type = baseType(fc);
        if (type)
        {
            return type.memory;
        }
        if (POINTER_TYPES.has(fc) || fc === FC.IP)
        {
            return width;
        }
        switch (fc)
        {
            case FC.STRUCT:
            case FC.PSTRUCT:
            case FC.BOGUS_STRUCT:
            case FC.SMFARRAY:
                return guest.u16(format + 2);
            case FC.LGFARRAY:
                return guest.u32(format + 2);
            case FC.CSTRING:
                return guest.u16(format + 2);
            case FC.WSTRING:
                return guest.u16(format + 2) * 2;
            case FC.USER_MARSHAL:
                return guest.u16(format + 4);
            case FC.RANGE:
                return baseType(guest.u8(format + 1) & 0x0f)?.memory ?? 0;
            case FC.ENCAPSULATED_UNION:
                return (guest.u8(format + 1) >> 4) + guest.u16(format + 2);
            case FC.NON_ENCAPSULATED_UNION:
                return guest.u16(follow(format + 2 + correlation));
            default:
                return 0;
        }
    };

    return { baseType, pointeeOf, pointerLayout, arrayFormat, structFormat, unionArm, memorySize,
        follow, unknownType };
}

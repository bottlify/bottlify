/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The NDR engine: a type format string walked over guest memory, into and out
 * of an RPC buffer. A MIDL `-Os` stub calls it piece by piece, and the
 * interpreter of an `-Oicf` one (`interpreter.js`) a parameter at a time.
 *
 * A proxy or stub compiled in `-Os` mode is x86 code of its own that sizes,
 * marshals and unmarshals its arguments by calling rpcrt4 with a pointer into
 * the type format string it was compiled with; the simplest values (a long, an
 * HRESULT) it writes into the buffer itself. Everything here is what those
 * calls do, and it has to agree byte for byte with the code MIDL inlined,
 * because the two write the same buffer in turns:
 *
 * - Alignment is of the buffer pointer itself, as the inlined
 *   `(Buffer + 3) & ~3` does, so a buffer has to start eight-aligned for the
 *   sizing pass, which aligns the length, to have counted enough.
 * - A top-level reference pointer has no representation; a unique, object or
 *   full pointer is a four-byte referent ID, zero for NULL, followed by what it
 *   points at. A pointer embedded in a structure or an array is its ID in
 *   place, and what it points at follows the whole structure, in the order of
 *   the pointer layout, each pointee's own pointees after it.
 * - A conformant string is its maximum count, its offset (zero) and its actual
 *   count, each four bytes, then the characters with the terminator.
 * - A conformant array is its count first, then its elements; a conformant
 *   varying array its count, offset and length, then the elements in range.
 * - An interface pointer is a unique pointer to an MInterfacePointer: the
 *   conformance and the byte count of an OBJREF, then the OBJREF, which ole32
 *   makes and reads.
 *
 * The rules of ownership are NDR's. On the server an [in] value that can be
 * used where it lies in the buffer is not copied, and freeing it frees
 * nothing; everything else unmarshaled is allocated through the stub
 * descriptor's allocator and freed through its free routine. A proxy that
 * failed clears its [out] parameters, releasing only what its own unmarshal
 * made.
 *
 * The stub message, the descriptor and every pointer in memory are the
 * process's width; the buffer has none, so a process of either width reads
 * what one of the other wrote. What a 64-bit process cannot copy flat -
 * anything with a pointer in it - its MIDL describes member by member, and a
 * walk of members writes each in place and leaves what its pointers point at
 * until the whole of what holds them is written (`topmost`).
 *
 * What a format string says is read in `ndr-format.js`. A character this file
 * does not implement is said, through the divergence the host reports, and
 * fails the call with RPC_S_CANNOT_SUPPORT rather than walking on through
 * bytes it cannot read.
 */


import { wholeAddress } from '../common/pointers.js';
import { read, write } from '../../../system/layout.js';
import * as layouts from './layouts.js';
import { FC, POINTER, POINTER_TYPES, createFormats } from './ndr-format.js';
import { RPC_STATUS, RpcException } from './rpc-status.js';

/** A user-marshal type's flags, the high nibble of its second byte. */
const USER_MARSHAL_POINTER = 0xc0;

/**
 * What a user-marshal type's wire form starts with when its flags say it is a
 * pointer: the four bytes of "User", where a referent ID would stand.
 */
const USER_MARSHAL_MARKER = 0x72657355;

/** USER_MARSHAL_CB's signature, "USRC". */
const USER_MARSHAL_CB_SIGNATURE = 0x55535243;

/** USER_MARSHAL_CB_TYPE: which of the four routines the block is for. */
const USER_MARSHAL_CB_TYPE = Object.freeze({ BUFFER_SIZE: 0, MARSHALL: 1, UNMARSHALL: 2,
    FREE: 3 });

/** A correlation descriptor's kinds, the high nibble of its first byte. */
const CORRELATION = Object.freeze({
    NORMAL: 0x00,
    POINTER: 0x10,
    TOP_LEVEL: 0x20,
    CONSTANT: 0x40,
    TOP_LEVEL_MULTID: 0x80,
});

/** A correlation descriptor's bytes; a `/robust` procedure's carry two more of flags. */
export const CORRELATION_BYTES = 4;
export const ROBUST_CORRELATION_BYTES = 6;

/** Where a proxy is in its call, which its exception filter reads. */
export const PROXY_PHASE = Object.freeze({
    CALCSIZE: 0,
    GETBUFFER: 1,
    MARSHAL: 2,
    SENDRECEIVE: 3,
    UNMARSHAL: 4,
});

/** The first referent ID a message hands out; the next are four apart. */
const FIRST_REFERENT = 0x20000;

/** The longest string a marshal will look for the end of, in characters. */
const LONGEST_STRING = 1 << 20;

/**
 * One call as the engine sees it: the stub message, and the thread whose call
 * it is, for whatever the host has to run in the guest along the way.
 *
 * @typedef {Object} NdrCall
 * @property {number} message
 * @property {unknown} [thread]
 */

/**
 * @typedef {Object} NdrHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(call: NdrCall, bytes: number) => number | Promise<number>} allocate
 *           Through the stub descriptor's allocator; 0 when nothing fits.
 * @property {(call: NdrCall, address: number) => unknown} free
 * @property {(call: NdrCall, pointer: number, iid: Uint8Array) => Promise<Uint8Array>}
 *           marshalInterface  An OBJREF for the pointer, holding a reference
 *           of its own for the receiver. Throws an RpcException on failure.
 * @property {(call: NdrCall, objref: Uint8Array, iid: Uint8Array | null) => Promise<number>}
 *           unmarshalInterface  A pointer of this process holding one reference,
 *           for the interface the OBJREF carries when `iid` is null.
 * @property {(call: NdrCall, pointer: number) => unknown} releaseInterface
 * @property {(call: NdrCall, routine: number, args: number[]) => number | Promise<number>}
 *           [callRoutine]  A routine of the program's (or of a library's) called on the call's
 *           thread: a user-marshal type's four.
 * @property {number} interfaceBytes  The most an OBJREF takes.
 * @property {(detail: string) => void} [divergence]
 */

/** @param {number} value @param {number} to */
const align = (value, to)=>(to <= 1 ? value : Math.ceil(value / to) * to);

/**
 * @typedef {import('./ndr-format.js').PointerEntry} PointerEntry
 * @typedef {import('./ndr-format.js').BaseType} BaseType
 */

/**
 * @typedef {Object} MessageState
 * @property {number} nextReferent
 * @property {Map<number, number>} fullSized       Full pointers already counted.
 * @property {Map<number, number>} fullMarshalled  Full pointer to its ID.
 * @property {Map<number, number>} fullUnmarshalled  ID to the pointer made for it.
 * @property {Set<number>} fullFreed
 * @property {[number, number][]} inPlace  Buffer ranges values were left in.
 * @property {Set<number>} made      Blocks this call's unmarshal allocated.
 * @property {Set<number>} imported  Interfaces this call's unmarshal made.
 * @property {number} correlation    A correlation descriptor's bytes in this call's formats.
 * @property {{ memory: number, run: () => Promise<void> | void }[] | null} following
 *     What the pointers met so far point at, while what holds them is walked: each with
 *     the structure its counts are read from.
 */

/**
 * @param {NdrHost} host
 */
export function createNdr(host){
    const { guest } = host;
    const width = /** @type {4 | 8} */ (guest.pointerSize);
    const STUB_MESSAGE = layouts.STUB_MESSAGE.at(width);
    const STUB_DESC = layouts.STUB_DESC.at(width);
    const USER_MARSHAL_CB = layouts.USER_MARSHAL_CB.at(width);

    /** A field of the call's stub message. @param {NdrCall} call @param {string} name */
    const field = (call, name)=>Number(read(guest, call.message, STUB_MESSAGE, name));
    /** @param {NdrCall} call @param {string} name @param {number} value */
    const setField = (call, name, value)=>write(guest, call.message, STUB_MESSAGE, name, value);

    /** @type {Map<number, MessageState>} */
    const states = new Map();
    /** @param {number} message @returns {MessageState} */
    const stateOf = message=>{
        let found = states.get(message);
        if (!found)
        {
            found = {
                nextReferent: FIRST_REFERENT,
                fullSized: new Map(),
                fullMarshalled: new Map(),
                fullUnmarshalled: new Map(),
                fullFreed: new Set(),
                inPlace: [],
                made: new Set(),
                imported: new Set(),
                correlation: CORRELATION_BYTES,
                following: null,
            };
            states.set(message, found);
        }
        return found;
    };
    /** @param {NdrCall} call */
    const state = call=>stateOf(call.message);

    /** @param {string} what */
    const unsupported = what=>{
        host.divergence?.(`${what} is not implemented`);
        return new RpcException(RPC_STATUS.S_CANNOT_SUPPORT, `${what} is not implemented`);
    };
    const formats = createFormats(guest, unsupported);
    const { baseType, pointeeOf, pointerLayout, unknownType } = formats;

    /** @param {NdrCall} call */
    const isClient = call=>field(call, 'IS_CLIENT') !== 0;

    /**
     * Sizing: the length grows by padding to `to` and then by `bytes`.
     *
     * @param {NdrCall} call @param {number} to @param {number} bytes
     */
    const grow = (call, to, bytes)=>{
        const length = align(field(call, 'BUFFER_LENGTH'), to);
        setField(call, 'BUFFER_LENGTH', length + bytes);
    };

    /**
     * Marshaling: the buffer aligned, with the padding cleared, and `bytes`
     * of room taken. Answers where they start.
     *
     * @param {NdrCall} call @param {number} to @param {number} bytes
     */
    const put = (call, to, bytes)=>{
        const buffer = field(call, 'BUFFER');
        const at = align(buffer, to);
        const end = field(call, 'BUFFER_END');
        if (at + bytes > end)
        {
            throw new RpcException(RPC_STATUS.S_INTERNAL_ERROR,
                'the buffer is smaller than what is marshaled into it');
        }
        if (at > buffer)
        {
            guest.fill(buffer, 0, at - buffer);
        }
        setField(call, 'BUFFER', at + bytes);
        return at;
    };

    /**
     * Unmarshaling: the buffer aligned and `bytes` of it taken, which must be
     * there. Answers where they start.
     *
     * @param {NdrCall} call @param {number} to @param {number} bytes
     */
    const take = (call, to, bytes)=>{
        const at = align(field(call, 'BUFFER'), to);
        const end = field(call, 'BUFFER_END');
        if (bytes < 0 || at + bytes > end)
        {
            throw new RpcException(RPC_STATUS.X_BAD_STUB_DATA, 'the buffer ends early');
        }
        setField(call, 'BUFFER', at + bytes);
        return at;
    };

    /** @param {NdrCall} call @param {number} bytes */
    const allocate = async(call, bytes)=>{
        const at = wholeAddress(await host.allocate(call, Math.max(bytes, 1)));
        if (at === 0)
        {
            throw new RpcException(RPC_STATUS.S_OUT_OF_MEMORY);
        }
        state(call).made.add(at);
        return at;
    };

    /** @param {NdrCall} call @param {number} address */
    const leftInBuffer = (call, address)=>state(call).inPlace.some(([start, end])=>
        address >= start && address < end);

    /** @param {NdrCall} call @param {number} address */
    const release = async(call, address)=>{
        if (address === 0 || leftInBuffer(call, address))
        {
            return;
        }
        state(call).made.delete(address);
        await host.free(call, address);
    };

    /**
     * On the server, a value that is laid out in the buffer as it would be in
     * memory is used where it lies, unless the stub asked for a copy.
     *
     * @param {NdrCall} call @param {number} ppMemory @param {boolean} mustAlloc
     */
    const mayUseBuffer = (call, ppMemory, mustAlloc)=>!mustAlloc && !isClient(call)
        && guest.ptr(ppMemory) === 0;

    /** @param {NdrCall} call @param {number} start @param {number} bytes */
    const keepInPlace = (call, start, bytes)=>{
        state(call).inPlace.push([start, start + bytes]);
    };

    /**
     * Where a value the stub's memory is to hold goes: where the pointer
     * already points, or a fresh block, zeroed: what is read into it member by
     * member starts with nothing for a pointer or a routine to find.
     *
     * @param {NdrCall} call @param {number} ppMemory @param {boolean} mustAlloc
     * @param {number} bytes
     */
    const destination = async(call, ppMemory, mustAlloc, bytes)=>{
        const current = guest.ptr(ppMemory);
        if (current !== 0 && !mustAlloc)
        {
            return current;
        }
        const made = await allocate(call, bytes);
        guest.fill(made, 0, bytes);
        guest.setPtr(ppMemory, made);
        return made;
    };

    // --- correlation ------------------------------------------------------------

    /**
     * The value a correlation descriptor names: a count, a length, or the
     * address of an IID. Null for a top-level one the generated code set
     * itself, which is how `-Os` code passes them.
     *
     * @param {NdrCall} call @param {number} at  The descriptor.
     * @param {number} memory  What a normal correlation is relative to.
     * @returns {number | null}
     */
    const correlate = (call, at, memory)=>{
        const first = guest.u8(at);
        const operator = guest.u8(at + 1);
        const offset = guest.i16(at + 2);
        const kind = first & 0xf0;
        const type = first & 0x0f;
        if (kind === CORRELATION.CONSTANT)
        {
            return ((operator << 16) | guest.u16(at + 2)) >>> 0;
        }
        let base;
        if (kind === CORRELATION.TOP_LEVEL)
        {
            const top = field(call, 'STACK_TOP');
            if (top === 0)
            {
                return null;
            }
            base = top + offset;
        }
        else if (kind === CORRELATION.NORMAL)
        {
            base = memory + offset;
        }
        else if (kind === CORRELATION.POINTER)
        {
            base = field(call, 'MEMORY') + offset;
        }
        else
        {
            throw unsupported(`correlation kind 0x${kind.toString(16)}`);
        }
        if (operator === FC.DEREFERENCE)
        {
            base = guest.ptr(base);
        }
        let value = readCorrelation(base, type);
        switch (operator)
        {
            case 0:
            case FC.DEREFERENCE:
                break;
            case FC.DIV_2:
                value = Math.floor(value / 2);
                break;
            case FC.MULT_2:
                value *= 2;
                break;
            case FC.ADD_1:
                value += 1;
                break;
            case FC.SUB_1:
                value -= 1;
                break;
            default:
                throw unsupported(`correlation operator 0x${operator.toString(16)}`);
        }
        return value < 0 ? value >>> 0 : value;
    };

    /** @param {number} at @param {number} type */
    const readCorrelation = (at, type)=>{
        switch (type)
        {
            case FC.BYTE:
            case FC.USMALL:
            case FC.CHAR:
                return guest.u8(at);
            case FC.SMALL:
                return (guest.u8(at) << 24) >> 24;
            case FC.USHORT:
            case FC.WCHAR:
                return guest.u16(at);
            case FC.SHORT:
                return guest.i16(at);
            // A 64-bit process's iid_is: the REFIID itself.
            case FC.HYPER:
                return guest.u32(at) + guest.u32(at + 4) * 2 ** 32;
            default:
                return guest.u32(at);
        }
    };

    /** @param {NdrCall} call @param {number} at @param {number} memory */
    const conformance = (call, at, memory)=>
        correlate(call, at, memory) ?? field(call, 'MAX_COUNT');

    /**
     * A variance descriptor: the length the array has, and the element it
     * starts at, which for a top-level one the generated code set as well.
     *
     * @param {NdrCall} call @param {number} at @param {number} memory
     */
    const variance = (call, at, memory)=>{
        const length = correlate(call, at, memory);
        if (length !== null)
        {
            return { offset: 0, length };
        }
        return { offset: field(call, 'OFFSET'),
            length: field(call, 'ACTUAL_COUNT') };
    };

    // --- base types -------------------------------------------------------------

    /** @param {NdrCall} call @param {number} memory @param {number} fc */
    const marshallBase = (call, memory, fc)=>{
        const type = /** @type {BaseType} */ (baseType(fc));
        const at = put(call, type.wire, type.wire);
        if (fc === FC.IGNORE)
        {
            guest.fill(at, 0, type.wire);
            return;
        }
        if (fc === FC.ENUM16 && guest.u32(memory) > 0x7fff)
        {
            throw new RpcException(RPC_STATUS.X_ENUM_VALUE_OUT_OF_RANGE);
        }
        guest.copy(at, memory, type.wire);
    };

    /** @param {NdrCall} call @param {number} memory @param {number} fc */
    const unmarshallBase = (call, memory, fc)=>{
        const type = /** @type {BaseType} */ (baseType(fc));
        const at = take(call, type.wire, type.wire);
        switch (fc)
        {
            case FC.IGNORE:
                guest.setPtr(memory, 0);
                return;
            case FC.ENUM16:
                // Read first even where the widened int overlaps its two wire bytes.
                guest.set32(memory, guest.u16(at));
                return;
            case FC.INT3264:
            case FC.UINT3264: {
                const value = guest.u32(at);
                guest.set32(memory, value);
                if (width === 8)
                {
                    guest.set32(memory + 4, fc === FC.INT3264 && (value | 0) < 0 ? -1 : 0);
                }
                return;
            }
            default:
                guest.copy(memory, at, type.wire, true);
        }
    };

    /**
     * A ranged value ([range]): its base type's character, and whether what
     * memory holds is in range.
     *
     * @param {number} format
     */
    const rangeType = format=>guest.u8(format + 1) & 0x0f;
    /** @param {number} format @param {number} memory */
    const checkRange = (format, memory)=>{
        const fc = rangeType(format);
        const value = readCorrelation(memory, fc);
        const signedValue = fc === FC.LONG ? value | 0 : value;
        const low = fc === FC.ULONG ? guest.u32(format + 2) : guest.i32(format + 2);
        const high = fc === FC.ULONG ? guest.u32(format + 6) : guest.i32(format + 6);
        if (signedValue < low || signedValue > high)
        {
            throw new RpcException(RPC_STATUS.X_INVALID_BOUND, 'a value out of its range');
        }
    };

    // --- what follows what holds it ---------------------------------------------

    /** Runs `body` with counts read from the structure at `memory`.
     * @param {NdrCall} call @param {number} memory @param {() => Promise<void> | void} body */
    const within = async(call, memory, body)=>{
        const outer = field(call, 'MEMORY');
        setField(call, 'MEMORY', memory);
        await body();
        setField(call, 'MEMORY', outer);
    };

    /**
     * Walks a value that is no part of another one, and then, in the order
     * its pointers were met, what they point at: each of those is a value of
     * its own, whole with its own pointees before the next.
     *
     * @param {NdrCall} call @param {() => Promise<void> | void} walk
     */
    const topmost = async(call, walk)=>{
        const held = state(call);
        const outer = held.following;
        /** @type {NonNullable<MessageState['following']>} */
        const following = [];
        held.following = following;
        try
        {
            await walk();
        }
        finally
        {
            held.following = outer;
        }
        for (const { memory, run } of following)
        {
            await within(call, memory, run);
        }
    };

    /**
     * Leaves what a pointer points at until the value that holds it is done.
     *
     * @param {NdrCall} call @param {() => Promise<void> | void} run
     */
    const afterHolder = (call, run)=>{
        /** @type {NonNullable<MessageState['following']>} */ (state(call).following)
            .push({ memory: field(call, 'MEMORY'), run });
    };

    /** @param {NdrCall} call */
    const ignoresPointers = call=>field(call, 'IGNORE_EMBEDDED_POINTERS') !== 0;

    // --- arrays -----------------------------------------------------------------

    /**
     * An array's description with the counts its value in memory has.
     *
     * @param {NdrCall} call @param {number} format @param {number} memory
     */
    const countedArray = (call, format, memory)=>{
        const array = formats.arrayFormat(format, state(call).correlation);
        const count = array.conformance === 0 ? array.fixed
            : conformance(call, array.conformance, memory);
        const range = array.variance === 0 ? { offset: 0, length: count }
            : variance(call, array.variance, memory);
        return { ...array, count, ...range };
    };
    /** @typedef {ReturnType<typeof countedArray>} CountedArray */

    /** @param {NdrCall} call @param {number} format @param {number} memory */
    const arrayIn = (call, format, memory)=>{
        const array = countedArray(call, format, memory);
        if (array.offset + array.length > array.count)
        {
            throw new RpcException(RPC_STATUS.X_INVALID_BOUND);
        }
        return array;
    };

    /**
     * An array's counts from the buffer: the conformance, which stands before
     * all that holds the array, then - where `readRange` is called, at the
     * array itself - the range.
     *
     * @param {NdrCall} call @param {number} format @returns {CountedArray}
     */
    const takeConformance = (call, format)=>{
        const array = formats.arrayFormat(format, state(call).correlation);
        const count = array.conformance === 0 ? array.fixed : guest.u32(take(call, 4, 4));
        return { ...array, count, offset: 0, length: count };
    };
    /** @param {NdrCall} call @param {CountedArray} array */
    const readRange = (call, array)=>{
        if (array.variance === 0)
        {
            return;
        }
        const header = take(call, 4, 8);
        array.offset = guest.u32(header);
        array.length = guest.u32(header + 4);
        if (array.offset + array.length > array.count)
        {
            throw new RpcException(RPC_STATUS.X_INVALID_BOUND);
        }
    };

    /**
     * Each member of each element in range, and where memory has it.
     *
     * @param {CountedArray} array @param {number} memory
     * @param {(at: number, member: import('./ndr-format.js').Member) => Promise<void> | void} visit
     */
    const eachElement = async(array, memory, visit)=>{
        for (let index = array.offset; index < array.offset + array.length; index++)
        {
            for (const member of /** @type {import('./ndr-format.js').Member[]} */ (array.members))
            {
                await visit(memory + index * array.elementSize + member.at, member);
            }
        }
    };

    /** The bytes of the elements in range. @param {CountedArray} array */
    const spanOf = array=>array.length * array.elementSize;

    /** @param {NdrCall} call @param {CountedArray} array @param {number} memory */
    const sizeElements = async(call, array, memory)=>{
        if (array.variance !== 0)
        {
            grow(call, 4, 8);
        }
        if (array.members)
        {
            grow(call, array.alignment, 0);
            await eachElement(array, memory, (at, member)=>sizeMember(call, at, member));
            return;
        }
        grow(call, array.alignment, spanOf(array));
        if (array.layout !== 0)
        {
            const first = memory + array.offset * array.elementSize;
            await within(call, first, ()=>sizeEmbedded(call, first,
                pointerLayout(array.layout, array.length)));
        }
    };

    /** @param {NdrCall} call @param {CountedArray} array @param {number} memory */
    const marshallElements = async(call, array, memory)=>{
        if (array.variance !== 0)
        {
            const header = put(call, 4, 8);
            guest.set32(header, array.offset);
            guest.set32(header + 4, array.length);
        }
        if (array.members)
        {
            put(call, array.alignment, 0);
            await eachElement(array, memory, (at, member)=>marshallMember(call, at, member));
            return;
        }
        const first = memory + array.offset * array.elementSize;
        const copy = put(call, array.alignment, spanOf(array));
        guest.copy(copy, first, spanOf(array));
        if (array.layout !== 0)
        {
            await within(call, first, ()=>marshallEmbedded(call, first, copy,
                pointerLayout(array.layout, array.length)));
        }
    };

    /**
     * @param {NdrCall} call @param {CountedArray} array @param {number} memory
     * @param {boolean} mustAlloc
     */
    const readElements = async(call, array, memory, mustAlloc)=>{
        readRange(call, array);
        if (array.members)
        {
            take(call, array.alignment, 0);
            await eachElement(array, memory, (at, member)=>readMember(call, at, member, mustAlloc));
            return;
        }
        const first = memory + array.offset * array.elementSize;
        const copy = take(call, array.alignment, spanOf(array));
        guest.copy(first, copy, spanOf(array));
        if (array.layout !== 0)
        {
            await within(call, first, ()=>readEmbedded(call, first, copy,
                pointerLayout(array.layout, array.length), mustAlloc));
        }
    };

    /** @param {NdrCall} call @param {CountedArray} array @param {number} memory */
    const freeElements = async(call, array, memory)=>{
        if (array.members)
        {
            await eachElement(array, memory, (at, member)=>freeMember(call, at, member));
        }
        else if (array.layout !== 0)
        {
            await freeEmbedded(call, memory + array.offset * array.elementSize,
                pointerLayout(array.layout, array.length));
        }
    };

    // --- pointers ---------------------------------------------------------------

    /** @param {NdrCall} call */
    const referent = call=>{
        const held = state(call);
        const id = held.nextReferent;
        held.nextReferent += 4;
        return id;
    };

    /**
     * Counts a pointer and what it points at. `embedded` when its ID was
     * counted with what holds it.
     *
     * @param {NdrCall} call @param {number} value @param {number} format
     * @param {boolean} embedded
     */
    const sizePointer = async(call, value, format, embedded)=>{
        const type = guest.u8(format);
        if (type !== FC.RP && !embedded)
        {
            grow(call, 4, 4);
        }
        if (value === 0)
        {
            if (type === FC.RP)
            {
                throw new RpcException(RPC_STATUS.X_NULL_REF_POINTER,
                    `a null [ref] pointer sized at format 0x${format.toString(16)}`);
            }
            return;
        }
        if (type === FC.FP)
        {
            const sized = state(call).fullSized;
            if (sized.has(value))
            {
                return;
            }
            sized.set(value, 1);
        }
        await sizePointee(call, value, format);
    };

    /** @param {NdrCall} call @param {number} value @param {number} format */
    const sizePointee = async(call, value, format)=>{
        const deref = (guest.u8(format + 1) & POINTER.DEREF) !== 0;
        await bufferSize(call, deref ? guest.ptr(value) : value, pointeeOf(format));
    };

    /**
     * Writes a pointer's ID -- into the stream, or into `slot` for one held
     * in a structure -- and answers whether its pointee is to follow.
     *
     * @param {NdrCall} call @param {number} value @param {number} format
     * @param {number | null} slot
     */
    const pointerId = (call, value, format, slot)=>{
        const type = guest.u8(format);
        if (type === FC.RP)
        {
            if (value === 0)
            {
                throw new RpcException(RPC_STATUS.X_NULL_REF_POINTER,
                    `a null [ref] pointer marshalled at format 0x${format.toString(16)}`);
            }
            if (slot !== null)
            {
                guest.set32(slot, referent(call));
            }
            return true;
        }
        let id = 0;
        let follows = value !== 0;
        if (value !== 0 && type === FC.FP)
        {
            const known = state(call).fullMarshalled;
            const already = known.get(value);
            follows = already === undefined;
            id = already ?? referent(call);
            known.set(value, id);
        }
        else if (value !== 0)
        {
            id = referent(call);
        }
        guest.set32(slot ?? put(call, 4, 4), id);
        return follows;
    };

    /** @param {NdrCall} call @param {number} value @param {number} format */
    const marshallPointee = async(call, value, format)=>{
        const deref = (guest.u8(format + 1) & POINTER.DEREF) !== 0;
        await marshall(call, deref ? guest.ptr(value) : value, pointeeOf(format));
    };

    /**
     * Reads a pointer back: its ID from the stream (or `id` for one held in a
     * structure), then what it points at, into `slot`.
     *
     * @param {NdrCall} call @param {number} slot  Where the pointer lives.
     * @param {number} format @param {boolean} mustAlloc
     * @param {number | null} id
     */
    const unmarshallPointer = async(call, slot, format, mustAlloc, id)=>{
        const type = guest.u8(format);
        const attributes = guest.u8(format + 1);
        let referentId = id;
        if (type !== FC.RP && referentId === null)
        {
            referentId = guest.u32(take(call, 4, 4));
        }
        if (referentId === 0)
        {
            if (type === FC.RP)
            {
                throw new RpcException(RPC_STATUS.X_BAD_STUB_DATA,
                    'a reference pointer is null in the buffer');
            }
            guest.setPtr(slot, 0);
            return;
        }
        const full = type === FC.FP ? state(call).fullUnmarshalled : null;
        const seen = full?.get(referentId ?? 0);
        if (seen !== undefined)
        {
            guest.setPtr(slot, seen);
            return;
        }
        const pointee = pointeeOf(format);
        if ((attributes & POINTER.DEREF) !== 0)
        {
            let inner = guest.ptr(slot);
            if (inner === 0 || mustAlloc)
            {
                inner = await allocate(call, width);
                guest.setPtr(inner, 0);
                guest.setPtr(slot, inner);
            }
            await unmarshall(call, inner, pointee, mustAlloc);
        }
        else
        {
            await unmarshall(call, slot, pointee, mustAlloc);
        }
        full?.set(referentId ?? 0, guest.ptr(slot));
    };

    /**
     * Frees what a pointer points at, and the block it points into unless
     * the stub owns it, the buffer holds it, or the format says not to.
     *
     * @param {NdrCall} call @param {number} value @param {number} format
     */
    const freePointer = async(call, value, format)=>{
        if (value === 0)
        {
            return;
        }
        const attributes = guest.u8(format + 1);
        if (guest.u8(format) === FC.FP)
        {
            const freed = state(call).fullFreed;
            if (freed.has(value))
            {
                return;
            }
            freed.add(value);
        }
        const pointee = pointeeOf(format);
        const deref = (attributes & POINTER.DEREF) !== 0;
        await free(call, deref ? guest.ptr(value) : value, pointee);
        if (!deref && guest.u8(pointee) === FC.IP)
        {
            // The pointer is the interface, which has no block of its own.
            return;
        }
        if ((attributes & (POINTER.DONT_FREE | POINTER.ALLOCED_ON_STACK)) === 0)
        {
            await release(call, value);
        }
    };

    // --- what holds pointers ----------------------------------------------------

    /** @param {NdrCall} call @param {number} memory @param {PointerEntry[]} pointers */
    const sizeEmbedded = (call, memory, pointers)=>{
        if (ignoresPointers(call))
        {
            return;
        }
        for (const entry of pointers)
        {
            const value = guest.ptr(memory + entry.memory);
            afterHolder(call, ()=>sizePointer(call, value, entry.format, true));
        }
    };

    /**
     * The pointers a flat structure or array holds, written as IDs into its
     * copy in the buffer.
     *
     * @param {NdrCall} call @param {number} memory @param {number} copy
     * @param {PointerEntry[]} pointers
     */
    const marshallEmbedded = (call, memory, copy, pointers)=>{
        if (ignoresPointers(call))
        {
            return;
        }
        for (const entry of pointers)
        {
            const value = guest.ptr(memory + entry.memory);
            if (pointerId(call, value, entry.format, copy + entry.buffer))
            {
                afterHolder(call, ()=>marshallPointee(call, value, entry.format));
            }
        }
    };

    /**
     * The pointers of a flat structure or array whose copy is in memory
     * already: each slot holds the ID it crossed as until it is given a
     * pointer of this process.
     *
     * @param {NdrCall} call @param {number} memory @param {number} copy
     * @param {PointerEntry[]} pointers @param {boolean} mustAlloc
     */
    const readEmbedded = (call, memory, copy, pointers, mustAlloc)=>{
        for (const entry of pointers)
        {
            const slot = memory + entry.memory;
            const id = guest.u32(copy + entry.buffer);
            guest.setPtr(slot, 0);
            afterHolder(call, ()=>unmarshallPointer(call, slot, entry.format, mustAlloc, id));
        }
    };

    /** @param {NdrCall} call @param {number} memory @param {PointerEntry[]} pointers */
    const freeEmbedded = async(call, memory, pointers)=>{
        for (const entry of pointers)
        {
            await freePointer(call, guest.ptr(memory + entry.memory), entry.format);
        }
    };

    /**
     * One member of what is walked member by member: a pointer as its ID, an
     * interface or a user-marshal pointer likewise, its referent after the
     * holder; anything else in its place.
     *
     * @typedef {import('./ndr-format.js').Member} Member
     */

    /** @param {NdrCall} call @param {number} at @param {Member} member */
    const sizeMember = async(call, at, { fc, format })=>{
        const type = baseType(fc);
        if (type)
        {
            grow(call, type.wire, type.wire);
        }
        else if (POINTER_TYPES.has(fc))
        {
            grow(call, 4, 4);
            sizeEmbedded(call, at, [{ memory: 0, buffer: 0, format }]);
        }
        else if (fc === FC.IP)
        {
            grow(call, 4, 4);
            if (guest.ptr(at) !== 0)
            {
                afterHolder(call, ()=>grow(call, 4, 8 + host.interfaceBytes));
            }
        }
        else if (fc === FC.USER_MARSHAL && userType(call, format).pointer)
        {
            grow(call, 4, 4);
            afterHolder(call, ()=>sizeUser(call, at, format));
        }
        else
        {
            await sizeValue(call, at, format);
        }
    };

    /** @param {NdrCall} call @param {number} at @param {Member} member */
    const marshallMember = async(call, at, { fc, format })=>{
        if (baseType(fc))
        {
            marshallBase(call, at, fc);
        }
        else if (POINTER_TYPES.has(fc))
        {
            const slot = put(call, 4, 4);
            guest.set32(slot, 0);
            marshallEmbedded(call, at, slot, [{ memory: 0, buffer: 0, format }]);
        }
        else if (fc === FC.IP)
        {
            const value = guest.ptr(at);
            guest.set32(put(call, 4, 4), value === 0 ? 0 : referent(call));
            if (value !== 0)
            {
                afterHolder(call, ()=>marshallInterface(call, value, format));
            }
        }
        else if (fc === FC.USER_MARSHAL && userType(call, format).pointer)
        {
            guest.set32(put(call, 4, 4), USER_MARSHAL_MARKER);
            afterHolder(call, ()=>marshallUser(call, at, format));
        }
        else
        {
            await marshallValue(call, at, format);
        }
    };

    /**
     * @param {NdrCall} call @param {number} at @param {Member} member
     * @param {boolean} mustAlloc
     */
    const readMember = async(call, at, { fc, format }, mustAlloc)=>{
        if (baseType(fc))
        {
            unmarshallBase(call, at, fc);
        }
        else if (POINTER_TYPES.has(fc))
        {
            readEmbedded(call, at, take(call, 4, 4), [{ memory: 0, buffer: 0, format }],
                mustAlloc);
        }
        else if (fc === FC.IP)
        {
            const id = guest.u32(take(call, 4, 4));
            guest.setPtr(at, 0);
            if (id !== 0)
            {
                afterHolder(call, ()=>unmarshallInterface(call, at));
            }
        }
        else if (fc === FC.USER_MARSHAL && userType(call, format).pointer)
        {
            take(call, 4, 4);
            afterHolder(call, ()=>readUser(call, at, format));
        }
        else
        {
            await readValue(call, at, format, mustAlloc);
        }
    };

    /** @param {NdrCall} call @param {number} at @param {Member} member */
    const freeMember = async(call, at, { fc, format })=>{
        if (POINTER_TYPES.has(fc))
        {
            await freePointer(call, guest.ptr(at), format);
        }
        else if (fc === FC.IP)
        {
            await free(call, guest.ptr(at), format);
        }
        else if (format !== 0)
        {
            await free(call, at, format);
        }
    };

    // --- strings ----------------------------------------------------------------

    /** @param {number} format */
    const charSize = format=>{
        const fc = guest.u8(format);
        return fc === FC.C_WSTRING || fc === FC.WSTRING ? 2 : 1;
    };

    /**
     * Characters up to and including the terminator; a string at the end of
     * what the program allocated is not read past, and one whose memory or
     * longest length ends first has no end.
     *
     * @param {number} memory @param {number} unit
     */
    const stringLength = (memory, unit)=>{
        let length = LONGEST_STRING;
        try
        {
            length = (unit === 2 ? guest.wstr(memory, LONGEST_STRING * 2)
                : guest.cstr(memory, LONGEST_STRING)).length;
        }
        catch (e){
            if (/** @type {{ code?: unknown }} */ (e)?.code !== 'GUEST_ACCESS')
            {
                throw e;
            }
        }
        if (length >= LONGEST_STRING)
        {
            throw new RpcException(RPC_STATUS.X_BAD_STUB_DATA, 'a string without an end');
        }
        return length + 1;
    };

    /**
     * A sized string's maximum count, or its length when it is not sized.
     *
     * @param {NdrCall} call @param {number} format @param {number} length
     */
    const stringMaximum = (call, format, length)=>{
        if (guest.u8(format + 1) !== FC.STRING_SIZED)
        {
            return length;
        }
        const maximum = conformance(call, format + 2, field(call, 'MEMORY'));
        if (length > maximum)
        {
            throw new RpcException(RPC_STATUS.X_INVALID_BOUND);
        }
        return maximum;
    };

    /**
     * A string's characters from the buffer, its length read before them.
     *
     * @param {NdrCall} call @param {number} unit @param {number} maximum
     * @returns {{ at: number, bytes: number }}
     */
    const takeString = (call, unit, maximum)=>{
        const header = take(call, 4, 8);
        const length = guest.u32(header + 4);
        if (guest.u32(header) !== 0 || length > maximum || length === 0)
        {
            throw new RpcException(RPC_STATUS.X_INVALID_BOUND);
        }
        const at = take(call, 1, length * unit);
        const last = at + (length - 1) * unit;
        if ((unit === 2 ? guest.u16(last) : guest.u8(last)) !== 0)
        {
            throw new RpcException(RPC_STATUS.X_BAD_STUB_DATA, 'a string without its terminator');
        }
        return { at, bytes: length * unit };
    };

    /** The terminated string at `memory`, no longer than `maximum`, its length before it.
     * @param {NdrCall} call @param {number} memory @param {number} length @param {number} unit */
    const marshallText = (call, memory, length, unit)=>{
        const header = put(call, 4, 8);
        guest.set32(header, 0);
        guest.set32(header + 4, length);
        guest.copy(put(call, 1, length * unit), memory, length * unit);
    };

    /** A string in an array of a size the format gives. @param {number} format @param {number} memory */
    const fixedStringLength = (format, memory)=>{
        const length = stringLength(memory, charSize(format));
        if (length > guest.u16(format + 2))
        {
            throw new RpcException(RPC_STATUS.X_INVALID_BOUND);
        }
        return length;
    };

    // --- interface pointers ----------------------------------------------------

    /**
     * The IID an FC_IP names: in the format, or in memory a correlation
     * points at.
     *
     * @param {NdrCall} call @param {number} format
     */
    const interfaceId = (call, format)=>{
        if (guest.u8(format + 1) === FC.CONSTANT_IID)
        {
            return guest.snapshot(format + 2, 16);
        }
        const at = conformance(call, format + 2, field(call, 'MEMORY'));
        if (at === 0)
        {
            throw new RpcException(RPC_STATUS.X_NULL_REF_POINTER,
                `iid_is names no IID: format 0x${format.toString(16)}, correlation 0x${
                    guest.u32(format + 2).toString(16)}`);
        }
        return guest.snapshot(at, 16);
    };

    /**
     * An MInterfacePointer: the conformance and the byte count of an OBJREF,
     * and the OBJREF ole32 makes for the pointer.
     *
     * @param {NdrCall} call @param {number} value @param {number} format
     */
    const marshallInterface = async(call, value, format)=>{
        const objref = await host.marshalInterface(call, value, interfaceId(call, format));
        const header = put(call, 4, 8);
        guest.set32(header, objref.length);
        guest.set32(header + 4, objref.length);
        guest.setBytes(put(call, 1, objref.length), objref);
    };

    /** @param {NdrCall} call @param {number} slot  Where the pointer goes. */
    const unmarshallInterface = async(call, slot)=>{
        const header = take(call, 4, 8);
        const bytes = guest.u32(header + 4);
        if (guest.u32(header) !== bytes)
        {
            throw new RpcException(RPC_STATUS.X_BAD_STUB_DATA,
                'an interface pointer whose two counts differ');
        }
        const objref = guest.snapshot(take(call, 1, bytes), bytes);
        // No IID: the one the OBJREF carries, as NdrInterfacePointerUnmarshall
        // passes IID_NULL. An iid_is correlation is set by the generated
        // code only for sizing and marshalling, and reads nothing here.
        const pointer = wholeAddress(await host.unmarshalInterface(call, objref, null));
        if (pointer !== 0)
        {
            state(call).imported.add(pointer);
        }
        guest.setPtr(slot, pointer);
    };

    // --- user-marshal types ---------------------------------------------------

    /**
     * A user-marshal type (FC_USER_MARSHAL): the flags and alignment, the
     * index of its routines in the stub descriptor's aUserMarshalQuadruple,
     * and its size in memory. Its wire form is the routines' own.
     *
     * @param {NdrCall} call @param {number} format
     */
    const userType = (call, format)=>{
        const flags = guest.u8(format + 1);
        const table = guest.ptr(field(call, 'STUB_DESC') + STUB_DESC.USER_MARSHAL_QUADRUPLES);
        if (table === 0 || !host.callRoutine)
        {
            throw unsupported('a user-marshal type with no routines to call');
        }
        const at = table + guest.u16(format + 2) * 4 * width;
        return {
            pointer: (flags & USER_MARSHAL_POINTER) !== 0,
            alignment: (flags & 0x0f) + 1,
            memoryBytes: guest.u16(format + 4),
            routines: [0, 1, 2, 3].map(index=>guest.ptr(at + index * width)),
        };
    };

    /**
     * Calls one of a user-marshal type's routines with the USER_MARSHAL_CB
     * its first argument points at: the marshaling context (the stub message's
     * destination context) with the data representation, the stub message,
     * which routine it is, and the type's format and its transmitted type's.
     *
     * @param {NdrCall} call @param {number} format @param {number} kind
     * @param {number} routine @param {number[]} rest  the arguments past the first
     */
    const callUser = async(call, format, kind, routine, rest)=>{
        const block = await allocate(call, USER_MARSHAL_CB.SIZE);
        const fields = {
            FLAGS: (field(call, 'DEST_CONTEXT') & 0xffff)
                | layouts.NDR_LOCAL_DATA_REPRESENTATION << 16,
            STUB_MESSAGE: call.message, RESERVE: 0, SIGNATURE: USER_MARSHAL_CB_SIGNATURE,
            TYPE: kind, FORMAT: format, TYPE_FORMAT: formats.follow(format + 8),
        };
        for (const [name, value] of Object.entries(fields))
        {
            write(guest, block, USER_MARSHAL_CB, name, value);
        }
        try
        {
            return (await /** @type {NonNullable<NdrHost['callRoutine']>} */ (host.callRoutine)(
                call, routine, [block, ...rest])) >>> 0;
        }
        finally
        {
            await release(call, block);
        }
    };

    /**
     * A user-marshal routine's answer of where it stopped in the buffer, held
     * to the buffer it was given. The answer is its low dword: how far past
     * `from` it is says the rest.
     *
     * @param {NdrCall} call @param {number} from @param {number} low
     */
    const userBufferEnd = (call, from, low)=>{
        const to = from + ((low - from % 2 ** 32) >>> 0);
        if (to > field(call, 'BUFFER_END'))
        {
            throw new RpcException(RPC_STATUS.X_BAD_STUB_DATA,
                'a user-marshal routine went past the buffer');
        }
        setField(call, 'BUFFER', to);
    };

    /** @param {NdrCall} call @param {number} memory @param {number} format */
    const sizeUser = async(call, memory, format)=>{
        const user = userType(call, format);
        grow(call, user.alignment, 0);
        setField(call, 'BUFFER_LENGTH', await callUser(call, format,
            USER_MARSHAL_CB_TYPE.BUFFER_SIZE, user.routines[0],
            [field(call, 'BUFFER_LENGTH'), memory]));
    };
    /** @param {NdrCall} call @param {number} memory @param {number} format */
    const marshallUser = async(call, memory, format)=>{
        const user = userType(call, format);
        const from = put(call, user.alignment, 0);
        userBufferEnd(call, from, await callUser(call, format,
            USER_MARSHAL_CB_TYPE.MARSHALL, user.routines[1], [from, memory]));
    };
    /** @param {NdrCall} call @param {number} memory @param {number} format */
    const readUser = async(call, memory, format)=>{
        const user = userType(call, format);
        const from = take(call, user.alignment, 0);
        userBufferEnd(call, from, await callUser(call, format,
            USER_MARSHAL_CB_TYPE.UNMARSHALL, user.routines[2], [from, memory]));
    };

    // --- unions -----------------------------------------------------------------

    /**
     * A union's discriminant type, its value where memory says it, and where
     * its arm is: an encapsulated one holds both, any other's discriminant is
     * a correlation, sent before the arm.
     *
     * @param {NdrCall} call @param {number} format @param {number} memory
     */
    const unionAt = (call, format, memory)=>{
        const detail = guest.u8(format + 1);
        const encapsulated = guest.u8(format) === FC.ENCAPSULATED_UNION;
        const tag = encapsulated ? detail & 0x0f : detail;
        return {
            encapsulated,
            tag,
            arms: encapsulated ? format + 2 : formats.follow(format + 2 + state(call).correlation),
            arm: encapsulated ? memory + (detail >> 4) : memory,
            value: ()=>(encapsulated ? readCorrelation(memory, tag)
                : conformance(call, format + 2, memory)) >>> 0,
        };
    };

    // --- the four passes --------------------------------------------------------
    //
    // Each has a walk of a value in its place (`sizeValue` and the rest),
    // which a structure's member goes through too, and an entry for a value
    // that is a parameter or a pointee, whose `memory` is the pointer itself
    // for a pointer and an interface.

    /**
     * @param {NdrCall} call @param {number} memory @param {number} format
     * @returns {Promise<void>}
     */
    const sizeValue = async(call, memory, format)=>{
        const fc = guest.u8(format);
        const type = baseType(fc === FC.RANGE ? rangeType(format) : fc);
        if (type)
        {
            grow(call, type.wire, type.wire);
            return;
        }
        switch (fc)
        {
            case FC.STRUCT:
            case FC.PSTRUCT:
            case FC.CSTRUCT:
            case FC.CPSTRUCT:
            case FC.CVSTRUCT:
            case FC.BOGUS_STRUCT:
                await within(call, memory, async()=>{
                    const shape = formats.structFormat(format, state(call).correlation);
                    const array = shape.array === 0 ? null
                        : arrayIn(call, shape.array, memory + shape.size);
                    if (array && array.conformance !== 0)
                    {
                        grow(call, 4, 4);
                    }
                    grow(call, shape.alignment, shape.members ? 0 : shape.size);
                    for (const member of shape.members ?? [])
                    {
                        await sizeMember(call, memory + member.at, member);
                    }
                    if (array)
                    {
                        await sizeElements(call, array, memory + shape.size);
                    }
                    if (shape.layout !== 0)
                    {
                        sizeEmbedded(call, memory, pointerLayout(shape.layout, array?.length ?? 0));
                    }
                });
                return;
            case FC.C_CSTRING:
            case FC.C_WSTRING: {
                const unit = charSize(format);
                const length = stringLength(memory, unit);
                stringMaximum(call, format, length);
                grow(call, 4, 12);
                grow(call, 1, length * unit);
                return;
            }
            case FC.CSTRING:
            case FC.WSTRING:
                grow(call, 4, 8);
                grow(call, 1, fixedStringLength(format, memory) * charSize(format));
                return;
            case FC.CARRAY:
            case FC.CVARRAY:
            case FC.SMFARRAY:
            case FC.LGFARRAY:
            case FC.BOGUS_ARRAY: {
                const array = arrayIn(call, format, memory);
                if (array.conformance !== 0)
                {
                    grow(call, 4, 4);
                }
                await sizeElements(call, array, memory);
                return;
            }
            case FC.ENCAPSULATED_UNION:
            case FC.NON_ENCAPSULATED_UNION: {
                const union = unionAt(call, format, memory);
                await sizeMember(call, memory, { at: 0, fc: union.tag, format: 0 });
                const arm = formats.unionArm(union.arms, union.value());
                if (arm)
                {
                    grow(call, arm.alignment, 0);
                    await sizeMember(call, union.arm, { at: 0, ...arm });
                }
                return;
            }
            case FC.USER_MARSHAL:
                await sizeUser(call, memory, format);
                return;
            default:
                throw unknownType(format);
        }
    };

    /**
     * Counts what `memory` holds, as `format` describes it, onto the stub
     * message's buffer length.
     *
     * @param {NdrCall} call @param {number} memory @param {number} format
     * @returns {Promise<void>}
     */
    const bufferSize = async(call, memory, format)=>{
        const fc = guest.u8(format);
        if (POINTER_TYPES.has(fc))
        {
            await sizePointer(call, memory, format, false);
            return;
        }
        if (fc === FC.IP)
        {
            grow(call, 4, 4);
            if (memory !== 0)
            {
                grow(call, 4, 8 + host.interfaceBytes);
            }
            return;
        }
        if (fc === FC.USER_MARSHAL && userType(call, format).pointer)
        {
            grow(call, 4, 4);
        }
        await topmost(call, ()=>sizeValue(call, memory, format));
    };

    /**
     * @param {NdrCall} call @param {number} memory @param {number} format
     * @returns {Promise<void>}
     */
    const marshallValue = async(call, memory, format)=>{
        const fc = guest.u8(format);
        if (baseType(fc))
        {
            marshallBase(call, memory, fc);
            return;
        }
        switch (fc)
        {
            case FC.RANGE:
                marshallBase(call, memory, rangeType(format));
                return;
            case FC.STRUCT:
            case FC.PSTRUCT:
            case FC.CSTRUCT:
            case FC.CPSTRUCT:
            case FC.CVSTRUCT:
            case FC.BOGUS_STRUCT:
                await within(call, memory, async()=>{
                    const shape = formats.structFormat(format, state(call).correlation);
                    const array = shape.array === 0 ? null
                        : arrayIn(call, shape.array, memory + shape.size);
                    if (array && array.conformance !== 0)
                    {
                        guest.set32(put(call, 4, 4), array.count);
                    }
                    const copy = put(call, shape.alignment, shape.members ? 0 : shape.size);
                    if (!shape.members)
                    {
                        guest.copy(copy, memory, shape.size);
                    }
                    for (const member of shape.members ?? [])
                    {
                        await marshallMember(call, memory + member.at, member);
                    }
                    if (array)
                    {
                        await marshallElements(call, array, memory + shape.size);
                    }
                    if (shape.layout !== 0)
                    {
                        marshallEmbedded(call, memory, copy,
                            pointerLayout(shape.layout, array?.length ?? 0));
                    }
                });
                return;
            case FC.C_CSTRING:
            case FC.C_WSTRING: {
                const unit = charSize(format);
                const length = stringLength(memory, unit);
                guest.set32(put(call, 4, 4), stringMaximum(call, format, length));
                marshallText(call, memory, length, unit);
                return;
            }
            case FC.CSTRING:
            case FC.WSTRING:
                marshallText(call, memory, fixedStringLength(format, memory), charSize(format));
                return;
            case FC.CARRAY:
            case FC.CVARRAY:
            case FC.SMFARRAY:
            case FC.LGFARRAY:
            case FC.BOGUS_ARRAY: {
                const array = arrayIn(call, format, memory);
                if (array.conformance !== 0)
                {
                    guest.set32(put(call, 4, 4), array.count);
                }
                await marshallElements(call, array, memory);
                return;
            }
            case FC.ENCAPSULATED_UNION:
            case FC.NON_ENCAPSULATED_UNION: {
                const union = unionAt(call, format, memory);
                const value = union.value();
                const { wire } = /** @type {BaseType} */ (baseType(union.tag));
                const at = put(call, wire, wire);
                if (wire === 1)
                {
                    guest.set8(at, value);
                }
                else if (wire === 2)
                {
                    guest.set16(at, value);
                }
                else
                {
                    guest.set32(at, value);
                }
                const arm = formats.unionArm(union.arms, value);
                if (arm)
                {
                    put(call, arm.alignment, 0);
                    await marshallMember(call, union.arm, { at: 0, ...arm });
                }
                return;
            }
            case FC.USER_MARSHAL:
                await marshallUser(call, memory, format);
                return;
            default:
                throw unknownType(format);
        }
    };

    /**
     * Writes what `memory` holds into the buffer.
     *
     * @param {NdrCall} call @param {number} memory @param {number} format
     * @returns {Promise<void>}
     */
    const marshall = async(call, memory, format)=>{
        const fc = guest.u8(format);
        if (POINTER_TYPES.has(fc))
        {
            if (pointerId(call, memory, format, null))
            {
                await marshallPointee(call, memory, format);
            }
            return;
        }
        if (fc === FC.IP)
        {
            guest.set32(put(call, 4, 4), memory === 0 ? 0 : referent(call));
            if (memory !== 0)
            {
                await marshallInterface(call, memory, format);
            }
            return;
        }
        if (fc === FC.USER_MARSHAL && userType(call, format).pointer)
        {
            guest.set32(put(call, 4, 4), USER_MARSHAL_MARKER);
        }
        await topmost(call, ()=>marshallValue(call, memory, format));
    };

    /**
     * Reads a value out of the buffer into the memory that holds it. A
     * trailing array is given room by whoever gave `memory`.
     *
     * @param {NdrCall} call @param {number} memory @param {number} format
     * @param {boolean} mustAlloc
     * @returns {Promise<void>}
     */
    const readValue = async(call, memory, format, mustAlloc)=>{
        const fc = guest.u8(format);
        if (baseType(fc))
        {
            unmarshallBase(call, memory, fc);
            return;
        }
        switch (fc)
        {
            case FC.RANGE:
                unmarshallBase(call, memory, rangeType(format));
                checkRange(format, memory);
                return;
            case FC.STRUCT:
            case FC.PSTRUCT:
            case FC.CSTRUCT:
            case FC.CPSTRUCT:
            case FC.CVSTRUCT:
            case FC.BOGUS_STRUCT:
                await within(call, memory, async()=>{
                    const shape = formats.structFormat(format, state(call).correlation);
                    const array = shape.array === 0 ? null : takeConformance(call, shape.array);
                    const copy = take(call, shape.alignment, shape.members ? 0 : shape.size);
                    if (!shape.members)
                    {
                        guest.copy(memory, copy, shape.size);
                    }
                    for (const member of shape.members ?? [])
                    {
                        await readMember(call, memory + member.at, member, mustAlloc);
                    }
                    if (array)
                    {
                        await readElements(call, array, memory + shape.size, mustAlloc);
                    }
                    if (shape.layout !== 0)
                    {
                        readEmbedded(call, memory, copy,
                            pointerLayout(shape.layout, array?.length ?? 0), mustAlloc);
                    }
                });
                return;
            case FC.CSTRING:
            case FC.WSTRING: {
                const { at, bytes } = takeString(call, charSize(format), guest.u16(format + 2));
                guest.copy(memory, at, bytes);
                return;
            }
            case FC.SMFARRAY:
            case FC.LGFARRAY:
            case FC.BOGUS_ARRAY:
                await readElements(call, takeConformance(call, format), memory, mustAlloc);
                return;
            case FC.ENCAPSULATED_UNION:
            case FC.NON_ENCAPSULATED_UNION: {
                const union = unionAt(call, format, memory);
                const { wire } = /** @type {BaseType} */ (baseType(union.tag));
                const at = take(call, wire, wire);
                const value = readCorrelation(at, wire === 1 ? FC.BYTE : wire === 2 ? FC.USHORT
                    : FC.ULONG);
                if (union.encapsulated)
                {
                    guest.copy(memory, at, wire);
                }
                const arm = formats.unionArm(union.arms, value);
                if (arm)
                {
                    take(call, arm.alignment, 0);
                    await readMember(call, union.arm, { at: 0, ...arm }, mustAlloc);
                }
                return;
            }
            case FC.USER_MARSHAL:
                await readUser(call, memory, format);
                return;
            default:
                throw unknownType(format);
        }
    };

    /** The elements of the conformant array whose count is next in the buffer.
     * @param {NdrCall} call */
    const countAhead = call=>{
        const buffer = field(call, 'BUFFER');
        const count = guest.u32(take(call, 4, 4));
        setField(call, 'BUFFER', buffer);
        return count;
    };

    /**
     * The room a value takes in memory: its format's, and for one that ends
     * in a conformant array, or is one, the elements the buffer says.
     *
     * @param {NdrCall} call @param {number} format
     */
    const roomFor = (call, format)=>{
        const { correlation } = state(call);
        const fc = guest.u8(format);
        if (fc === FC.CARRAY || fc === FC.CVARRAY || fc === FC.BOGUS_ARRAY)
        {
            const array = formats.arrayFormat(format, correlation);
            return (array.conformance === 0 ? array.fixed : countAhead(call)) * array.elementSize;
        }
        if (fc === FC.CSTRUCT || fc === FC.CPSTRUCT || fc === FC.CVSTRUCT
            || fc === FC.BOGUS_STRUCT)
        {
            const shape = formats.structFormat(format, correlation);
            const array = shape.array === 0 ? null
                : formats.arrayFormat(shape.array, correlation);
            return shape.size + (array && array.conformance !== 0
                ? countAhead(call) * array.elementSize : 0);
        }
        return formats.memorySize(format, correlation);
    };

    /**
     * A value that is the same bytes in the buffer as in memory, which may be
     * used where it lies: its alignment and bytes there, and whether a count
     * stands before it; null for any other.
     *
     * @param {NdrCall} call @param {number} format
     */
    const placeInBuffer = (call, format)=>{
        const fc = guest.u8(format);
        const type = baseType(fc);
        if (type)
        {
            return type.memory === type.wire
                ? { to: type.wire, bytes: type.wire, counted: false } : null;
        }
        if (fc === FC.STRUCT)
        {
            return { to: guest.u8(format + 1) + 1, bytes: guest.u16(format + 2), counted: false };
        }
        if (fc === FC.CARRAY || fc === FC.SMFARRAY || fc === FC.LGFARRAY)
        {
            const array = formats.arrayFormat(format, state(call).correlation);
            const count = array.conformance === 0 ? array.fixed : countAhead(call);
            return array.layout !== 0 ? null : { to: array.alignment,
                bytes: count * array.elementSize, counted: array.conformance !== 0 };
        }
        return null;
    };

    /**
     * Reads a value out of the buffer into `*ppMemory`: where it already
     * points, or somewhere new that the pointer is then set to.
     *
     * @param {NdrCall} call @param {number} ppMemory @param {number} format
     * @param {boolean} mustAlloc
     * @returns {Promise<void>}
     */
    const unmarshall = async(call, ppMemory, format, mustAlloc)=>{
        const fc = guest.u8(format);
        if (POINTER_TYPES.has(fc))
        {
            await unmarshallPointer(call, ppMemory, format, mustAlloc, null);
            return;
        }
        if (fc === FC.IP)
        {
            const id = guest.u32(take(call, 4, 4));
            guest.setPtr(ppMemory, 0);
            if (id !== 0)
            {
                await unmarshallInterface(call, ppMemory);
            }
            return;
        }
        const inPlace = mayUseBuffer(call, ppMemory, mustAlloc);
        if (fc === FC.C_CSTRING || fc === FC.C_WSTRING)
        {
            const unit = charSize(format);
            const maximum = guest.u32(take(call, 4, 4));
            const { at, bytes } = takeString(call, unit, maximum);
            if (inPlace)
            {
                keepInPlace(call, at, bytes);
                guest.setPtr(ppMemory, at);
                return;
            }
            guest.copy(await destination(call, ppMemory, mustAlloc, maximum * unit), at, bytes);
            return;
        }
        const lies = inPlace ? placeInBuffer(call, format) : null;
        if (lies)
        {
            if (lies.counted)
            {
                take(call, 4, 4);
            }
            const at = take(call, lies.to, lies.bytes);
            keepInPlace(call, at, lies.bytes);
            guest.setPtr(ppMemory, at);
            return;
        }
        if (fc === FC.USER_MARSHAL && userType(call, format).pointer)
        {
            take(call, 4, 4);
        }
        if (fc === FC.CARRAY || fc === FC.CVARRAY)
        {
            const room = roomFor(call, format);
            const array = takeConformance(call, format);
            // The counts and the bytes are there before anything is made for them.
            const start = field(call, 'BUFFER');
            readRange(call, array);
            take(call, array.alignment, spanOf(array));
            setField(call, 'BUFFER', start);
            const memory = await destination(call, ppMemory, mustAlloc, room);
            await topmost(call, ()=>readElements(call, array, memory, mustAlloc));
            return;
        }
        const memory = await destination(call, ppMemory, mustAlloc, roomFor(call, format));
        await topmost(call, ()=>readValue(call, memory, format, mustAlloc));
    };

    /**
     * Frees what a value holds -- what its pointers point at, the interfaces
     * it has -- but not the value's own memory, which is its holder's.
     *
     * @param {NdrCall} call @param {number} memory @param {number} format
     * @returns {Promise<void>}
     */
    const free = async(call, memory, format)=>{
        const fc = guest.u8(format);
        if (baseType(fc) || memory === 0)
        {
            return;
        }
        if (POINTER_TYPES.has(fc))
        {
            await freePointer(call, memory, format);
            return;
        }
        switch (fc)
        {
            case FC.STRUCT:
            case FC.C_CSTRING:
            case FC.C_WSTRING:
            case FC.CSTRING:
            case FC.WSTRING:
            case FC.RANGE:
                return;
            case FC.PSTRUCT:
            case FC.CSTRUCT:
            case FC.CPSTRUCT:
            case FC.CVSTRUCT:
            case FC.BOGUS_STRUCT:
                await within(call, memory, async()=>{
                    const shape = formats.structFormat(format, state(call).correlation);
                    const array = shape.array === 0 ? null
                        : countedArray(call, shape.array, memory + shape.size);
                    for (const member of shape.members ?? [])
                    {
                        await freeMember(call, memory + member.at, member);
                    }
                    if (array)
                    {
                        await freeElements(call, array, memory + shape.size);
                    }
                    if (shape.layout !== 0)
                    {
                        await freeEmbedded(call, memory,
                            pointerLayout(shape.layout, array?.length ?? 0));
                    }
                });
                return;
            case FC.CARRAY:
            case FC.CVARRAY:
            case FC.SMFARRAY:
            case FC.LGFARRAY:
            case FC.BOGUS_ARRAY:
                await freeElements(call, countedArray(call, format, memory), memory);
                return;
            case FC.ENCAPSULATED_UNION:
            case FC.NON_ENCAPSULATED_UNION: {
                const union = unionAt(call, format, memory);
                const arm = formats.unionArm(union.arms, union.value());
                if (arm)
                {
                    await freeMember(call, union.arm, { at: 0, ...arm });
                }
                return;
            }
            case FC.IP:
                state(call).imported.delete(memory);
                await host.releaseInterface(call, memory);
                return;
            case FC.USER_MARSHAL:
                await callUser(call, format, USER_MARSHAL_CB_TYPE.FREE,
                    userType(call, format).routines[3], [memory]);
                return;
            default:
                throw unknownType(format);
        }
    };

    /**
     * What this call's unmarshal made and a failed call leaves behind: every
     * block and interface reachable from an [out] parameter that the
     * unmarshal allocated or imported, and nothing else. A value that was not
     * made here may be whatever the caller's variable held before the call,
     * so it is neither freed nor followed.
     *
     * @param {NdrCall} call @param {number} value @param {number} format
     */
    const dropMade = async(call, value, format)=>{
        const held = state(call);
        const fc = guest.u8(format);
        if (fc === FC.IP)
        {
            if (held.imported.delete(value))
            {
                await host.releaseInterface(call, value);
            }
            return;
        }
        if (!POINTER_TYPES.has(fc) || !held.made.has(value))
        {
            return;
        }
        const pointee = pointeeOf(format);
        if ((guest.u8(format + 1) & POINTER.DEREF) !== 0)
        {
            await dropMade(call, guest.ptr(value), pointee);
        }
        else
        {
            await dropHeld(call, value, pointee);
        }
        await release(call, value);
    };

    /**
     * The pointers a structure holds, dropped as `dropMade` drops them.
     *
     * @param {NdrCall} call @param {number} memory @param {number} format
     */
    const dropHeld = async(call, memory, format)=>{
        const fc = guest.u8(format);
        if (fc !== FC.PSTRUCT && fc !== FC.BOGUS_STRUCT)
        {
            return;
        }
        const shape = formats.structFormat(format, state(call).correlation);
        for (const entry of shape.layout === 0 ? [] : pointerLayout(shape.layout, 0))
        {
            await dropMade(call, guest.ptr(memory + entry.memory), entry.format);
        }
        for (const member of shape.members ?? [])
        {
            if (POINTER_TYPES.has(member.fc) || member.fc === FC.IP)
            {
                await dropMade(call, guest.ptr(memory + member.at), member.format);
            }
        }
    };

    return {
        /**
         * A new call begins on this stub message: its referent IDs, full
         * pointers and bookkeeping start again.
         *
         * @param {number} message
         * @param {number} [correlation]  A correlation descriptor's bytes in its formats.
         */
        begin(message, correlation = CORRELATION_BYTES){
            states.delete(message);
            stateOf(message).correlation = correlation;
        },

        /** @param {number} message */
        end(message){
            states.delete(message);
        },

        bufferSize,
        marshall,
        unmarshall,
        free,
        unsupported,
        pointeeOf,

        /**
         * The room a value a callee is to fill takes in memory, its counts
         * read from the call's other arguments; 0 where nothing says.
         *
         * @param {NdrCall} call @param {number} format
         */
        roomToFill(call, format){
            const { correlation } = state(call);
            switch (guest.u8(format))
            {
                case FC.CARRAY:
                case FC.CVARRAY:
                case FC.BOGUS_ARRAY: {
                    const array = countedArray(call, format, 0);
                    return array.count * array.elementSize;
                }
                case FC.C_CSTRING:
                case FC.C_WSTRING:
                    return guest.u8(format + 1) !== FC.STRING_SIZED ? 0
                        : conformance(call, format + 2, 0) * charSize(format);
                default:
                    return formats.memorySize(format, correlation);
            }
        },

        /**
         * A block of this call's, zeroed, that `release` gives back.
         *
         * @param {NdrCall} call @param {number} bytes
         */
        async allocate(call, bytes){
            const at = await allocate(call, bytes);
            guest.fill(at, 0, Math.max(bytes, 1));
            return at;
        },

        /**
         * Gives back a block this call made, once, whatever has freed it
         * already; one it did not make is left.
         *
         * @param {NdrCall} call @param {number} address
         */
        async releaseMade(call, address){
            if (state(call).made.has(address))
            {
                await release(call, address);
            }
        },

        /**
         * NdrSimpleTypeMarshall and NdrSimpleTypeUnmarshall: a base type by its
         * format character, in memory the caller names.
         *
         * @param {NdrCall} call @param {number} memory @param {number} fc
         * @param {'marshall' | 'unmarshall'} direction
         */
        simple(call, memory, fc, direction){
            if (!baseType(fc))
            {
                throw unsupported(`simple type 0x${fc.toString(16)}`);
            }
            if (direction === 'marshall')
            {
                marshallBase(call, memory, fc);
            }
            else
            {
                unmarshallBase(call, memory, fc);
            }
        },

        /**
         * NdrClearOutParameters: an [out] parameter of a call that failed is
         * cleared, and what this call's unmarshal had already put there is
         * freed. Anything else there is the caller's own and is left alone.
         *
         * @param {NdrCall} call @param {number} format @param {number} argument
         */
        async clearOut(call, format, argument){
            if (argument === 0)
            {
                return;
            }
            const { correlation } = state(call);
            let size = formats.memorySize(format, correlation);
            if (POINTER_TYPES.has(guest.u8(format)))
            {
                const pointee = pointeeOf(format);
                if ((guest.u8(format + 1) & POINTER.DEREF) !== 0)
                {
                    await dropMade(call, guest.ptr(argument), pointee);
                    size = width;
                }
                else
                {
                    await dropHeld(call, argument, pointee);
                    size = formats.memorySize(pointee, correlation);
                }
            }
            if (size > 0)
            {
                guest.fill(argument, 0, size);
            }
        },
    };
}

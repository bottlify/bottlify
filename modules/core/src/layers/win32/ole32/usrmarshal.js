/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The user-marshal routines a MIDL-generated proxy/stub calls for the types
 * NDR cannot lay out by itself: handles, clipboard formats, storage mediums,
 * name blocks and interface pointers. Each type has four -- the bytes it
 * takes in an NDR buffer, writing it there, reading it back into the
 * caller's variable, and freeing what reading made -- and all of them are
 * stdcall.
 *
 * The first argument points at a USER_MARSHAL_CB, whose first word is the
 * flags: the low half the MSHCTX the data is going to, the high half the data
 * representation. Every wire form starts at a four-byte boundary with a tag:
 * WDT_INPROC_CALL for a value that only means something inside the process,
 * WDT_REMOTE_CALL for one sent with its contents. Which a type uses depends
 * on the context. In a 64-bit process the variable a routine is handed is
 * pointer-sized, and a type whose wire union (wtypes.idl) has an __int64 arm
 * - an HGLOBAL, a metafile picture, which are addresses here - goes
 * in-process as WDT_INPROC64_CALL and the value whole, the union on its
 * 8-byte alignment; a window's or a menu's RemotableHandle has no such arm,
 * and a handle's low dword is the whole of it:
 *
 * - window, menu, accelerator, icon, brush, DC and palette handles go as the
 *   handle anywhere but to another machine, which is refused;
 * - an HGLOBAL, a bitmap and the metafiles go by value whenever they leave
 *   the process, since none of those handles means anything outside it;
 * - a clipboard format goes by name only to another machine, and only a
 *   registered one, whose number is this machine's alone;
 * - an interface pointer goes as an OBJREF with two copies of its length
 *   ahead of it, and nothing at all for NULL.
 *
 * The layouts are the ones Windows writes, as Wine's conformance tests
 * (dlls/ole32/tests/usrmarshal.c) check them byte for byte.
 */

import { GUID_NULL, formatGuid } from '../../../system/guid.js';
import { OBJREF_BYTES, decodeObjref } from './objref.js';
import { IID_ISTORAGE, IID_ISTREAM } from './storage.js';
import { METAFILEPICT, STGMEDIUM } from './oleutil.js';
import { WHOLE } from '../common/guest.js';
import { utf16z } from '../common/utf16.js';
import { pointerWidth, wholeAddress } from '../common/pointers.js';
import { struct } from '../../../system/layout.js';
import { signed } from '../../../system/signature.js';

const WDT_INPROC_CALL = 0x48746457;
const WDT_REMOTE_CALL = 0x52746457;
const WDT_INPROC64_CALL = 0x50746457;
/** 'User': NDR's mark ahead of an embedded pointer to a user-marshaled type. */
const USER_MARSHAL_PTR_PREFIX = 0x72657355;
/** 'USRC', USER_MARSHAL_CB.Signature: the flags word is the head of a real one. */
const USER_MARSHAL_CB_SIGNATURE = 0x55535243;

/** USER_MARSHAL_CB as rpcndr.h declares it, up to its signature. */
const USER_MARSHAL_CB = struct([['Flags', 'u32'], ['pStubMsg', 'ptr'], [null, 'ptr'],
    ['Signature', 'u32']]);
/** MIDL_STUB_MESSAGE as rpcndr.h declares it, up to its allocator and its free. */
const STUB_MESSAGE = struct([[null, 'ptr', 5], [null, 'u32', 2], [null, 'ptr'], [null, 'u8', 2],
    [null, 'u16'], [null, 'i32'], [null, 'ptr', 2], [null, 'i32'], [null, 'ptr'], [null, 'u8', 2],
    [null, 'u16'], [null, 'ptr'], [null, 'u32', 2], ['pfnAllocate', 'ptr'], ['pfnFree', 'ptr']]);

const MSHCTX_DIFFERENTMACHINE = 2;
const MSHCTX_INPROC = 3;

const RPC_X_NO_MEMORY = 1711;
const RPC_S_INVALID_TAG = 1733;
const RPC_S_INVALID_BOUND = 1734;
const RPC_X_BAD_STUB_DATA = 1783;
const E_FAIL = 0x80004005 | 0;
const DV_E_TYMED = 0x80040069 | 0;
const DV_E_CLIPFORMAT = 0x8004006a | 0;
const RPC_E_INVALID_OBJREF = 0x8001011d | 0;

const TYMED_NULL = 0;
const TYMED_HGLOBAL = 1;
const TYMED_FILE = 2;
const TYMED_ISTREAM = 4;
const TYMED_ISTORAGE = 8;
const TYMED_GDI = 16;
const TYMED_MFPICT = 32;
const TYMED_ENHMF = 64;

/** The first registered clipboard format; the ones below are predefined. */
const FIRST_REGISTERED_FORMAT = 0xc000;

const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';
const SLOT_QUERY_INTERFACE = 0;
const SLOT_RELEASE = 2;

/** A BITMAP up to bmBits, which is what the wire carries ahead of the bits. */
const BITMAP_HEADER_BYTES = 20;

/**
 * What gdi32 lends a handle that leaves the process by value: its contents,
 * an object made from them on the other side, and its deletion there. A
 * member absent means that object cannot be copied, and the handle goes as it
 * is, reported as the difference it is.
 *
 * @typedef {Object} GdiCopies
 * @property {(bitmap: number) => { header: Uint8Array, bits: Uint8Array } | null} [bitmap]
 *           GetObject's BITMAP up to bmBits (20 bytes), and GetBitmapBits.
 * @property {(header: Uint8Array, bits: Uint8Array) => number} [createBitmap]
 *           CreateBitmapIndirect from that header with those bits.
 * @property {(object: number) => unknown} [deleteObject]
 * @property {(metafile: number) => Uint8Array | null} [enhMetaFileBits]
 *           GetEnhMetaFileBits.
 * @property {(bits: Uint8Array) => number} [createEnhMetaFile]  SetEnhMetaFileBits.
 * @property {(metafile: number) => unknown} [deleteEnhMetaFile]
 * @property {(metafile: number) => Uint8Array | null} [metaFileBits]  GetMetaFileBitsEx.
 * @property {(bits: Uint8Array) => number} [createMetaFile]  SetMetaFileBitsEx.
 * @property {(metafile: number) => unknown} [deleteMetaFile]
 */

/**
 * @typedef {Object} UserMarshalHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => unknown,
 *              block: (address: number) => { size: number } | null }} heap
 *           The process heap kernel32's Global* and CoTaskMemAlloc both stand
 *           on, where an HGLOBAL is its block's address: what an HGLOBAL, a
 *           METAFILEPICT and a file name are unmarshaled into.
 * @property {(code: number) => any} raise
 *           RpcRaiseException from a handler that has not waited on anything.
 * @property {(code: number, thread: unknown) => Promise<any>} raiseLater
 *           The same from one that has.
 * @property {(entry: number, args: number[], thread?: unknown) => Promise<number>} [call]
 *           A stdcall into guest code: Release and QueryInterface on the
 *           interfaces a medium holds, and the stub message's allocator.
 *           Absent, references are not given back and memory comes from the heap.
 * @property {() => unknown} [callerThread]  Whose call is being handled.
 * @property {() => import('../rpcrt4/runtime.js').ObjrefMarshaler | null} [marshaler]
 *           ole32's maker and reader of OBJREFs, read at call time. Absent,
 *           no interface pointer can be marshaled.
 * @property {{ name: (format: number) => string | null,
 *              register: (name: string) => number }} [clipboardFormats]
 *           user32's GetClipboardFormatNameW and RegisterClipboardFormatW.
 *           Absent, no registered format can go to another machine.
 * @property {GdiCopies} [gdi]
 * @property {(name: number) => unknown} [deleteFile]
 *           DeleteFileW, for a TYMED_FILE medium freed with nobody to release it.
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * The four routines of one type, over its variable's address (`slot`).
 *
 * @typedef {Object} Wire
 * @property {(flags: number, start: number, slot: number) => number} size
 * @property {(flags: number, buffer: number, slot: number, thread: unknown)
 *     => number | Promise<number>} marshal
 * @property {(flags: number, buffer: number, slot: number, thread: unknown)
 *     => number | Promise<number>} unmarshal
 * @property {(flags: number, slot: number, thread: unknown) => unknown} free
 */

/**
 * Thrown where the routine raises: the export it runs under turns it into
 * RpcRaiseException on the calling thread.
 */
class WireFault {
    /** @param {number} code */
    constructor(code){
        this.code = code >>> 0;
    }
}

/** @type {(code: number) => never} */
const fault = code=>{
    throw new WireFault(code);
};

/** @param {number} value @param {number} [to] */
const align = (value, to = 4)=>Math.ceil(value / to) * to;

/**
 * A pointer's mark on the wire, where NDR keeps a referent's 32-bit ID: zero
 * for NULL, else nonzero, whatever the address's low dword is.
 *
 * @param {number} value
 */
const referent = value=>(value === 0 ? 0 : value % 2 ** 32 || 1);

/**
 * `then` of a value, or of what a promise of one settles to.
 *
 * @template T, U
 * @param {T | Promise<T>} value @param {(value: T) => U | Promise<U>} then
 * @returns {U | Promise<U>}
 */
const after = (value, then)=>(value instanceof Promise ? value.then(then) : then(value));

/**
 * @param {UserMarshalHost} host
 * @returns {Record<string, { argBytes?: number, sig?: string, handler: (args: number[]) => any,
 *     returns?: string }>}
 */
export function createUserMarshalFunctions(host){
    const { guest } = host;
    const wide = guest.pointerSize === 8;
    const UMCB = USER_MARSHAL_CB.at(guest.pointerSize);
    const STUB = STUB_MESSAGE.at(guest.pointerSize);
    const MEDIUM = STGMEDIUM.at(guest.pointerSize);
    const PICTURE = METAFILEPICT.at(guest.pointerSize);
    /** @param {number} flags */
    const context = flags=>guest.u32(flags) & 0xffff;
    /** @param {number} flags */
    const inProcess = flags=>context(flags) === MSHCTX_INPROC;

    /**
     * The UTF-16 units of a terminated wide string, its terminator excluded;
     * one at the end of what the program allocated is not read past.
     *
     * @param {number} address
     */
    const wideUnits = address=>guest.wstr(address, WHOLE).length;
    /** @param {Uint8Array} bytes */
    const wideText = bytes=>{
        let text = '';
        for (let index = 0; index + 1 < bytes.length; index += 2)
        {
            text += String.fromCharCode(bytes[index] | bytes[index + 1] << 8);
        }
        return text;
    };

    /**
     * A method of a guest object, through its vtable.
     *
     * @param {number} object @param {number} slot @param {number[]} args @param {unknown} thread
     * @returns {Promise<number>}
     */
    const callMethod = (object, slot, args, thread)=>{
        const call = host.call;
        if (!call)
        {
            host.divergence?.('ole32 user marshal',
                'no call into the program: a reference it is owed is not taken or given back');
            return Promise.resolve(0);
        }
        return call(guest.method(object, slot), [object, ...args],
            thread).then(answer=>answer | 0);
    };
    /** @param {number} object @param {unknown} thread */
    const release = (object, thread)=>callMethod(object, SLOT_RELEASE, [], thread);

    /**
     * The routine the stub message names at `offset`, when the flags word is
     * the head of a USER_MARSHAL_CB and its stub message has one. A caller
     * that hands a bare flags word gets the task allocator instead, which is
     * what MIDL's stubs install there anyway.
     *
     * @param {number} flags @param {number} offset
     */
    const stubRoutine = (flags, offset)=>{
        if (!host.call || guest.u32(flags + UMCB.Signature) !== USER_MARSHAL_CB_SIGNATURE)
        {
            return 0;
        }
        const message = guest.ptr(flags + UMCB.pStubMsg);
        return message === 0 ? 0 : guest.ptr(message + offset);
    };
    /**
     * @param {number} flags @param {number} bytes @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const stubAllocate = (flags, bytes, thread)=>{
        const routine = stubRoutine(flags, STUB.pfnAllocate);
        if (routine !== 0 && host.call)
        {
            return host.call(routine, [bytes], thread).then(wholeAddress);
        }
        return wholeAddress(host.heap.allocate(bytes));
    };
    /**
     * @param {number} flags @param {number} address @param {unknown} thread
     * @returns {unknown}
     */
    const stubFree = (flags, address, thread)=>{
        const routine = stubRoutine(flags, STUB.pfnFree);
        if (routine !== 0 && host.call)
        {
            return host.call(routine, [address], thread);
        }
        return host.heap.free(address);
    };

    /**
     * The in-process arm of a type's wire union, its tag and the value: a
     * dword, or - `whole`, a union with an __int64 arm, in a 64-bit process -
     * WDT_INPROC64_CALL and the value's eight bytes, the union on an 8-byte
     * boundary, which its other arms then start on too.
     *
     * @param {boolean} whole
     */
    const inprocOf = whole=>{
        const long = whole && wide;
        const bytes = long ? 16 : 8;
        const tag = long ? WDT_INPROC64_CALL : WDT_INPROC_CALL;
        /** Where the union starts. @param {number} buffer */
        const start = buffer=>align(buffer, long ? 8 : 4);
        return {
            start,
            /** @param {number} from */
            size: from=>start(from) + bytes,
            /** @param {number} buffer @param {number} value */
            put: (buffer, value)=>{
                const at = start(buffer);
                guest.set32s(at, [tag, long ? 0 : value]);
                if (long)
                {
                    guest.setPtr(at + 8, value);
                }
                return at + bytes;
            },
            /** The value of a union holding this arm, and its end; null for another. @param {number} at */
            read: at=>(guest.u32(at) !== tag ? null
                : { value: long ? guest.ptr(at + 8) : guest.u32(at + 4), end: at + bytes }),
        };
    };
    const INPROC = inprocOf(false);
    const INPROC_WHOLE = inprocOf(true);
    /**
     * A handle into a variable of its type: a dword, or at 64 bits its low
     * dword sign-extended, as LongToHandle widens one.
     *
     * @param {number} slot @param {number} handle
     */
    const setHandle = (slot, handle)=>(wide ? guest.set64(slot, BigInt(handle | 0))
        : guest.set32(slot, handle));

    /**
     * Reads a union into `slot` where its arm says all - the in-process value,
     * or a remote NULL - and answers where it ends; else the remote arm's
     * handle mark and where it starts, for the type to read its contents.
     *
     * @param {ReturnType<typeof inprocOf>} inproc @param {number} buffer @param {number} slot
     * @param {(slot: number, value: number) => void} set
     * @returns {number | { handle: number, at: number }}
     */
    const armAt = (inproc, buffer, slot, set)=>{
        const at = inproc.start(buffer);
        const read = inproc.read(at);
        if (read)
        {
            set(slot, read.value);
            return read.end;
        }
        if (guest.u32(at) !== WDT_REMOTE_CALL)
        {
            fault(RPC_S_INVALID_TAG);
        }
        const handle = guest.u32(at + 4);
        if (handle === 0)
        {
            set(slot, 0);
            return at + 8;
        }
        return { handle, at };
    };
    /**
     * Writes a union whose arm says all - the in-process value where `local`,
     * or a remote NULL - and answers where it ends; null where the remote arm
     * has contents for the type to write.
     *
     * @param {ReturnType<typeof inprocOf>} inproc @param {number} buffer
     * @param {number} handle @param {boolean} local
     */
    const shortArm = (inproc, buffer, handle, local)=>{
        if (local)
        {
            return inproc.put(buffer, handle);
        }
        return handle === 0 ? guest.set32s(inproc.start(buffer), [WDT_REMOTE_CALL, 0]) : null;
    };

    /**
     * A handle that is only good inside this machine: the value itself, which
     * another machine cannot use, so going there is refused. The palette is
     * one of these here, where Windows would send its entries.
     *
     * @param {string} type @param {boolean} copiesOnWindows
     * @returns {Wire}
     */
    const handleWire = (type, copiesOnWindows)=>{
        /** @param {number} flags @param {string} routine */
        const reachable = (flags, routine)=>{
            if (context(flags) !== MSHCTX_DIFFERENTMACHINE)
            {
                return;
            }
            if (copiesOnWindows)
            {
                host.divergence?.(`${type}_${routine}`,
                    'its entries are not sent to another machine; refused as a local handle');
            }
            fault(RPC_S_INVALID_TAG);
        };
        return {
            size: (flags, start)=>{
                reachable(flags, 'UserSize');
                return INPROC.size(start);
            },
            marshal: (flags, buffer, slot)=>{
                reachable(flags, 'UserMarshal');
                return INPROC.put(buffer, guest.ptr(slot));
            },
            unmarshal: (flags, buffer, slot)=>{
                const inproc = INPROC.read(INPROC.start(buffer)) ?? fault(RPC_X_BAD_STUB_DATA);
                setHandle(slot, inproc.value);
                return inproc.end;
            },
            free: ()=>0,
        };
    };

    /** @param {number} handle */
    const globalSize = handle=>host.heap.block(handle)?.size ?? 0;

    /**
     * An HGLOBAL: the handle in-process, else the block's bytes after the
     * handle and the size, both of them twice.
     *
     * @type {Wire}
     */
    const hglobalWire = {
        size: (flags, start, slot)=>{
            const handle = guest.ptr(slot);
            if (inProcess(flags) || handle === 0)
            {
                return INPROC_WHOLE.size(start);
            }
            return INPROC_WHOLE.start(start) + 20 + globalSize(handle);
        },
        marshal: (flags, buffer, slot)=>{
            const handle = guest.ptr(slot);
            const short = shortArm(INPROC_WHOLE, buffer, handle, inProcess(flags));
            if (short !== null)
            {
                return short;
            }
            const bytes = globalSize(handle);
            const end = guest.set32s(INPROC_WHOLE.start(buffer), [WDT_REMOTE_CALL,
                referent(handle), bytes, referent(handle), bytes]);
            if (bytes > 0)
            {
                guest.copy(end, handle, bytes);
            }
            return end + bytes;
        },
        unmarshal: (flags, buffer, slot)=>{
            const arm = armAt(INPROC_WHOLE, buffer, slot, guest.setPtr);
            if (typeof arm === 'number')
            {
                return arm;
            }
            const { handle, at } = arm;
            const bytes = guest.u32(at + 8);
            if (guest.u32(at + 12) !== handle || guest.u32(at + 16) !== bytes)
            {
                fault(RPC_X_BAD_STUB_DATA);
            }
            const block = wholeAddress(host.heap.allocate(Math.max(bytes, 1)));
            if (block === 0)
            {
                fault(RPC_X_NO_MEMORY);
            }
            if (bytes > 0)
            {
                guest.copy(block, at + 20, bytes);
            }
            guest.setPtr(slot, block);
            return at + 20 + bytes;
        },
        free: (flags, slot)=>{
            const handle = guest.ptr(slot);
            if (!inProcess(flags) && handle !== 0)
            {
                host.heap.free(handle);
            }
        },
    };

    /**
     * The routine gdi32 lends for a copy, or nothing -- and, when a handle
     * leaving the process needs it, the difference reported.
     *
     * @template T
     * @param {T | undefined} routine @param {string} api
     * @returns {T | undefined}
     */
    const lent = (routine, api)=>{
        if (!routine)
        {
            host.divergence?.(api, 'gdi32 cannot copy it here, so it goes as the handle,'
                + ' which means nothing to another process');
        }
        return routine;
    };

    /**
     * A metafile: the handle in-process, else its bits after the handle and
     * their length twice.
     *
     * @param {string} type
     * @param {(gdi: GdiCopies) => ((handle: number) => Uint8Array | null) | undefined} reader
     * @param {(gdi: GdiCopies) => ((bits: Uint8Array) => number) | undefined} maker
     * @param {(gdi: GdiCopies) => ((handle: number) => unknown) | undefined} deleter
     * @returns {Wire}
     */
    const metafileWire = (type, reader, maker, deleter)=>{
        const read = ()=>(host.gdi ? reader(host.gdi) : undefined);
        /** @param {number} flags */
        const byValue = flags=>!inProcess(flags) && read() !== undefined;
        return {
            size: (flags, start, slot)=>{
                const handle = guest.ptr(slot);
                const bits = read();
                if (!byValue(flags) || handle === 0 || !bits)
                {
                    return INPROC.size(start);
                }
                return align(start) + 16 + (bits(handle)?.length ?? 0);
            },
            marshal: (flags, buffer, slot)=>{
                const handle = guest.ptr(slot);
                const bits = inProcess(flags) ? undefined : lent(read(), `${type}_UserMarshal`);
                const short = shortArm(INPROC, buffer, handle, !bits);
                if (short !== null || !bits)
                {
                    return /** @type {number} */ (short);
                }
                const data = bits(handle) ?? new Uint8Array(0);
                const end = guest.set32s(align(buffer),
                    [WDT_REMOTE_CALL, handle, data.length, data.length]);
                if (data.length > 0)
                {
                    guest.setBytes(end, data);
                }
                return end + data.length;
            },
            unmarshal: (flags, buffer, slot)=>{
                const arm = armAt(INPROC, buffer, slot, setHandle);
                if (typeof arm === 'number')
                {
                    return arm;
                }
                const { at } = arm;
                const length = guest.u32(at + 8);
                if (guest.u32(at + 12) !== length)
                {
                    fault(RPC_X_BAD_STUB_DATA);
                }
                const make = lent(host.gdi ? maker(host.gdi) : undefined, `${type}_UserUnmarshal`);
                // A copy: the bits become the new metafile's own, as SetMetaFileBitsEx copies them.
                setHandle(slot, make ? make(guest.snapshot(at + 16, length)) : 0);
                return at + 16 + length;
            },
            free: (flags, slot)=>{
                const handle = guest.ptr(slot);
                if (!inProcess(flags) && handle !== 0 && host.gdi)
                {
                    deleter(host.gdi)?.(handle);
                }
            },
        };
    };

    const hmetafileWire = metafileWire('HMETAFILE', gdi=>gdi.metaFileBits,
        gdi=>gdi.createMetaFile, gdi=>gdi.deleteMetaFile);
    const henhmetafileWire = metafileWire('HENHMETAFILE', gdi=>gdi.enhMetaFileBits,
        gdi=>gdi.createEnhMetaFile, gdi=>gdi.deleteEnhMetaFile);

    /**
     * A bitmap: the handle in-process, else the length of its bits, the
     * BITMAP that describes them up to bmBits, and the bits.
     *
     * @type {Wire}
     */
    const hbitmapWire = {
        size: (flags, start, slot)=>{
            const handle = guest.ptr(slot);
            const bitmap = host.gdi?.bitmap;
            if (inProcess(flags) || handle === 0 || !bitmap)
            {
                return INPROC.size(start);
            }
            return align(start) + 12 + BITMAP_HEADER_BYTES + (bitmap(handle)?.bits.length ?? 0);
        },
        marshal: (flags, buffer, slot)=>{
            const handle = guest.ptr(slot);
            const bitmap = inProcess(flags) ? undefined
                : lent(host.gdi?.bitmap, 'HBITMAP_UserMarshal');
            const short = shortArm(INPROC, buffer, handle, !bitmap);
            if (short !== null || !bitmap)
            {
                return /** @type {number} */ (short);
            }
            const contents = bitmap(handle);
            const bits = contents?.bits ?? new Uint8Array(0);
            const header = new Uint8Array(BITMAP_HEADER_BYTES);
            header.set((contents?.header ?? header).subarray(0, BITMAP_HEADER_BYTES));
            const end = guest.set32s(align(buffer), [WDT_REMOTE_CALL, handle, bits.length]);
            guest.setBytes(end, header);
            if (bits.length > 0)
            {
                guest.setBytes(end + BITMAP_HEADER_BYTES, bits);
            }
            return end + BITMAP_HEADER_BYTES + bits.length;
        },
        unmarshal: (flags, buffer, slot)=>{
            const arm = armAt(INPROC, buffer, slot, setHandle);
            if (typeof arm === 'number')
            {
                return arm;
            }
            const { at } = arm;
            const length = guest.u32(at + 8);
            const header = guest.snapshot(at + 12, BITMAP_HEADER_BYTES);
            const bits = guest.snapshot(at + 12 + BITMAP_HEADER_BYTES, length);
            const make = lent(host.gdi?.createBitmap, 'HBITMAP_UserUnmarshal');
            setHandle(slot, make ? make(header, bits) : 0);
            return at + 12 + BITMAP_HEADER_BYTES + length;
        },
        free: (flags, slot)=>{
            const handle = guest.ptr(slot);
            if (!inProcess(flags) && handle !== 0)
            {
                host.gdi?.deleteObject?.(handle);
            }
        },
    };

    /**
     * A METAFILEPICT in an HGLOBAL: the handle in-process, else the mapping
     * mode and extents, NDR's mark for the pointer that follows, and the
     * metafile in its own wire form.
     *
     * @type {Wire}
     */
    const hmetafilepictWire = {
        size: (flags, start, slot)=>{
            const handle = guest.ptr(slot);
            if (inProcess(flags) || handle === 0)
            {
                return INPROC_WHOLE.size(start);
            }
            return hmetafileWire.size(flags, INPROC_WHOLE.start(start) + 24,
                handle + PICTURE.hMF);
        },
        marshal: (flags, buffer, slot, thread)=>{
            const handle = guest.ptr(slot);
            const short = shortArm(INPROC_WHOLE, buffer, handle, inProcess(flags));
            if (short !== null)
            {
                return short;
            }
            const end = guest.set32s(INPROC_WHOLE.start(buffer), [WDT_REMOTE_CALL,
                referent(handle), guest.u32(handle + PICTURE.mm),
                guest.u32(handle + PICTURE.xExt), guest.u32(handle + PICTURE.yExt),
                USER_MARSHAL_PTR_PREFIX]);
            return hmetafileWire.marshal(flags, end, handle + PICTURE.hMF, thread);
        },
        unmarshal: (flags, buffer, slot, thread)=>{
            const arm = armAt(INPROC_WHOLE, buffer, slot, guest.setPtr);
            if (typeof arm === 'number')
            {
                return arm;
            }
            const { at } = arm;
            const block = wholeAddress(host.heap.allocate(PICTURE.SIZE));
            if (block === 0)
            {
                fault(RPC_X_NO_MEMORY);
            }
            guest.set32s(block, [guest.u32(at + 8), guest.u32(at + 12), guest.u32(at + 16)]);
            guest.setPtr(slot, block);
            return hmetafileWire.unmarshal(flags, at + 24, block + PICTURE.hMF, thread);
        },
        free: (flags, slot, thread)=>{
            const handle = guest.ptr(slot);
            if (!inProcess(flags) && handle !== 0)
            {
                hmetafileWire.free(flags, handle + PICTURE.hMF, thread);
                host.heap.free(handle);
            }
        },
    };

    /**
     * A clipboard format: the number, and for a registered one going to
     * another machine its name as well, as a conformant string.
     *
     * @type {Wire}
     */
    const clipformatWire = (()=>{
        /** @param {number} flags @param {number} format */
        const named = (flags, format)=>{
            if (format < FIRST_REGISTERED_FORMAT || context(flags) !== MSHCTX_DIFFERENTMACHINE)
            {
                return null;
            }
            const name = host.clipboardFormats?.name(format) ?? null;
            return name ? name : fault(DV_E_CLIPFORMAT);
        };
        return {
            size: (flags, start, slot)=>{
                const name = named(flags, guest.u16(slot));
                return align(start) + 8 + (name === null ? 0 : 12 + (name.length + 1) * 2);
            },
            marshal: (flags, buffer, slot)=>{
                const at = align(buffer);
                const format = guest.u16(slot);
                const name = named(flags, format);
                if (name === null)
                {
                    return guest.set32s(at, [WDT_INPROC_CALL, format]);
                }
                const units = name.length + 1;
                const end = guest.set32s(at, [WDT_REMOTE_CALL, format, units, 0, units]);
                guest.setBytes(end, utf16z(name));
                return end + units * 2;
            },
            unmarshal: (flags, buffer, slot)=>{
                const at = align(buffer);
                const tag = guest.u32(at);
                if (tag === WDT_INPROC_CALL)
                {
                    guest.set16(slot, guest.u32(at + 4));
                    return at + 8;
                }
                if (tag !== WDT_REMOTE_CALL)
                {
                    fault(RPC_S_INVALID_TAG);
                }
                const units = guest.u32(at + 8);
                if (guest.u32(at + 4) === 0 || units === 0 || guest.u32(at + 12) !== 0
                    || guest.u32(at + 16) !== units || guest.u16(at + 20 + (units - 1) * 2) !== 0)
                {
                    fault(RPC_S_INVALID_BOUND);
                }
                const name = wideText(guest.view(at + 20, (units - 1) * 2));
                const format = host.clipboardFormats?.register(name) ?? 0;
                if (format === 0)
                {
                    fault(DV_E_CLIPFORMAT);
                }
                guest.set16(slot, format);
                return at + 20 + units * 2;
            },
            free: ()=>0,
        };
    })();

    /**
     * An interface pointer: nothing for NULL, else an OBJREF with its length
     * twice ahead of it.
     *
     * @param {number} start @param {number} pointer
     */
    const pointerSize = (start, pointer)=>(pointer === 0 ? start : align(start) + 8 + OBJREF_BYTES);
    /**
     * @param {number} buffer @param {number} pointer @param {string} iid @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const pointerMarshal = (buffer, pointer, iid, thread)=>{
        if (pointer === 0)
        {
            return buffer;
        }
        const marshaler = host.marshaler?.();
        if (!marshaler)
        {
            return fault(E_FAIL);
        }
        return marshaler.marshal(pointer, iid, thread).then(made=>{
            if (made.hr < 0 || !made.objref)
            {
                return fault(made.hr < 0 ? made.hr : E_FAIL);
            }
            const at = align(buffer);
            const end = guest.set32s(at, [made.objref.length, made.objref.length]);
            guest.setBytes(end, made.objref);
            return end + made.objref.length;
        });
    };
    /**
     * Reads an interface pointer into `slot`, giving back the reference the
     * pointer it held there had: an [in, out] argument is replaced, not added
     * to. The object is asked for `riid` when the OBJREF carries another
     * interface; with no `riid`, it is taken as it is carried.
     *
     * @param {number} buffer @param {number} slot @param {number} riid @param {unknown} thread
     * @returns {Promise<number>}
     */
    const pointerUnmarshal = async(buffer, slot, riid, thread)=>{
        const at = align(buffer);
        const length = guest.u32(at);
        if (guest.u32(at + 4) !== length)
        {
            fault(RPC_X_BAD_STUB_DATA);
        }
        // A copy that has to be: the marshaler reads the OBJREF past its awaits.
        const objref = guest.snapshot(at + 8, length);
        const decoded = decodeObjref(objref);
        const marshaler = host.marshaler?.();
        if (!decoded || !marshaler)
        {
            return fault(RPC_E_INVALID_OBJREF);
        }
        const carried = formatGuid(decoded.iid);
        const made = await marshaler.unmarshal(objref, carried, thread);
        if (made.hr < 0)
        {
            fault(made.hr);
        }
        const previous = guest.ptr(slot);
        const wanted = riid === 0 ? GUID_NULL : guest.guid(riid);
        if (wanted === GUID_NULL || wanted === carried)
        {
            guest.setPtr(slot, made.pointer);
        }
        else
        {
            const hr = await callMethod(made.pointer, SLOT_QUERY_INTERFACE, [riid, slot], thread);
            await release(made.pointer, thread);
            if (hr < 0)
            {
                fault(hr);
            }
        }
        if (previous !== 0)
        {
            await release(previous, thread);
        }
        return at + 8 + length;
    };

    /**
     * The union arm of a medium holding an interface, which crosses as one
     * whatever the IID it is read back as.
     *
     * @param {string} iid
     * @returns {Wire}
     */
    const interfaceArm = iid=>({
        size: (flags, start, slot)=>pointerSize(start, guest.ptr(slot)),
        marshal: (flags, buffer, slot, thread)=>
            pointerMarshal(buffer, guest.ptr(slot), iid, thread),
        unmarshal: (flags, buffer, slot, thread)=>pointerUnmarshal(buffer, slot, 0, thread),
        free: ()=>0,
    });

    /**
     * A file name: a conformant varying string -- the count, the offset
     * (always 0), the count again, then the characters with their terminator.
     *
     * @type {Wire}
     */
    const fileArm = {
        size: (flags, start, slot)=>align(start) + 12 + (wideUnits(guest.ptr(slot)) + 1) * 2,
        marshal: (flags, buffer, slot)=>{
            const name = guest.ptr(slot);
            const units = wideUnits(name) + 1;
            const end = guest.set32s(align(buffer), [units, 0, units]);
            guest.copy(end, name, units * 2);
            return end + units * 2;
        },
        unmarshal: (flags, buffer, slot)=>{
            const at = align(buffer);
            const units = guest.u32(at);
            if (units === 0 || guest.u32(at + 4) !== 0 || guest.u32(at + 8) !== units
                || guest.u16(at + 12 + (units - 1) * 2) !== 0)
            {
                fault(RPC_S_INVALID_BOUND);
            }
            const block = wholeAddress(host.heap.allocate(units * 2));
            if (block === 0)
            {
                fault(RPC_X_NO_MEMORY);
            }
            guest.copy(block, at + 12, units * 2);
            guest.setPtr(slot, block);
            return at + 12 + units * 2;
        },
        free: ()=>0,
    };

    /**
     * Each medium's arm, and what ReleaseStgMedium does with its value: an
     * interface is always released, anything else is freed only when nobody
     * was named to release it (`owned`).
     *
     * @type {Map<number, { wire: Wire,
     *     dispose: (value: number, owned: boolean, thread: unknown) => unknown }>}
     */
    const arms = new Map([
        [TYMED_HGLOBAL, { wire: hglobalWire, dispose: (value, owned)=>{
            if (owned)
            {
                host.heap.free(value);
            }
        } }],
        [TYMED_FILE, { wire: fileArm, dispose: (value, owned)=>{
            if (owned)
            {
                if (host.deleteFile)
                {
                    host.deleteFile(value);
                }
                else
                {
                    host.divergence?.('STGMEDIUM_UserFree',
                        'the file a medium names is not deleted');
                }
            }
            host.heap.free(value);
        } }],
        [TYMED_ISTREAM, { wire: interfaceArm(IID_ISTREAM),
            dispose: (value, owned, thread)=>release(value, thread) }],
        [TYMED_ISTORAGE, { wire: interfaceArm(IID_ISTORAGE),
            dispose: (value, owned, thread)=>release(value, thread) }],
        [TYMED_MFPICT, { wire: hmetafilepictWire, dispose: (value, owned)=>{
            if (owned)
            {
                host.gdi?.deleteMetaFile?.(guest.u32(value + PICTURE.hMF));
                host.heap.free(value);
            }
        } }],
        [TYMED_ENHMF, { wire: henhmetafileWire, dispose: (value, owned)=>{
            if (owned)
            {
                host.gdi?.deleteEnhMetaFile?.(value);
            }
        } }],
    ]);
    /**
     * A GDI object a medium holds, which has no wire form but is freed like
     * the rest: deleted when nobody was named to release it.
     *
     * @param {number} value @param {boolean} owned
     */
    const disposeGdi = (value, owned)=>{
        if (!owned)
        {
            return;
        }
        if (host.gdi?.deleteObject)
        {
            host.gdi.deleteObject(value);
        }
        else
        {
            host.divergence?.('ReleaseStgMedium', 'the GDI object a medium holds is not deleted');
        }
    };

    /**
     * What ReleaseStgMedium does with a STGMEDIUM: its value disposed of as
     * its tymed says, then pUnkForRelease released.
     *
     * @param {number} medium @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const releaseMedium = (medium, thread)=>{
        const tymed = guest.u32(medium);
        const value = guest.ptr(medium + MEDIUM.value);
        const unknown = guest.ptr(medium + MEDIUM.pUnkForRelease);
        const disposed = tymed === TYMED_NULL || value === 0 ? 0
            : tymed === TYMED_GDI ? disposeGdi(value, unknown === 0)
                : arms.get(tymed)?.dispose(value, unknown === 0, thread);
        return after(disposed, ()=>(unknown === 0 ? 0 : release(unknown, thread)));
    };

    /** @param {number} tymed */
    const holdsInterface = tymed=>tymed === TYMED_ISTREAM || tymed === TYMED_ISTORAGE;
    /** @param {number} tymed */
    const armOf = tymed=>{
        const arm = arms.get(tymed);
        if (arm)
        {
            return arm;
        }
        if (tymed === TYMED_GDI)
        {
            host.divergence?.('STGMEDIUM', 'a TYMED_GDI medium does not cross; refused as one'
                + ' with no wire form');
        }
        return fault(DV_E_TYMED);
    };

    /**
     * A STGMEDIUM: the tymed, a mark for the union's value (none for
     * TYMED_NULL) and one for pUnkForRelease, each mark the value itself
     * and 0 for none; then what the marks stand for, the value first.
     *
     * @type {Wire}
     */
    const stgmediumWire = {
        size: (flags, start, medium)=>{
            const tymed = guest.u32(medium);
            let size = align(start) + 8;
            if (tymed !== TYMED_NULL)
            {
                size += 4;
                if (guest.ptr(medium + MEDIUM.value) !== 0)
                {
                    size = armOf(tymed).wire.size(flags, size, medium + MEDIUM.value);
                }
            }
            return pointerSize(size, guest.ptr(medium + MEDIUM.pUnkForRelease));
        },
        marshal: (flags, buffer, medium, thread)=>{
            const tymed = guest.u32(medium);
            const value = guest.ptr(medium + MEDIUM.value);
            const unknown = guest.ptr(medium + MEDIUM.pUnkForRelease);
            const wire = tymed === TYMED_NULL ? null : armOf(tymed).wire;
            const marks = wire ? [tymed, referent(value), referent(unknown)]
                : [tymed, referent(unknown)];
            const at = guest.set32s(align(buffer), marks);
            const end = wire && value !== 0 ? wire.marshal(flags, at, medium + MEDIUM.value, thread)
                : at;
            return after(end, next=>pointerMarshal(next, unknown, IID_IUNKNOWN, thread));
        },
        unmarshal: (flags, buffer, medium, thread)=>{
            const at = align(buffer);
            const tymed = guest.u32(at);
            const wire = tymed === TYMED_NULL ? null : armOf(tymed).wire;
            const content = wire ? guest.u32(at + 4) : 0;
            const unknown = guest.u32(at + (wire ? 8 : 4));
            const slot = medium + MEDIUM.value;
            const previousTymed = guest.u32(medium);
            const previous = guest.ptr(slot);
            const held = holdsInterface(previousTymed) && previous !== 0;
            // An interface read over the same arm gives the old one back
            // itself, once the new one is in hand.
            const inPlace = held && content !== 0 && tymed === previousTymed;
            if (!inPlace)
            {
                guest.setPtr(slot, 0);
            }
            guest.set32(medium, tymed);
            const start = at + (wire ? 12 : 8);
            const end = wire && content !== 0 ? wire.unmarshal(flags, start, slot, thread) : start;
            const released = held && !inPlace
                ? after(end, next=>release(previous, thread).then(()=>next))
                : end;
            return after(released, next=>(unknown === 0 ? next
                : pointerUnmarshal(next, medium + MEDIUM.pUnkForRelease, 0, thread)));
        },
        free: (flags, medium, thread)=>releaseMedium(medium, thread),
    };

    /**
     * The strings of an SNB: a NULL-terminated array of pointers to them.
     *
     * @param {number} snb
     * @returns {{ address: number, units: number }[]}  units with the terminator
     */
    const snbNames = snb=>{
        const names = [];
        for (let at = snb, address = snb && guest.ptr(at); address !== 0; address = guest.ptr(at))
        {
            names.push({ address, units: wideUnits(address) + 1 });
            at += guest.pointerSize;
        }
        return names;
    };

    /**
     * An SNB: the characters all its strings take, terminators included, how
     * many strings there are, the character count again as the conformance,
     * then the strings one after another. It is read back into one block
     * from the stub message's allocator: the pointers, NULL, the strings.
     *
     * @type {Wire}
     */
    const snbWire = {
        size: (flags, start, slot)=>align(start) + 12
            + snbNames(guest.ptr(slot)).reduce((sum, name)=>sum + name.units, 0) * 2,
        marshal: (flags, buffer, slot)=>{
            const names = snbNames(guest.ptr(slot));
            const units = names.reduce((sum, name)=>sum + name.units, 0);
            let at = guest.set32s(align(buffer), [units, names.length, units]);
            for (const name of names)
            {
                guest.copy(at, name.address, name.units * 2);
                at += name.units * 2;
            }
            return at;
        },
        unmarshal: (flags, buffer, slot, thread)=>{
            const at = align(buffer);
            const units = guest.u32(at);
            const count = guest.u32(at + 4);
            if (guest.u32(at + 8) !== units)
            {
                fault(RPC_X_BAD_STUB_DATA);
            }
            if (units === 0)
            {
                guest.setPtr(slot, 0);
                return at + 12;
            }
            // The strings' ends found where they lie; the characters are moved into
            // the block once it is had, guest to guest, the wire buffer the caller's
            // until the unmarshal is done.
            const characters = guest.view(at + 12, units * 2);
            /** @type {number[]} */
            const starts = [];
            for (let index = 0, from = 0; index < units && starts.length < count; index++)
            {
                if (characters[index * 2] === 0 && characters[index * 2 + 1] === 0)
                {
                    starts.push(from);
                    from = index + 1;
                }
            }
            const table = (starts.length + 1) * guest.pointerSize;
            return after(stubAllocate(flags, table + units * 2, thread), block=>{
                if (block === 0)
                {
                    fault(RPC_X_NO_MEMORY);
                }
                guest.setBytes(block, pointerWidth(guest.pointerSize).array(
                    starts.map(from=>block + table + from * 2)));
                guest.copy(block + table, at + 12, units * 2);
                guest.setPtr(slot, block);
                return at + 12 + units * 2;
            });
        },
        free: (flags, slot, thread)=>{
            const snb = guest.ptr(slot);
            return snb === 0 ? 0 : stubFree(flags, snb, thread);
        },
    };

    /**
     * An export over a routine that may raise: before it has waited on
     * anything the raise is made at once, after it on the thread it resumes.
     * Its answer, a size or the buffer's next byte, is whole.
     *
     * @param {number} argBytes
     * @param {(args: number[], thread: unknown) => number | Promise<number>} body
     * @param {number[]} [addresses]  where no signature comment names them
     */
    const entry = (argBytes, body, addresses = undefined)=>({
        argBytes,
        ...addresses ? { addresses } : {},
        /** @param {number[]} args @returns {number | Promise<any>} */
        handler: args=>{
            const thread = host.callerThread?.();
            try
            {
                const answer = body(args.map(wholeAddress), thread);
                if (typeof answer === 'number')
                {
                    return wholeAddress(answer);
                }
                return answer.then(wholeAddress, e=>{
                    if (e instanceof WireFault)
                    {
                        return host.raiseLater(e.code, thread);
                    }
                    throw e;
                });
            }
            catch (e){
                if (e instanceof WireFault)
                {
                    return host.raise(e.code);
                }
                throw e;
            }
        },
    });

    /**
     * The four exports of a type.
     *
     * @param {string} type @param {Wire} wire
     */
    const exportsOf = (type, wire)=>({
        /** ULONG X_UserSize(ULONG *pFlags, ULONG StartingSize, X *pX) */
        [`${type}_UserSize`]: entry(12, ([flags, start, slot])=>wire.size(flags, start, slot),
            [0, 2]),
        [`${type}_UserMarshal`]: { sig: 'unsigned char *X_UserMarshal(ULONG *pFlags, '
                                       + 'unsigned char *pBuffer, X *pX)',
        ...entry(12, ([flags, buffer, slot], thread)=>
            wire.marshal(flags, buffer, slot, thread), [0, 1, 2]) },
        [`${type}_UserUnmarshal`]: { sig: 'unsigned char *X_UserUnmarshal(ULONG *pFlags, '
                                         + 'unsigned char *pBuffer, X *pX)',
        ...entry(12, ([flags, buffer, slot], thread)=>
            wire.unmarshal(flags, buffer, slot, thread), [0, 1, 2]) },
        /** void X_UserFree(ULONG *pFlags, X *pX) */
        [`${type}_UserFree`]: entry(8, ([flags, slot], thread)=>
            after(wire.free(flags, slot, thread), ()=>0), [0, 1]),
    });

    return {
        ...exportsOf('CLIPFORMAT', clipformatWire),
        ...exportsOf('HWND', handleWire('HWND', false)),
        ...exportsOf('HMENU', handleWire('HMENU', false)),
        ...exportsOf('HACCEL', handleWire('HACCEL', false)),
        ...exportsOf('HICON', handleWire('HICON', false)),
        ...exportsOf('HBRUSH', handleWire('HBRUSH', false)),
        ...exportsOf('HDC', handleWire('HDC', false)),
        ...exportsOf('HPALETTE', handleWire('HPALETTE', true)),
        ...exportsOf('HGLOBAL', hglobalWire),
        ...exportsOf('HBITMAP', hbitmapWire),
        ...exportsOf('HENHMETAFILE', henhmetafileWire),
        ...exportsOf('HMETAFILE', hmetafileWire),
        ...exportsOf('HMETAFILEPICT', hmetafilepictWire),
        ...exportsOf('SNB', snbWire),
        ...exportsOf('STGMEDIUM', stgmediumWire),

        /**
         * NULL takes nothing, not even alignment: the code around these says
         * whether a pointer follows.
         */
        WdtpInterfacePointer_UserSize: signed(
            'ULONG WdtpInterfacePointer_UserSize(ULONG *pFlags, '
                + 'ULONG RealFlags, ULONG StartingSize, IUnknown *punk, REFIID riid)',
            entry(20, ([, , start, unknown])=>
                pointerSize(start, unknown))),

        WdtpInterfacePointer_UserMarshal: {
            sig: 'unsigned char *WdtpInterfacePointer_UserMarshal(ULONG *pFlags, '
                + 'ULONG RealFlags, unsigned char *pBuffer, IUnknown *punk, REFIID riid)',
            ...entry(20, ([, , buffer, unknown, riid], thread)=>(unknown === 0 ? buffer
                : pointerMarshal(buffer, unknown, guest.guid(riid), thread))),
        },

        WdtpInterfacePointer_UserUnmarshal: {
            sig: 'unsigned char *WdtpInterfacePointer_UserUnmarshal(ULONG *pFlags, '
            + 'unsigned char *pBuffer, IUnknown **ppunk, REFIID riid)',
            ...entry(16, ([, buffer, slot, riid], thread)=>
                pointerUnmarshal(buffer, slot, riid, thread)),
        },

        WdtpInterfacePointer_UserFree: signed(
            'void WdtpInterfacePointer_UserFree(IUnknown *punk)',
            entry(4, ([unknown], thread)=>
                (unknown === 0 ? 0 : release(unknown, thread).then(()=>0)))),

        /**
         * The same release STGMEDIUM_UserFree makes, from the one table: an
         * interface is always released; an HGLOBAL, a GDI object, a metafile
         * picture and an enhanced metafile are freed, and a file deleted,
         * only when pUnkForRelease is NULL, since otherwise its release is
         * what frees them; a file's name is task memory and always goes.
         * The medium is TYMED_NULL afterwards, so a second release of it
         * frees nothing twice. NULL is nothing to release.
         */
        ReleaseStgMedium: signed(
            'void ReleaseStgMedium(STGMEDIUM *pmedium)',
            entry(4, ([medium], thread)=>(medium === 0 ? 0
                : after(releaseMedium(medium, thread), ()=>{
                    guest.fill(medium, TYMED_NULL, MEDIUM.SIZE);
                    return 0;
                })))),
    };
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The typelib marshaler: a call through an interface a type library
 * describes, taken out of one process's memory as values and put back into
 * another's.
 *
 * An interface registered with the universal marshaler -- `ProxyStubClsid32`
 * naming PSOAInterface or PSDispatch, which RegisterTypeLib writes for every
 * dual and [oleautomation] interface -- has no proxy of its own: its type
 * library is the whole description of how its calls travel. This file reads
 * that description into wire types and moves a call along it in four steps:
 * the caller's arguments become a request, the request becomes the callee's
 * arguments, the callee's [out] parameters become a reply, and the reply is
 * written through the caller's pointers.
 *
 * Nothing here knows how the two processes talk. A value that is itself an
 * interface pointer crosses as whatever the side's `exportInterface` answers
 * and comes back through its `importInterface`: that is the channel's
 * business, in ole32.
 *
 * The rules of ownership are COM's. An [in] value belongs to the caller and
 * is freed by the stub once the call returns; an [out] value belongs to
 * whoever receives it, so the stub frees its copy after taking it apart and
 * the caller's side is written with a fresh one; an [in, out] value is freed
 * on the caller's side before the new one is written over it.
 */

import { HKEY_CLASSES_ROOT } from '../advapi32/registry.js';
import { verifyGuestRange } from '../../../system/port.js';
import { formatGuid } from '../../../system/guid.js';
import {
    TKIND_ALIAS, TKIND_COCLASS, TKIND_DISPATCH, TKIND_ENUM, TKIND_INTERFACE, TKIND_RECORD,
    VT_BOOL, VT_BSTR, VT_CARRAY, VT_I1, VT_I2, VT_I4, VT_PTR, VT_R4, VT_R8, VT_SAFEARRAY,
    VT_UI1, VT_UI2, VT_UI4, VT_USERDEFINED, isImport, resolveReference, slotOf,
} from './typelib.js';
import { STDOLE_GUID, STDOLE_TYPES } from './sltg.js';
import { NO_ROOM } from '../kernel32/vfs.js';
import { decodeAnsi } from '../kernel32/locale.js';
import { safeArrayLayout } from '../common/safearray.js';
import { DISPPARAMS as DISPPARAMS_LAYOUT, VARIANT as VARIANT_LAYOUT } from '../common/variant.js';

export const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';
export const IID_IDISPATCH = '{00020400-0000-0000-C000-000000000046}';
export const IID_ICLASSFACTORY = '{00000001-0000-0000-C000-000000000046}';
export const IID_ITYPEINFO = '{00020401-0000-0000-C000-000000000046}';

/** The proxy/stub classes whose interfaces a type library describes. */
const PSOAINTERFACE = '{00020424-0000-0000-C000-000000000046}';
const PSDISPATCH = '{00020420-0000-0000-C000-000000000046}';

const VT_EMPTY = 0;
const VT_NULL = 1;
const VT_CY = 6;
const VT_DATE = 7;
const VT_DISPATCH = 9;
const VT_ERROR = 10;
const VT_VARIANT = 12;
const VT_UNKNOWN = 13;
const VT_DECIMAL = 14;
const VT_I8 = 20;
const VT_UI8 = 21;
const VT_INT = 22;
const VT_UINT = 23;
const VT_VOID = 24;
const VT_HRESULT = 25;
const VT_LPSTR = 30;
const VT_LPWSTR = 31;
const VT_ARRAY = 0x2000;
const VT_BYREF = 0x4000;
const VT_TYPEMASK = 0xfff;

const TYPEFLAG_FDUAL = 0x40;

export const PARAMFLAG_FIN = 1;
export const PARAMFLAG_FOUT = 2;

const FADF_BSTR = 0x100;
const FADF_UNKNOWN = 0x200;
const FADF_DISPATCH = 0x400;
const FADF_VARIANT = 0x800;

const LONGEST_STRING = 0x10000;
/** A type library made for 64-bit Windows, whose vtable offsets count quadwords. */
const SYS_WIN64 = 3;

/**
 * How one value travels. A `word` is copied as its bytes; everything else
 * points somewhere, and what it points at crosses in its place.
 *
 * @typedef {Object} WireType
 * @property {'word' | 'bstr' | 'lpstr' | 'lpwstr' | 'variant' | 'interface' | 'pointer'
 *     | 'record' | 'safearray' | 'array' | 'dispparams' | 'null' | 'unsupported'} kind
 * @property {number} [bytes]            A word's or a record's size.
 * @property {boolean} [float]           A word that is a floating-point number, which a
 *           64-bit call passes in an XMM register.
 * @property {WireType} [long]           A record's layout in a 64-bit process, where it
 *           differs: one with pointers in it (EXCEPINFO, or one a library describes).
 * @property {number} [align]            A record's alignment, where it was laid out here.
 * @property {string | null} [iid]       An interface's, when the type says.
 * @property {number} [iidFrom]          Else the parameter whose GUID names it.
 * @property {WireType} [to]             What a pointer or an array holds.
 * @property {{ offset: number, type: WireType }[]} [fields]
 *           The parts of a record that are not plain bytes.
 * @property {number} [countFrom]        The parameter that counts an array.
 * @property {string} [why]              Why an unsupported type is one.
 */

/**
 * @typedef {Object} ParameterWire
 * @property {string} name
 * @property {number} flags   PARAMFLAG_*.
 * @property {WireType} type
 */

/**
 * @typedef {Object} MethodDescription
 * @property {string} name
 * @property {number} slot
 * @property {ParameterWire[]} parameters
 * @property {string | null} unsupported  Why the method cannot cross, or null.
 */

/**
 * @typedef {Object} InterfaceDescription
 * @property {string} iid
 * @property {string} name
 * @property {(MethodDescription | null)[]} methods
 *           By vtable slot. IUnknown's three are null: a proxy answers them.
 */

/**
 * One process's memory and the services a value crossing into or out of it
 * needs there.
 *
 * @typedef {Object} MarshalSide
 * @property {import('../common/guest.js').Guest} guest  its memory, at its width: 8 in a
 *           64-bit process, whose pointers, the structures that hold them and the
 *           slots of its calls' arguments are quadwords
 * @property {(bytes: number) => number} allocate       Task memory.
 * @property {(address: number) => void} free
 * @property {(bytes: Uint8Array) => number} allocateBstr  From its content.
 * @property {(bstr: number) => void} freeBstr
 * @property {(vt: number, bounds: { elements: number, lower: number }[]) => number}
 *           createSafeArray  SafeArrayCreate, the bounds leftmost first.
 * @property {(array: number) => unknown} destroySafeArray  Answered once the
 *     array has released what it holds, which may be a call into the program.
 * @property {(pointer: number, iid: string, transfer: boolean) => Promise<any>}
 *           exportInterface  An interface pointer as the other side will know
 *           it. With `transfer`, the reference it carries goes with it;
 *           without, the channel takes one of its own.
 * @property {(reference: any, iid: string) => Promise<number>} importInterface
 *           A reference from the other side as a pointer here, holding one
 *           reference for whoever receives it.
 * @property {(pointer: number) => Promise<unknown>} releaseInterface
 * @property {(reference: any) => Promise<unknown>} releaseReference
 *           Return an export when its packet could not be built.
 */

/**
 * @typedef {Object} WireContext
 * @property {boolean} transfer   Whether an interface crossing takes its reference.
 * @property {(parameter: number) => string | null} iidOf
 *           The GUID a parameter holds, for an interface typed by another one.
 * @property {(parameter: number) => number} countOf
 * @property {{ type: WireType, address: number }[]} owned
 *           Blocks made along the way that no by-value word points at: the
 *           referent of a VT_BYREF variant.
 */

/** @param {number} bytes */
const integer = bytes=>/** @type {WireType} */ ({ kind: 'word', bytes });
/** @param {number} bytes */
const real = bytes=>/** @type {WireType} */ ({ kind: 'word', bytes, float: true });
/** @param {string} why */
const unsupported = why=>/** @type {WireType} */ ({ kind: 'unsupported', why });
/** @param {string | null} iid */
const iface = iid=>/** @type {WireType} */ ({ kind: 'interface', iid });
/** @param {WireType} to */
const pointerTo = to=>/** @type {WireType} */ ({ kind: 'pointer', to });

/** A GUID passed by reference, as REFIID and REFCLSID are. */
const REFGUID = pointerTo({ kind: 'record', bytes: 16, fields: [] });

/**
 * EXCEPINFO: three strings, and two words that point into the process that
 * filled it in and cross as nothing.
 */
const EXCEPINFO = /** @type {WireType} */ ({ kind: 'record', bytes: 32, fields: [
    { offset: 4, type: { kind: 'bstr' } },
    { offset: 8, type: { kind: 'bstr' } },
    { offset: 12, type: { kind: 'bstr' } },
    { offset: 20, type: { kind: 'null' } },
    { offset: 24, type: { kind: 'null' } },
], long: { kind: 'record', bytes: 64, fields: [
    { offset: 8, type: { kind: 'bstr' } },
    { offset: 16, type: { kind: 'bstr' } },
    { offset: 24, type: { kind: 'bstr' } },
    { offset: 40, type: { kind: 'null' } },
    { offset: 48, type: { kind: 'null' } },
] } });

/** The type of the value a VARTYPE names, inside a variant or an array. */
/** @param {number} vt @returns {WireType | null} */
function typeOfVartype(vt){
    switch (vt)
    {
        case VT_I1:
        case VT_UI1:
            return integer(1);
        case VT_I2:
        case VT_UI2:
        case VT_BOOL:
            return integer(2);
        case VT_I4:
        case VT_UI4:
        case VT_INT:
        case VT_UINT:
        case VT_ERROR:
        case VT_HRESULT:
            return integer(4);
        case VT_R4:
            return real(4);
        case VT_R8:
        case VT_DATE:
            return real(8);
        case VT_CY:
        case VT_I8:
        case VT_UI8:
            return integer(8);
        case VT_BSTR:
            return { kind: 'bstr' };
        case VT_UNKNOWN:
            return iface(IID_IUNKNOWN);
        case VT_DISPATCH:
            return iface(IID_IDISPATCH);
        case VT_VARIANT:
            return { kind: 'variant' };
        default:
            return null;
    }
}

/** @param {Uint8Array} bytes @param {number} at */
const u16Of = (bytes, at)=>bytes[at] | (bytes[at + 1] << 8);
/** @param {Uint8Array} bytes @param {number} at */
const u32Of = (bytes, at)=>(bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16)
    | (bytes[at + 3] << 24)) >>> 0;
/** @param {number} value */
const le32 = value=>Uint8Array.of(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff,
    (value >>> 24) & 0xff);
/** @param {Uint8Array} bytes @param {number} at @param {number} value */
const put32In = (bytes, at, value)=>bytes.set(le32(value), at);

/**
 * Where a process of one width keeps what crosses: its pointer, and with it the
 * structures that hold pointers -- a VARIANT (its value at 8 either way, room for
 * two pointers after), a SAFEARRAY, a DISPPARAMS -- and the slot each argument of
 * a call takes: a dword on a 32-bit stack, a quadword in a 64-bit frame, where a
 * value larger than a quadword, or of an odd size, is passed by a pointer to a
 * copy, as the x64 convention passes it.
 *
 * @typedef {Object} Layout
 * @property {4 | 8} pointer
 * @property {number} variant
 * @property {4 | 8} slot
 * @property {import('../common/safearray.js').SafeArrayLayout} safeArray  The process's SAFEARRAY,
 *           oleaut32's own: pvData's offset, rgsabound's
 * @property {{ named: number, count: number, namedCount: number, size: number }} dispParams
 * @property {(bytes: Uint8Array, at: number) => number} read  A pointer where it is stored.
 * @property {(value: number) => Uint8Array} bytes  A pointer as it is stored.
 */


/** @type {Map<number, Layout>} */
const layouts = new Map();

/**
 * @param {number} [pointerSize]  4 or 8
 * @returns {Layout}
 */
export function layoutOf(pointerSize = 4){
    const known = layouts.get(pointerSize);
    if (known)
    {
        return known;
    }
    const long = pointerSize === 8;
    const dispParams = DISPPARAMS_LAYOUT.at(pointerSize);
    /** @type {Layout} */
    const layout = Object.freeze({
        pointer: long ? 8 : 4,
        variant: VARIANT_LAYOUT.sizeOf(pointerSize),
        slot: long ? 8 : 4,
        safeArray: safeArrayLayout(pointerSize),
        dispParams: Object.freeze({ named: dispParams.rgdispidNamedArgs,
            count: dispParams.cArgs, namedCount: dispParams.cNamedArgs, size: dispParams.SIZE }),
        read: long
            ? (/** @type {Uint8Array} */ bytes, /** @type {number} */ at)=>u32Of(bytes, at)
                + u32Of(bytes, at + 4) * 2 ** 32
            : u32Of,
        bytes: long
            ? (/** @type {number} */ value)=>Uint8Array.of(...le32(value % 2 ** 32),
                ...le32(Math.floor(value / 2 ** 32)))
            : le32,
    });
    layouts.set(pointerSize, layout);
    return layout;
}

const NARROW = layoutOf(4);

/** A record as a process of the layout's width lays it out. @param {WireType} type @param {Layout} layout */
const recordIn = (type, layout)=>(layout.pointer === 8 && type.long ? type.long : type);

/**
 * Where a value of `type` is aligned in a record at a width: on its own size up
 * to eight, a pointer on a pointer's, a record on its most aligned member's.
 *
 * @param {WireType} type @param {Layout} layout
 * @returns {number}
 */
const alignOf = (type, layout)=>{
    switch (type.kind)
    {
        case 'word':
            return Math.min(/** @type {number} */ (type.bytes), 8);
        case 'record':
            return recordIn(type, layout).align ?? 4;
        case 'variant':
            return 8;
        default:
            return layout.pointer;
    }
};

/**
 * A record's members laid out at a width as a compiler of that width lays them:
 * each on its alignment, the whole a multiple of the largest. What the record
 * holds beyond plain bytes is kept as its fields.
 *
 * @param {WireType[]} members @param {Layout} layout
 * @returns {{ bytes: number, align: number, fields: { offset: number, type: WireType }[] }}
 */
const layOut = (members, layout)=>{
    let at = 0;
    let align = 1;
    const fields = [];
    for (const type of members)
    {
        const own = alignOf(type, layout);
        at = Math.ceil(at / own) * own;
        align = Math.max(align, own);
        if (carries(type))
        {
            fields.push({ offset: at, type });
        }
        at += sizeOf(type, layout);
    }
    return { bytes: Math.ceil(at / align) * align, align, fields };
};

/**
 * Whether a record's member is more than bytes to copy: what points somewhere,
 * or a record that holds such a thing.
 *
 * @param {WireType} type
 */
const carries = type=>type.kind !== 'word' && !(type.kind === 'record' && !type.fields?.length
    && !type.long?.fields?.length);

/**
 * A value's size where it is stored.
 *
 * @param {WireType} type @param {Layout} [layout]
 */
export function sizeOf(type, layout = NARROW){
    switch (type.kind)
    {
        case 'word':
            return /** @type {number} */ (type.bytes);
        case 'record':
            return /** @type {number} */ (recordIn(type, layout).bytes);
        case 'variant':
            return layout.variant;
        default:
            return layout.pointer;
    }
}

/**
 * Whether a value is passed by a pointer to a copy of it rather than in its
 * slot: in a 64-bit frame, one larger than a quadword or of a size no register
 * holds whole.
 *
 * @param {WireType} type @param {Layout} layout
 */
const byReference = (type, layout)=>layout.slot === 8
    && (type.kind === 'variant' || type.kind === 'record')
    && ![1, 2, 4, 8].includes(sizeOf(type, layout));

/**
 * A value's size in a call's frame: whole slots, a byte or a short widened to
 * one; a 64-bit frame's slot holds anything, a value too large for it by
 * reference.
 *
 * @param {WireType} type @param {Layout} layout
 */
const stackSize = (type, layout)=>(layout.slot === 8 ? 8 : (sizeOf(type, layout) + 3) & ~3);

/** @param {number[]} words */
function bytesOfWords(words){
    const bytes = new Uint8Array(words.length * 4);
    words.forEach((value, index)=>put32In(bytes, index * 4, value >>> 0));
    return bytes;
}

/** @param {Uint8Array} bytes */
function wordsOfBytes(bytes){
    const words = [];
    for (let at = 0; at < bytes.length; at += 4)
    {
        words.push(u32Of(bytes, at));
    }
    return words;
}

/**
 * The wire types of one library's types.
 *
 * @param {import('./typelib.js').TypeLibrary} library
 */
function libraryTypes(library){
    /**
     * @param {import('./typelib.js').TypeDescription} type
     * @param {Set<number>} [seen]  References being resolved, against a cycle.
     * @returns {WireType}
     */
    const wireOf = (type, seen = new Set())=>{
        const plain = typeOfVartype(type.vt);
        if (plain)
        {
            return plain;
        }
        switch (type.vt)
        {
            case VT_LPSTR:
                return { kind: 'lpstr' };
            case VT_LPWSTR:
                return { kind: 'lpwstr' };
            case VT_SAFEARRAY:
                return { kind: 'safearray' };
            case VT_PTR: {
                if (!type.element)
                {
                    return unsupported('a pointer to nothing');
                }
                const to = wireOf(type.element, seen);
                // An interface is named by its type; a pointer to it is the
                // interface pointer itself, the one word that crosses.
                if (to.kind === 'record' && to.iid !== undefined)
                {
                    return iface(to.iid);
                }
                if (to.kind === 'unsupported')
                {
                    return to;
                }
                return pointerTo(to);
            }
            case VT_CARRAY: {
                const array = type.array;
                const element = array ? wireOf(array.element, seen) : null;
                if (!array || !element || element.kind !== 'word')
                {
                    return unsupported('a C array of anything but numbers');
                }
                const count = array.bounds.reduce((product, bound)=>product * bound.elements, 1);
                return { kind: 'record', bytes: count * /** @type {number} */ (element.bytes),
                    fields: [] };
            }
            case VT_USERDEFINED:
                return userDefined(type.hreftype, seen);
            case VT_VOID:
                return unsupported('an untyped pointer');
            default:
                return unsupported(`VARTYPE ${type.vt}`);
        }
    };

    /**
     * A named type. An interface comes back as a record carrying its IID --
     * never a value on its own, only behind the pointer that makes it one.
     *
     * @param {number} hreftype @param {Set<number>} seen
     * @returns {WireType}
     */
    const userDefined = (hreftype, seen)=>{
        const reference = resolveReference(library, hreftype);
        if (!reference || seen.has(hreftype))
        {
            return unsupported(`an unresolved type (${hreftype})`);
        }
        if (isImport(reference))
        {
            const stdole = reference.library.guid?.toUpperCase() === STDOLE_GUID
                ? STDOLE_TYPES[reference.typeIndex] : undefined;
            if (stdole?.name === 'GUID')
            {
                return { kind: 'record', bytes: 16, fields: [] };
            }
            const iid = reference.guid ?? stdole?.guid ?? null;
            if ((reference.kind === TKIND_INTERFACE || reference.kind === TKIND_DISPATCH) && iid)
            {
                return { kind: 'record', bytes: 4, iid };
            }
            return unsupported(`a type of another library (${reference.library.name})`);
        }
        const within = new Set(seen).add(hreftype);
        switch (reference.kind)
        {
            case TKIND_ENUM:
                return integer(4);
            case TKIND_ALIAS:
                return reference.alias
                    ? wireOf(reference.alias, within)
                    : unsupported(`the alias ${reference.name}`);
            case TKIND_INTERFACE:
            case TKIND_DISPATCH:
                return { kind: 'record', bytes: 4, iid: reference.guid };
            case TKIND_COCLASS: {
                const primary = reference.implementedTypes.find(entry=>(entry.flags & 1) !== 0)
                    ?? reference.implementedTypes[0];
                return primary
                    ? userDefined(primary.hreftype, within)
                    : unsupported(`the coclass ${reference.name}`);
            }
            case TKIND_RECORD: {
                /** @type {WireType[]} */
                const members = [];
                /** @type {{ offset: number, type: WireType }[]} */
                const fields = [];
                for (const variable of reference.variables)
                {
                    const type = wireOf(variable.type, within);
                    if (type.kind === 'unsupported')
                    {
                        return unsupported(`${reference.name}.${variable.name}: ${type.why}`);
                    }
                    members.push(type);
                    if (carries(type))
                    {
                        fields.push({ offset: variable.offset, type });
                    }
                }
                // The library's offsets and size are its own width's. A process
                // of the other loads it where no library of its width is
                // registered, and lays the record out for itself, as Windows
                // does: a pointer there is another size.
                const wide = library.sysKind === SYS_WIN64;
                const stored = { bytes: reference.instanceSize, fields,
                    align: reference.alignment || layOut(members, layoutOf(wide ? 8 : 4)).align };
                const other = layOut(members, layoutOf(wide ? 4 : 8));
                const [narrow, long] = wide ? [other, stored] : [stored, other];
                return { kind: 'record', ...narrow, long: { kind: 'record', ...long } };
            }
            default:
                return unsupported(`the type ${reference.name}`);
        }
    };

    return { wireOf };
}

/** IUnknown's three slots, which a proxy answers itself. */
const UNKNOWN_SLOTS = 3;

/**
 * IDispatch's four, as oleaut32's own proxy sends them. GetTypeInfo's
 * ITypeInfo is handed over within a process (`remote.js`, an agile type
 * object); between processes it has a proxy of its own, which this build
 * does not make, and the caller is given none.
 *
 * @type {MethodDescription[]}
 */
const DISPATCH_METHODS = [
    { name: 'GetTypeInfoCount', slot: 3, unsupported: null, parameters: [
        { name: 'pctinfo', flags: PARAMFLAG_FOUT, type: pointerTo(integer(4)) },
    ] },
    { name: 'GetTypeInfo', slot: 4, unsupported: null, parameters: [
        { name: 'iTInfo', flags: PARAMFLAG_FIN, type: integer(4) },
        { name: 'lcid', flags: PARAMFLAG_FIN, type: integer(4) },
        { name: 'ppTInfo', flags: PARAMFLAG_FOUT, type: pointerTo(iface(IID_ITYPEINFO)) },
    ] },
    { name: 'GetIDsOfNames', slot: 5, unsupported: null, parameters: [
        { name: 'riid', flags: PARAMFLAG_FIN, type: REFGUID },
        { name: 'rgszNames', flags: PARAMFLAG_FIN,
            type: { kind: 'array', to: { kind: 'lpwstr' }, countFrom: 2 } },
        { name: 'cNames', flags: PARAMFLAG_FIN, type: integer(4) },
        { name: 'lcid', flags: PARAMFLAG_FIN, type: integer(4) },
        { name: 'rgDispId', flags: PARAMFLAG_FOUT,
            type: { kind: 'array', to: integer(4), countFrom: 2 } },
    ] },
    { name: 'Invoke', slot: 6, unsupported: null, parameters: [
        { name: 'dispIdMember', flags: PARAMFLAG_FIN, type: integer(4) },
        { name: 'riid', flags: PARAMFLAG_FIN, type: REFGUID },
        { name: 'lcid', flags: PARAMFLAG_FIN, type: integer(4) },
        { name: 'wFlags', flags: PARAMFLAG_FIN, type: integer(2) },
        { name: 'pDispParams', flags: PARAMFLAG_FIN | PARAMFLAG_FOUT,
            type: { kind: 'dispparams' } },
        { name: 'pVarResult', flags: PARAMFLAG_FOUT, type: pointerTo({ kind: 'variant' }) },
        { name: 'pExcepInfo', flags: PARAMFLAG_FOUT, type: pointerTo(EXCEPINFO) },
        { name: 'puArgErr', flags: PARAMFLAG_FOUT, type: pointerTo(integer(4)) },
    ] },
];

const IID_IOLEWINDOW = '{00000114-0000-0000-C000-000000000046}';
const IID_IOLECLIENTSITE = '{00000118-0000-0000-C000-000000000046}';
const IID_IMONIKER = '{0000000F-0000-0000-C000-000000000046}';
const IID_IOLECONTAINER = '{0000011B-0000-0000-C000-000000000046}';

/**
 * IOleWindow's two methods, which IOleClientSite's callers and the in-place
 * interfaces after it start with; ole32's own proxy/stub marshals both.
 *
 * @type {MethodDescription[]}
 */
const OLE_WINDOW_METHODS = [
    { name: 'GetWindow', slot: 3, unsupported: null, parameters: [
        { name: 'phwnd', flags: PARAMFLAG_FOUT, type: pointerTo(integer(4)) },
    ] },
    { name: 'ContextSensitiveHelp', slot: 4, unsupported: null, parameters: [
        { name: 'fEnterMode', flags: PARAMFLAG_FIN, type: integer(4) },
    ] },
];

/** @type {MethodDescription[]} */
const OLE_CLIENT_SITE_METHODS = [
    { name: 'SaveObject', slot: 3, unsupported: null, parameters: [] },
    { name: 'GetMoniker', slot: 4, unsupported: null, parameters: [
        { name: 'dwAssign', flags: PARAMFLAG_FIN, type: integer(4) },
        { name: 'dwWhichMoniker', flags: PARAMFLAG_FIN, type: integer(4) },
        { name: 'ppmk', flags: PARAMFLAG_FOUT, type: pointerTo(iface(IID_IMONIKER)) },
    ] },
    { name: 'GetContainer', slot: 5, unsupported: null, parameters: [
        { name: 'ppContainer', flags: PARAMFLAG_FOUT, type: pointerTo(iface(IID_IOLECONTAINER)) },
    ] },
    { name: 'ShowObject', slot: 6, unsupported: null, parameters: [] },
    { name: 'OnShowWindow', slot: 7, unsupported: null, parameters: [
        { name: 'fShow', flags: PARAMFLAG_FIN, type: integer(4) },
    ] },
    { name: 'RequestNewObjectLayout', slot: 8, unsupported: null, parameters: [] },
];

/** The interfaces every proxy knows without a library. */
/** @type {Map<string, InterfaceDescription>} */
const BUILT_IN = new Map([
    [IID_IUNKNOWN, { iid: IID_IUNKNOWN, name: 'IUnknown', methods: [null, null, null] }],
    [IID_IDISPATCH, { iid: IID_IDISPATCH, name: 'IDispatch',
        methods: [null, null, null, ...DISPATCH_METHODS] }],
    [IID_ICLASSFACTORY, { iid: IID_ICLASSFACTORY, name: 'IClassFactory', methods: [
        null, null, null,
        { name: 'CreateInstance', slot: 3, unsupported: null, parameters: [
            { name: 'pUnkOuter', flags: PARAMFLAG_FIN, type: iface(IID_IUNKNOWN) },
            { name: 'riid', flags: PARAMFLAG_FIN, type: REFGUID },
            { name: 'ppvObject', flags: PARAMFLAG_FOUT,
                type: pointerTo({ kind: 'interface', iid: null, iidFrom: 1 }) },
        ] },
        { name: 'LockServer', slot: 4, unsupported: null, parameters: [
            { name: 'fLock', flags: PARAMFLAG_FIN, type: integer(4) },
        ] },
    ] }],
    [IID_IOLEWINDOW, { iid: IID_IOLEWINDOW, name: 'IOleWindow',
        methods: [null, null, null, ...OLE_WINDOW_METHODS] }],
    [IID_IOLECLIENTSITE, { iid: IID_IOLECLIENTSITE, name: 'IOleClientSite',
        methods: [null, null, null, ...OLE_CLIENT_SITE_METHODS] }],
]);

/**
 * An interface's methods from the type that describes it: its bases' first,
 * then its own, each at the slot its vtable offset names.
 *
 * @param {import('./typelib.js').TypeLibrary} library
 * @param {import('./typelib.js').TypeInfoDescription} type
 * @returns {InterfaceDescription}
 */
export function describeType(library, type){
    const { wireOf } = libraryTypes(library);
    /** @type {(MethodDescription | null)[]} */
    const methods = [];

    /** @param {import('./typelib.js').TypeInfoDescription} described @param {number} depth */
    const add = (described, depth)=>{
        const base = described.implementedTypes[0];
        const reference = base ? resolveReference(library, base.hreftype) : null;
        if (reference && isImport(reference))
        {
            const guid = reference.guid ?? (reference.library.guid?.toUpperCase() === STDOLE_GUID
                ? STDOLE_TYPES[reference.typeIndex]?.guid : null);
            BUILT_IN.get(guid ?? '')?.methods.forEach((method, slot)=>{
                methods[slot] = method;
            });
        }
        else if (reference && depth < 16)
        {
            add(reference, depth + 1);
        }
        const dual = (described.flags & TYPEFLAG_FDUAL) !== 0;
        if (described.kind === TKIND_DISPATCH && !dual)
        {
            // A dispinterface has no vtable of its own: it is IDispatch.
            BUILT_IN.get(IID_IDISPATCH)?.methods.forEach((method, slot)=>{
                methods[slot] = method;
            });
            return;
        }
        for (const fn of described.functions)
        {
            const slot = slotOf(library, fn);
            const parameters = fn.parameters.map((parameter, index)=>({
                name: parameter.name ?? `argument ${index}`,
                flags: (parameter.flags & (PARAMFLAG_FIN | PARAMFLAG_FOUT)) || PARAMFLAG_FIN,
                type: wireOf(parameter.type),
            }));
            const refused = parameters.find(parameter=>parameter.type.kind === 'unsupported'
                || (parameter.type.kind === 'record' && parameter.type.iid !== undefined));
            methods[slot] = {
                name: fn.name ?? `slot ${slot}`,
                slot,
                parameters,
                unsupported: refused
                    ? `${refused.name}: ${refused.type.why ?? 'an interface passed by value'}`
                    : fn.callingConvention !== 4 ? 'not stdcall' : null,
            };
        }
    };
    add(type, 0);
    for (let slot = 0; slot < UNKNOWN_SLOTS; slot++)
    {
        methods[slot] = null;
    }
    return { iid: type.guid ?? '', name: type.name, methods };
}

/**
 * @typedef {Object} CatalogHost
 * @property {{ root: (id: number) => any, open: (key: any, path: string) => any,
 *     getValue: (key: any, name: string) => { data: Uint8Array } | null,
 *     subkeys?: (key: any) => string[] }} [hive]
 * @property {(path: string, index: number) =>
 *     ReturnType<typeof import('./library-file.js').readLibrary>} readLibrary
 * @property {4 | 8} [pointerSize]  8 loads a library registered for `win64` before `win32`.
 */

/**
 * Which interfaces a process can send across, and how: the built-in three,
 * and every one the registry says a type library describes.
 *
 * @param {CatalogHost} host
 */
export function createInterfaceCatalog(host){
    /** @type {Map<string, Promise<InterfaceDescription | null>>} */
    const known = new Map();
    /** @type {Map<string, Promise<import('./typelib.js').TypeLibrary | null>>} */
    const libraries = new Map();

    /** @param {string} path @returns {string | null} */
    const text = path=>{
        const hive = host.hive;
        const root = hive?.root(HKEY_CLASSES_ROOT);
        const slash = path.lastIndexOf('|');
        const key = root ? hive?.open(root, path.slice(0, slash)) : null;
        const value = key ? hive?.getValue(key, path.slice(slash + 1)) : null;
        if (!value)
        {
            return null;
        }
        const end = value.data.indexOf(0);
        return decodeAnsi(end < 0 ? value.data : value.data.subarray(0, end));
    };

    /** @param {string} file @returns {Promise<import('./typelib.js').TypeLibrary | null>} */
    const library = file=>{
        const cached = libraries.get(file.toLowerCase());
        if (cached)
        {
            return cached;
        }
        const loading = (async()=>{
            const indexed = /^(.*)\\(\d+)$/.exec(file);
            let made = await host.readLibrary(file, 1);
            if (made === null && indexed)
            {
                made = await host.readLibrary(indexed[1], Number(indexed[2]));
            }
            return made === NO_ROOM ? null : made;
        })().catch(()=>null);
        libraries.set(file.toLowerCase(), loading);
        return loading;
    };

    /**
     * @param {string} iid
     * @returns {Promise<InterfaceDescription | null>}
     */
    const lookUp = async iid=>{
        const proxy = text(`Interface\\${iid}\\ProxyStubClsid32|`)
            ?? text(`Interface\\${iid}\\ProxyStubClsid|`);
        const libid = text(`Interface\\${iid}\\TypeLib|`);
        if (!libid || (proxy && ![PSOAINTERFACE, PSDISPATCH].includes(proxy.toUpperCase())))
        {
            return null;
        }
        const version = text(`Interface\\${iid}\\TypeLib|Version`) ?? '1.0';
        const platforms = host.pointerSize === 8 ? ['win64', 'win32'] : ['win32'];
        const file = platforms.flatMap(platform=>['0', '9', '409'].map(lcid=>
            text(`TypeLib\\${libid}\\${version}\\${lcid}\\${platform}|`))).find(Boolean);
        const loaded = file ? await library(file) : null;
        const type = loaded?.typeInfos.find(candidate=>
            candidate.guid?.toUpperCase() === iid.toUpperCase());
        return loaded && type ? describeType(loaded, type) : null;
    };

    return {
        /**
         * How calls through an interface travel; null when nothing describes it.
         *
         * @param {string} iid  Canonical form.
         * @returns {Promise<InterfaceDescription | null>}
         */
        describe(iid){
            const builtIn = BUILT_IN.get(iid);
            if (builtIn)
            {
                return Promise.resolve(builtIn);
            }
            let found = known.get(iid);
            if (!found)
            {
                found = lookUp(iid);
                known.set(iid, found);
            }
            return found;
        },
    };
}

/**
 * Values in and out of one side's memory.
 *
 * @param {MarshalSide} side
 */
function createWire(side){
    const { guest } = side;
    const layout = layoutOf(guest.pointerSize);
    // Until the packet is complete, the channel owns every reference it
    // exported. On failure it must return even those in a partial record.
    /** @type {any[] | undefined} */
    let references;
    let transfers = 0;
    /** @param {unknown} error @returns {Promise<never>} */
    const rollback = async error=>{
        for (const reference of references ?? [])
        {
            await side.releaseReference(reference);
        }
        throw error;
    };

    // The array destructor and the owners of BYREF cells release the
    // original interfaces themselves. Take independent references for those.
    /** @param {WireContext} context */
    const borrowed = context=>context.transfer ? { ...context, transfer: false } : context;

    /** @param {WireType} type */
    const size = type=>sizeOf(type, layout);
    /** A guest address or bytes already owned by the call. @typedef {number | Uint8Array} Stored */
    /** @param {Stored} bytes @param {number} [at] */
    const pointerIn = (bytes, at = 0)=>typeof bytes === 'number'
        ? guest.ptr(bytes + at) : layout.read(bytes, at);
    /** @param {Stored} bytes @param {number} offset @param {number} length */
    const fieldAt = (bytes, offset, length)=>typeof bytes === 'number'
        ? bytes + offset : bytes.subarray(offset, offset + length);
    /** Only payloads that must survive a wait. @param {Stored} bytes @param {number} length
     * @param {number} [offset] */
    const keep = (bytes, length, offset = 0)=>{
        if (typeof bytes !== 'number')
        {
            return bytes.slice(offset, offset + length);
        }
        // Fill the packet field itself, even when it spans several frames.
        const field = new Uint8Array(length);
        guest.snapshot(bytes + offset, length, field);
        return field;
    };
    /** @param {Stored} bytes */
    const variantType = bytes=>{
        if (typeof bytes !== 'number')
        {
            return u16Of(bytes, 0);
        }
        verifyGuestRange(guest, bytes, layout.variant);
        return guest.u16(bytes);
    };
    const VARIANT = layout.variant;
    const SAFEARRAY = layout.safeArray;
    const DISPPARAMS = layout.dispParams;
    /**
     * A string's bytes before its terminator, at most LONGEST_STRING of them,
     * kept: they cross after the call that read them.
     *
     * @param {number} address @param {boolean} wide
     */
    const stringOf = (address, wide)=>{
        const length = guest.stringByteLength(address, wide, LONGEST_STRING);
        return guest.snapshot(address, length, new Uint8Array(length));
    };

    /** @param {number} address */
    const bstrOf = address=>guest.snapshot(address, guest.u32(address - 4));

    /**
     * The element type of an array that says what it holds.
     *
     * @param {number} features @param {number} elementBytes
     * @returns {number}
     */
    const vartypeOfArray = (features, elementBytes)=>{
        if (features & FADF_BSTR)
        {
            return VT_BSTR;
        }
        if (features & FADF_UNKNOWN)
        {
            return VT_UNKNOWN;
        }
        if (features & FADF_DISPATCH)
        {
            return VT_DISPATCH;
        }
        if (features & FADF_VARIANT)
        {
            return VT_VARIANT;
        }
        return ({ 1: VT_UI1, 2: VT_I2, 4: VT_I4, 8: VT_R8 })[elementBytes] ?? VT_EMPTY;
    };

    /**
     * Read pointers and tags before the first wait. Copy only payloads crossing
     * to the other side, directly into the bytes the wire keeps.
     *
     * @param {WireType} type @param {Stored} bytes  The value as stored.
     * @param {WireContext} context
     * @returns {Promise<any>}
     */
    const decode = async(type, bytes, context)=>{
        switch (type.kind)
        {
            case 'word':
                return keep(bytes, size(type));
            case 'null':
                return null;
            case 'bstr': {
                const at = pointerIn(bytes);
                return at === 0 ? null : bstrOf(at);
            }
            case 'lpstr':
            case 'lpwstr': {
                const at = pointerIn(bytes);
                return at === 0 ? null : stringOf(at, type.kind === 'lpwstr');
            }
            case 'interface': {
                const at = pointerIn(bytes);
                if (at === 0)
                {
                    return null;
                }
                const iid = type.iid ?? context.iidOf(type.iidFrom ?? -1) ?? IID_IUNKNOWN;
                const reference = await side.exportInterface(at, iid, context.transfer);
                (references ??= []).push(reference);
                if (context.transfer)
                {
                    transfers++;
                }
                return { iid, reference };
            }
            case 'pointer': {
                const at = pointerIn(bytes);
                const to = /** @type {WireType} */ (type.to);
                return at === 0
                    ? null
                    : { value: await decode(to, at, context) };
            }
            case 'record': {
                const record = recordIn(type, layout);
                const raw = keep(bytes, size(type));
                const fields = [];
                for (const field of record.fields ?? [])
                {
                    fields.push(await decode(field.type,
                        raw.subarray(field.offset, field.offset + size(field.type)), context));
                }
                return { raw, fields };
            }
            case 'array': {
                const at = pointerIn(bytes);
                const to = /** @type {WireType} */ (type.to);
                if (at === 0)
                {
                    return null;
                }
                const count = context.countOf(type.countFrom ?? -1);
                const elements = [];
                for (let index = 0; index < count; index++)
                {
                    elements.push(await decode(to, at + index * size(to),
                        context));
                }
                return elements;
            }
            case 'variant':
                return decodeVariant(bytes, context);
            case 'safearray':
                return decodeArray(pointerIn(bytes), context);
            case 'dispparams': {
                const at = pointerIn(bytes);
                if (at === 0)
                {
                    return null;
                }
                const count = guest.u32(at + DISPPARAMS.count);
                const named = guest.u32(at + DISPPARAMS.namedCount);
                const variants = guest.ptr(at);
                const ids = guest.ptr(at + DISPPARAMS.named);
                const args = [];
                for (let index = 0; index < count; index++)
                {
                    args.push(await decodeVariant(variants + index * VARIANT,
                        context));
                }
                return { args, named: Array.from({ length: named }, (_, index)=>guest.u32(ids
                    + index * 4)) };
            }
            default:
                throw new Error(`cannot marshal ${type.why ?? type.kind}`);
        }
    };

    /** @param {Stored} bytes @param {WireContext} context */
    const decodeVariant = async(bytes, context)=>{
        const vt = variantType(bytes);
        const base = vt & VT_TYPEMASK;
        if (base === VT_DECIMAL && (vt & VT_BYREF) === 0)
        {
            return { vt, raw: keep(bytes, VARIANT) };
        }
        if (vt & VT_ARRAY)
        {
            const at = (vt & VT_BYREF) ? guest.ptr(pointerIn(bytes, 8)) : pointerIn(bytes, 8);
            return { vt, value: await decodeArray(at, context) };
        }
        if (base === VT_EMPTY || base === VT_NULL)
        {
            return { vt };
        }
        const type = typeOfVartype(base);
        if (!type || (base === VT_VARIANT && (vt & VT_BYREF) === 0))
        {
            throw new Error(`cannot marshal a variant of VARTYPE ${vt}`);
        }
        if (vt & VT_BYREF)
        {
            // No referent at all is apart from one that holds nothing -- a
            // BSTR* at a NULL string: the callee is handed a cell either way
            // but the first, as COM hands it.
            const at = pointerIn(bytes, 8);
            return at === 0 ? { vt, value: null, absent: true }
                : { vt, value: await decode(type, at, borrowed(context)) };
        }
        return { vt, value: await decode(type, fieldAt(bytes, 8, size(type)), context) };
    };

    /** @param {number} at @param {WireContext} context */
    const decodeArray = async(at, context)=>{
        if (at === 0)
        {
            return null;
        }
        const dims = guest.u16(at);
        const features = guest.u16(at + 2);
        const elementBytes = guest.u32(at + 4);
        const bounds = [];
        let count = 1;
        for (let index = 0; index < dims; index++)
        {
            const bound = at + SAFEARRAY.BOUNDS + index * 8;
            bounds.push({ elements: guest.u32(bound), lower: guest.i32(bound + 4) });
            count *= guest.u32(bound);
        }
        const vt = vartypeOfArray(features, elementBytes);
        const type = typeOfVartype(vt);
        const data = guest.ptr(at + SAFEARRAY.DATA);
        if (!type || type.kind === 'word')
        {
            // A copy: the elements cross to the other side after the call that read them.
            return { vt, bounds, data: guest.snapshot(data, count * elementBytes) };
        }
        if (elementBytes < size(type))
        {
            throw new RangeError('a SAFEARRAY element is shorter than its type');
        }
        const elements = [];
        const held = borrowed(context);
        for (let index = 0; index < count; index++)
        {
            elements.push(await decode(type, data + index * elementBytes, held));
        }
        return { vt, bounds, elements };
    };

    /**
     * A value put into memory: the bytes it is stored as, with whatever it
     * points at made first.
     *
     * @param {WireType} type @param {any} wire @param {WireContext} context
     * @returns {Promise<Uint8Array>}
     */
    const encode = async(type, wire, context)=>{
        switch (type.kind)
        {
            case 'word': {
                const out = new Uint8Array(/** @type {number} */ (type.bytes));
                out.set(wire.subarray(0, out.length));
                return out;
            }
            case 'null':
                return new Uint8Array(layout.pointer);
            case 'bstr':
                return layout.bytes(wire === null ? 0 : side.allocateBstr(wire));
            case 'lpstr':
            case 'lpwstr': {
                if (wire === null)
                {
                    return new Uint8Array(layout.pointer);
                }
                const unit = type.kind === 'lpwstr' ? 2 : 1;
                const at = side.allocate(wire.length + unit);
                guest.setBytes(at, wire);
                guest.fill(at + wire.length, 0, unit);
                return layout.bytes(at);
            }
            case 'interface':
                return layout.bytes(wire === null
                    ? 0
                    : await side.importInterface(wire.reference, wire.iid));
            case 'pointer': {
                if (wire === null)
                {
                    return new Uint8Array(layout.pointer);
                }
                const to = /** @type {WireType} */ (type.to);
                const at = side.allocate(size(to));
                guest.setBytes(at, await encode(to, wire.value, context));
                return layout.bytes(at);
            }
            case 'record': {
                const out = wire.raw.slice();
                for (const [index, field] of (recordIn(type, layout).fields ?? []).entries())
                {
                    out.set(await encode(field.type, wire.fields[index], context), field.offset);
                }
                return out;
            }
            case 'array': {
                if (wire === null)
                {
                    return new Uint8Array(layout.pointer);
                }
                const to = /** @type {WireType} */ (type.to);
                const at = side.allocate(Math.max(wire.length, 1) * size(to));
                for (const [index, element] of wire.entries())
                {
                    guest.setBytes(at + index * size(to), await encode(to, element, context));
                }
                return layout.bytes(at);
            }
            case 'variant':
                return encodeVariant(wire, context);
            case 'safearray':
                return layout.bytes(await encodeArray(wire, context));
            case 'dispparams': {
                if (wire === null)
                {
                    return new Uint8Array(layout.pointer);
                }
                const args = side.allocate(Math.max(wire.args.length, 1) * VARIANT);
                for (const [index, argument] of wire.args.entries())
                {
                    guest.setBytes(args + index * VARIANT,
                        await encodeVariant(argument, context));
                }
                const named = side.allocate(Math.max(wire.named.length, 1) * 4);
                guest.setBytes(named, bytesOfWords(wire.named));
                const head = side.allocate(DISPPARAMS.size);
                const block = new Uint8Array(DISPPARAMS.size);
                block.set(layout.bytes(args), 0);
                block.set(layout.bytes(named), DISPPARAMS.named);
                put32In(block, DISPPARAMS.count, wire.args.length);
                put32In(block, DISPPARAMS.namedCount, wire.named.length);
                guest.setBytes(head, block);
                return layout.bytes(head);
            }
            default:
                throw new Error(`cannot marshal ${type.why ?? type.kind}`);
        }
    };

    /** @param {any} wire @param {WireContext} context */
    const encodeVariant = async(wire, context)=>{
        if (wire.raw)
        {
            return wire.raw.slice();
        }
        const out = new Uint8Array(VARIANT);
        out[0] = wire.vt & 0xff;
        out[1] = wire.vt >> 8;
        const base = wire.vt & VT_TYPEMASK;
        if (wire.vt & VT_ARRAY)
        {
            const array = await encodeArray(wire.value, context);
            if (wire.vt & VT_BYREF)
            {
                const cell = side.allocate(layout.pointer);
                guest.setBytes(cell, layout.bytes(array));
                context.owned.push({ type: { kind: 'safearray' }, address: cell });
                out.set(layout.bytes(cell), 8);
            }
            else
            {
                out.set(layout.bytes(array), 8);
            }
            return out;
        }
        const type = typeOfVartype(base);
        if (!type || base === VT_EMPTY || base === VT_NULL)
        {
            return out;
        }
        if (wire.vt & VT_BYREF)
        {
            if (wire.absent)
            {
                return out;
            }
            // Nothing a byref variant is cleared by frees what it points at,
            // so the block is the stub's to give back.
            const cell = side.allocate(size(type));
            guest.setBytes(cell, await encode(type, wire.value, context));
            context.owned.push({ type, address: cell });
            out.set(layout.bytes(cell), 8);
            return out;
        }
        out.set(await encode(type, wire.value, context), 8);
        return out;
    };

    /** @param {any} wire @param {WireContext} context @returns {Promise<number>} */
    const encodeArray = async(wire, context)=>{
        if (wire === null)
        {
            return 0;
        }
        const at = side.createSafeArray(wire.vt, [...wire.bounds].reverse());
        if (at === 0)
        {
            return 0;
        }
        const data = guest.ptr(at + SAFEARRAY.DATA);
        const elementBytes = guest.u32(at + 4);
        if (wire.data)
        {
            guest.setBytes(data, wire.data);
            return at;
        }
        const type = /** @type {WireType} */ (typeOfVartype(wire.vt));
        for (const [index, element] of wire.elements.entries())
        {
            guest.setBytes(data + index * elementBytes, await encode(type, element, context));
        }
        return at;
    };

    /**
     * Frees what a stored value owns. An interface whose reference already
     * went with it (`transferred`) is left alone. Resolve addresses before the
     * first wait, as `decode` does.
     *
     * @param {WireType} type @param {Stored} bytes
     * @param {WireContext} context @param {boolean} [transferred]
     */
    const dispose = async(type, bytes, context, transferred = false)=>{
        if (typeof bytes === 'number' && (type.kind === 'record' || type.kind === 'word'))
        {
            verifyGuestRange(guest, bytes, size(type));
        }
        const at = type.kind === 'word' || type.kind === 'record' || type.kind === 'variant'
            ? 0 : pointerIn(bytes);
        switch (type.kind)
        {
            case 'bstr':
                if (at !== 0)
                {
                    side.freeBstr(at);
                }
                return;
            case 'lpstr':
            case 'lpwstr':
                if (at !== 0)
                {
                    side.free(at);
                }
                return;
            case 'interface':
                // Decode and dispose walk output fields in the same order.
                // A failed record transferred only a prefix of its interfaces.
                if (at !== 0 && transferred && transfers > 0)
                {
                    transfers--;
                }
                else if (at !== 0)
                {
                    await side.releaseInterface(at);
                }
                return;
            case 'pointer': {
                if (at === 0)
                {
                    return;
                }
                const to = /** @type {WireType} */ (type.to);
                await dispose(to, at, context, transferred);
                side.free(at);
                return;
            }
            case 'record': {
                // Its fields are taken before the first of them is waited on.
                const fields = (recordIn(type, layout).fields ?? []).map(field=>({ type: field.type,
                    stored: keep(bytes, size(field.type), field.offset) }));
                for (const field of fields)
                {
                    await dispose(field.type, field.stored, context, transferred);
                }
                return;
            }
            case 'array': {
                if (at === 0)
                {
                    return;
                }
                const to = /** @type {WireType} */ (type.to);
                const count = context.countOf(type.countFrom ?? -1);
                for (let index = 0; index < count; index++)
                {
                    await dispose(to, at + index * size(to), context,
                        transferred);
                }
                side.free(at);
                return;
            }
            case 'variant': {
                const vt = variantType(bytes);
                if (vt & VT_BYREF)
                {
                    return;
                }
                if (vt & VT_ARRAY)
                {
                    if (pointerIn(bytes, 8) !== 0)
                    {
                        await side.destroySafeArray(pointerIn(bytes, 8));
                    }
                    return;
                }
                const inner = typeOfVartype(vt & VT_TYPEMASK);
                if (inner && inner.kind !== 'word' && inner.kind !== 'variant')
                {
                    await dispose(inner, fieldAt(bytes, 8, layout.pointer), context,
                        transferred);
                }
                return;
            }
            case 'safearray':
                if (at !== 0)
                {
                    await side.destroySafeArray(at);
                }
                return;
            case 'dispparams': {
                if (at === 0)
                {
                    return;
                }
                const count = guest.u32(at + DISPPARAMS.count);
                const variants = guest.ptr(at);
                const ids = guest.ptr(at + DISPPARAMS.named);
                for (let index = 0; index < count; index++)
                {
                    await dispose({ kind: 'variant' },
                        variants + index * VARIANT, context, transferred);
                }
                side.free(variants);
                side.free(ids);
                side.free(at);
                return;
            }
            default:
                return;
        }
    };

    /** @param {WireContext} context */
    const disposeOwned = async context=>{
        for (const { type, address } of context.owned.splice(0))
        {
            await dispose(type, address, context);
            side.free(address);
        }
    };

    return { decode, encode, dispose, disposeOwned, decodeVariant, encodeVariant, layout,
        rollback };
}

/**
 * Where each parameter sits in the call's frame, after `this`.
 *
 * @param {MethodDescription} method @param {Layout} width
 */
function frameOf(method, width){
    const offsets = [];
    let at = 0;
    for (const parameter of method.parameters)
    {
        offsets.push(at);
        at += stackSize(parameter.type, width);
    }
    return { offsets, bytes: at };
}

/**
 * The bytes of a method's arguments as a host call counts them, `this`
 * included: in a 64-bit process each argument after `this` is a whole slot,
 * declared a quadword (`longSlots`) so the bridge hands it over as its two
 * dwords.
 *
 * @param {MethodDescription} method @param {Layout} [width]
 */
export const argumentBytes = (method, width = NARROW)=>4 + frameOf(method, width).bytes;

/**
 * Where a host call declares a 64-bit method's arguments whole: each one's
 * place among the dwords after `this`, every one a quadword. Nothing for a
 * 32-bit one, whose stack is its arguments' bytes as they are.
 *
 * @param {MethodDescription} method @param {Layout} width
 * @returns {{ quadwords?: number[] }}
 */
export const argumentSlots = (method, width)=>(width.slot === 8
    ? { quadwords: method.parameters.map((_, index)=>1 + index * 2) } : {});

/**
 * Why a method cannot cross at a width where the description alone allows it:
 * a 64-bit call passes a floating-point argument among its first four in an
 * XMM register, which a stub calling the program has no means to set. Null
 * when it can.
 *
 * @param {MethodDescription} method @param {Layout} width
 * @returns {string | null}
 */
export const unsupportedAt = (method, width)=>{
    const register = method.parameters.slice(0, 3).find(parameter=>parameter.type.float);
    return width.slot === 8 && register
        ? `${register.name}: a floating-point argument in an XMM register` : null;
};

/**
 * The arguments a frame holds as a guest call takes them: a 32-bit one's
 * dwords; a 64-bit one's slots, each a dword zero-extended or, past 4 GiB, a
 * bigint whole.
 *
 * @param {Uint8Array} frame @param {Layout} width
 * @returns {(number | bigint)[]}
 */
function argumentsOf(frame, width){
    if (width.slot === 4)
    {
        return wordsOfBytes(frame);
    }
    const values = [];
    for (let at = 0; at < frame.length; at += 8)
    {
        const high = u32Of(frame, at + 4);
        values.push(high === 0 ? u32Of(frame, at)
            : (BigInt(high) << 32n) | BigInt(u32Of(frame, at)));
    }
    return values;
}

/**
 * A context over one call's request, for the parameters that name another's
 * GUID or count.
 *
 * @param {any[]} request @param {boolean} transfer
 * @returns {WireContext}
 */
function contextOver(request, transfer){
    return {
        transfer,
        iidOf: index=>{
            const value = request[index]?.value?.raw ?? request[index]?.raw;
            return value instanceof Uint8Array && value.length >= 16 ? formatGuid(value) : null;
        },
        countOf: index=>{
            const value = request[index];
            return value instanceof Uint8Array ? u32Of(Uint8Array.from([...value, 0, 0, 0, 0]), 0)
                : 0;
        },
        owned: [],
    };
}

/** @param {number} flags */
const isIn = flags=>(flags & PARAMFLAG_FIN) !== 0 || (flags & PARAMFLAG_FOUT) === 0;
/** @param {number} flags */
const isOut = flags=>(flags & PARAMFLAG_FOUT) !== 0;

/**
 * The caller's side of a call: its arguments as a request. An [out]-only
 * pointer crosses as whether it was given at all.
 *
 * @param {MarshalSide} side @param {MethodDescription} method
 * @param {number[]} args  The words after `this`.
 * @returns {Promise<any[]>}
 */
export async function marshalRequest(side, method, args){
    const wire = createWire(side);
    return requestOf(wire, method, args).catch(wire.rollback);
}

/**
 * @param {ReturnType<typeof createWire>} wire @param {MethodDescription} method
 * @param {number[]} args
 */
async function requestOf(wire, method, args){
    const { layout } = wire;
    const bytes = bytesOfWords(args);
    const { offsets } = frameOf(method, layout);
    /** @type {any[]} */
    const request = [];
    const context = contextOver(request, false);
    // An array is read once what counts it has been: the count may come after
    // it, as GetIDsOfNames' cNames comes after rgszNames.
    const order = [...method.parameters.keys()].sort((a, b)=>
        Number(method.parameters[a].type.kind === 'array')
            - Number(method.parameters[b].type.kind === 'array'));
    for (const index of order)
    {
        const parameter = method.parameters[index];
        const slot = bytes.subarray(offsets[index], offsets[index] + stackSize(parameter.type,
            layout));
        // A value passed by reference is read where the slot points.
        const at = byReference(parameter.type, layout)
            ? layout.read(slot, 0)
            : slot.subarray(0, sizeOf(parameter.type, layout));
        // A caller's array of results is a buffer, not a value: it crosses
        // as whether there is one, like a pointer that is only [out].
        const crosses = parameter.type.kind === 'array'
            ? !isOut(parameter.flags)
            : isIn(parameter.flags);
        request[index] = crosses
            ? await wire.decode(parameter.type, at, context)
            : layout.read(slot, 0) !== 0;
    }
    return request;
}

/**
 * The callee's side: the request laid out as the method's arguments, each
 * [out] parameter given a zeroed place to write.
 *
 * Each value is laid in its slot of the frame, or, passed by reference, in a
 * copy the slot points at (`copies`, freed once the call is answered).
 *
 * @param {MarshalSide} side @param {MethodDescription} method @param {any[]} request
 * @returns {Promise<{ words: (number | bigint)[], laid: Uint8Array[], copies: number[],
 *     context: WireContext }>}
 */
export async function unmarshalRequest(side, method, request){
    const wire = createWire(side);
    const { layout } = wire;
    const { guest } = side;
    const context = contextOver(request, false);
    /** @type {Uint8Array[]} */
    const laid = [];
    /** @type {Uint8Array[]} */
    const slots = [];
    /** @type {number[]} */
    const copies = [];
    for (const [index, parameter] of method.parameters.entries())
    {
        const type = parameter.type;
        if (typeof request[index] === 'boolean')
        {
            let address = 0;
            if (request[index])
            {
                const bytes = type.kind === 'array'
                    ? Math.max(context.countOf(type.countFrom ?? -1), 1)
                        * sizeOf(/** @type {WireType} */ (type.to), layout)
                    : sizeOf(/** @type {WireType} */ (type.to), layout);
                address = side.allocate(bytes);
                guest.fill(address, 0, bytes);
            }
            const given = new Uint8Array(stackSize(type, layout));
            given.set(layout.bytes(address));
            laid.push(given);
            slots.push(given);
            continue;
        }
        const bytes = await wire.encode(type, request[index], context);
        const padded = new Uint8Array(Math.max(stackSize(type, layout), bytes.length));
        padded.set(bytes);
        laid.push(padded);
        if (byReference(type, layout))
        {
            const copy = side.allocate(bytes.length);
            guest.setBytes(copy, bytes);
            copies.push(copy);
            const slot = new Uint8Array(8);
            slot.set(layout.bytes(copy));
            slots.push(slot);
            continue;
        }
        slots.push(padded);
    }
    const frame = new Uint8Array(slots.reduce((sum, slot)=>sum + slot.length, 0));
    slots.reduce((at, slot)=>{
        frame.set(slot, at);
        return at + slot.length;
    }, 0);
    return { words: argumentsOf(frame, layout), laid, copies, context };
}

/**
 * The callee's side once the method has returned: its [out] parameters as a
 * reply, and everything the stub made for the call given back.
 *
 * @param {MarshalSide} side @param {MethodDescription} method
 * @param {any[]} request
 * @param {{ laid: Uint8Array[], copies?: number[], context: WireContext }} call
 * @returns {Promise<any[]>}
 */
export async function marshalReply(side, method, request, call){
    const wire = createWire(side);
    return replyOf(wire, side, method, request, call).catch(wire.rollback);
}

/**
 * @param {ReturnType<typeof createWire>} wire
 * @param {MarshalSide} side @param {MethodDescription} method
 * @param {any[]} request
 * @param {{ laid: Uint8Array[], copies?: number[], context: WireContext }} call
 */
async function replyOf(wire, side, method, request, call){
    const { layout } = wire;
    const context = { ...contextOver(request, true), owned: call.context.owned };
    /** @type {any[]} */
    const reply = [];
    try
    {
        for (const [index, parameter] of method.parameters.entries())
        {
            const type = parameter.type;
            const at = layout.read(call.laid[index], 0);
            if (!isOut(parameter.flags) || at === 0)
            {
                continue;
            }
            if (type.kind === 'dispparams')
            {
                reply[index] = await byrefValues(side, wire, at, context);
                continue;
            }
            const to = /** @type {WireType} */ (type.to);
            if (type.kind === 'array')
            {
                reply[index] = await wire.decode(type, call.laid[index], context);
                continue;
            }
            reply[index] = await wire.decode(to, at, context);
        }
        return reply;
    }
    finally
    {
        // A bad result can fail decoding before the final parameter. The
        // stub still owns its slots and any output it has not transferred.
        for (const [index, parameter] of method.parameters.entries())
        {
            const type = parameter.type;
            const at = layout.read(call.laid[index], 0);
            if (isOut(parameter.flags) && type.kind !== 'dispparams')
            {
                if (at !== 0)
                {
                    if (type.kind === 'array')
                    {
                        await wire.dispose(type, call.laid[index], context, true);
                    }
                    else
                    {
                        await wire.dispose(/** @type {WireType} */ (type.to), at, context, true);
                        side.free(at);
                    }
                }
                continue;
            }
            await wire.dispose(type, call.laid[index], context);
        }
        await wire.disposeOwned(context);
        for (const copy of call.copies ?? [])
        {
            side.free(copy);
        }
    }
}

/**
 * What each by-reference argument of a DISPPARAMS points at now: an
 * Invoke's [in, out] arguments.
 *
 * @param {MarshalSide} side @param {ReturnType<typeof createWire>} wire
 * @param {number} at @param {WireContext} context
 */
async function byrefValues(side, wire, at, context){
    const { layout } = wire;
    const { guest } = side;
    const count = guest.u32(at + layout.dispParams.count);
    const variants = guest.ptr(at);
    const updates = [];
    for (let index = 0; index < count; index++)
    {
        const variant = variants + index * layout.variant;
        if (guest.u16(variant) & VT_BYREF)
        {
            updates.push({ index, value: await wire.decodeVariant(variant, context) });
        }
    }
    return updates;
}

/**
 * The caller's side once the reply is in: each [out] value written through
 * the pointer the caller gave, over whatever an [in, out] one held.
 *
 * @param {MarshalSide} side @param {MethodDescription} method
 * @param {number[]} args @param {any[]} request @param {any[]} reply
 */
export async function unmarshalReply(side, method, args, request, reply){
    const wire = createWire(side);
    const { layout } = wire;
    const { guest } = side;
    const context = contextOver(request, false);
    const bytes = bytesOfWords(args);
    const { offsets } = frameOf(method, layout);
    for (const [index, parameter] of method.parameters.entries())
    {
        const type = parameter.type;
        const at = layout.read(bytes, offsets[index]);
        if (!isOut(parameter.flags) || at === 0 || reply[index] === undefined)
        {
            continue;
        }
        if (type.kind === 'dispparams')
        {
            const variants = guest.ptr(at);
            for (const update of reply[index])
            {
                const variant = variants + update.index * layout.variant;
                const target = typeOfVartype(guest.u16(variant) & VT_TYPEMASK);
                const cell = guest.ptr(variant + 8);
                if (!target || cell === 0 || update.value.absent)
                {
                    continue;
                }
                await wire.dispose(target, cell, context);
                guest.setBytes(cell, await wire.encode(target, update.value.value, context));
            }
            continue;
        }
        if (type.kind === 'array')
        {
            const to = /** @type {WireType} */ (type.to);
            for (const [element, value] of reply[index].entries())
            {
                guest.setBytes(at + element * sizeOf(to, layout),
                    await wire.encode(to, value, context));
            }
            continue;
        }
        const to = /** @type {WireType} */ (type.to);
        if ((parameter.flags & PARAMFLAG_FIN) !== 0)
        {
            await wire.dispose(to, at, context);
        }
        guest.setBytes(at, await wire.encode(to, reply[index], context));
    }
}


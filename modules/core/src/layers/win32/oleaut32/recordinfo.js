/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * IRecordInfo: a user-defined structure handled by its type description,
 * which is how a VT_RECORD variant or a SAFEARRAY of records owns, copies and
 * frees the strings, variants and interfaces inside one.
 *
 * Each field is worked by what its type owns. A BSTR is freed by a clear and
 * duplicated by a copy, a VARIANT goes through VariantClear and VariantCopy,
 * an interface pointer is released and AddRef'd, and a structure inside a
 * structure is worked field by field the same way; anything else is bytes.
 * A copy empties its target first, as Windows' does, so a target holding an
 * interface lets go of it before it takes the source's.
 */

import { IUNKNOWN_METHODS } from '../ole32/objects.js';
import {
    PLAIN_BYTES, TKIND_DISPATCH, TKIND_INTERFACE, TKIND_RECORD,
    extentOf, isImport, recordLayout, resolveReference,
} from './typelib.js';
import { VARIANT } from '../common/variant.js';
import { partsOf } from '../../../system/signature.js';
import { WHOLE } from '../common/guest.js';

export const IID_IRECORDINFO = '{0000002F-0000-0000-C000-000000000046}';

const S_OK = 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const TYPE_E_FIELDNOTFOUND = 0x80028017 | 0;
const DISP_E_BADVARTYPE = 0x80020008 | 0;

const VT_BSTR = 8;
const VT_DISPATCH = 9;
const VT_VARIANT = 12;
const VT_UNKNOWN = 13;
const VT_PTR = 26;
const VT_USERDEFINED = 29;

/**
 * @typedef {import('./typelib.js').TypeLibrary} TypeLibrary
 * @typedef {import('./typelib.js').TypeInfoDescription} TypeInfoDescription
 * @typedef {import('./typelib.js').TypeDescription} TypeDescription
 */

/**
 * @typedef {Object} RecordInfoHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => boolean }} heap
 * @property {(object: any, interfaceId: string) => number} publish
 * @property {(entry: number, args: number[], thread: unknown) => Promise<number>} call  into
 *           guest code, on the thread whose call this is
 * @property {() => unknown} thread  the thread whose call this is, read as a call begins
 * @property {(state: any, interfaces: Readonly<Record<string, readonly any[]>>,
 *     destroy?: () => void) => any} adapt
 * @property {(pvar: number, thread: unknown) => number | Promise<number>} clearVariant
 * @property {(dest: number, src: number, thread: unknown) => number | Promise<number>} copyVariant
 * @property {(bstr: number) => number} copyBstr  a new BSTR with the same bytes; 0 for none
 * @property {(bstr: number) => void} freeBstr
 * @property {(text: string) => number} allocateBstr
 * @property {(api: string, detail: string) => void} divergence
 */

/**
 * @typedef {Object} RecordState
 * @property {TypeLibrary} library
 * @property {TypeInfoDescription} description
 * @property {number} typeInfo  the ITypeInfo it was made from, which it holds
 */

/**
 * What a field's type asks of a clear and a copy.
 *
 * @typedef {{ kind: 'bytes' } | { kind: 'bstr' } | { kind: 'variant' } | { kind: 'interface' }
 *     | { kind: 'record', description: TypeInfoDescription }} FieldKind
 */

/** @param {RecordInfoHost} host */
export function createRecordInfoObjects(host){
    const { guest } = host;
    const PV = VARIANT.at(guest.pointerSize);
    /**
     * @param {number} object @param {number} slot @param {number[]} args
     * @param {unknown} thread
     */
    const callMethod = (object, slot, args, thread)=>
        host.call(guest.method(object, slot), [object, ...args], thread);

    /**
     * The type a reference names within the library, or null for an import.
     *
     * @param {TypeLibrary} library @param {number} hreftype
     * @returns {TypeInfoDescription | null}
     */
    const local = (library, hreftype)=>{
        const reference = resolveReference(library, hreftype);
        return reference && !isImport(reference) ? reference : null;
    };

    /**
     * @param {TypeLibrary} library @param {TypeDescription} type
     * @returns {FieldKind}
     */
    const kindOf = (library, type)=>{
        switch (type.vt)
        {
            case VT_BSTR: return { kind: 'bstr' };
            case VT_VARIANT: return { kind: 'variant' };
            case VT_UNKNOWN:
            case VT_DISPATCH: return { kind: 'interface' };
            case VT_PTR: {
                const target = type.element;
                const named = target?.vt === VT_USERDEFINED ? local(library, target.hreftype)
                    : null;
                return named && (named.kind === TKIND_INTERFACE || named.kind === TKIND_DISPATCH)
                    ? { kind: 'interface' } : { kind: 'bytes' };
            }
            case VT_USERDEFINED: {
                const named = local(library, type.hreftype);
                if (named?.alias)
                {
                    return kindOf(library, named.alias);
                }
                return named?.kind === TKIND_RECORD ? { kind: 'record', description: named }
                    : { kind: 'bytes' };
            }
            default: return { kind: 'bytes' };
        }
    };

    /**
     * Runs the steps one after another, a guest call at a time.
     *
     * @param {(() => unknown)[]} steps
     * @returns {Promise<number>}
     */
    const inOrder = steps=>steps.reduce((before, step)=>before.then(()=>step()),
        /** @type {Promise<unknown>} */ (Promise.resolve())).then(()=>S_OK);

    /** A record's members and where each is in this process. @param {TypeLibrary} library @param {TypeInfoDescription} description */
    const membersOf = (library, description)=>{
        const { offsets } = recordLayout(library, description, guest.pointerSize);
        return description.variables.map((variable, index)=>({ variable, offset: offsets[index] }));
    };
    /** @param {RecordState} state */
    const bytesOf = ({ library, description })=>
        recordLayout(library, description, guest.pointerSize).size;

    /**
     * The steps that empty a record in place.
     *
     * @param {TypeLibrary} library @param {TypeInfoDescription} description @param {number} at
     * @param {unknown} thread
     * @returns {(() => unknown)[]}
     */
    const clearSteps = (library, description, at, thread)=>membersOf(library,
        description).flatMap(({ variable, offset })=>{
        const address = at + offset;
        const field = kindOf(library, variable.type);
        switch (field.kind)
        {
            case 'bstr': return [()=>{
                host.freeBstr(guest.ptr(address));
                guest.setPtr(address, 0);
            }];
            case 'variant': return [()=>host.clearVariant(address, thread)];
            case 'interface': return [()=>{
                const pointer = guest.ptr(address);
                guest.setPtr(address, 0);
                return pointer === 0 ? 0 : callMethod(pointer, 2, [], thread);
            }];
            case 'record': return clearSteps(library, field.description, address, thread);
            default: return [];
        }
    });

    /**
     * The steps that copy a record over an emptied one.
     *
     * @param {TypeLibrary} library @param {TypeInfoDescription} record
     * @param {number} from @param {number} to @param {unknown} thread
     * @returns {(() => unknown)[]}
     */
    const copySteps = (library, record, from, to, thread)=>membersOf(library,
        record).flatMap(({ variable, offset })=>{
        const source = from + offset;
        const target = to + offset;
        const field = kindOf(library, variable.type);
        switch (field.kind)
        {
            case 'bstr': return [()=>guest.setPtr(target, host.copyBstr(guest.ptr(source)))];
            case 'variant': return [()=>host.copyVariant(target, source, thread)];
            case 'interface': return [()=>{
                const pointer = guest.ptr(source);
                guest.setPtr(target, pointer);
                return pointer === 0 ? 0 : callMethod(pointer, 1, [], thread);
            }];
            case 'record': return copySteps(library, field.description, source, target,
                thread);
            default: return [()=>guest.copy(target, source,
                extentOf(library, variable.type, guest.pointerSize)?.size ?? 4)];
        }
    });

    /** @param {RecordState} state @param {string} name */
    const fieldNamed = (state, name)=>membersOf(state.library, state.description)
        .find(({ variable })=>variable.name?.toLowerCase() === name.toLowerCase()) ?? null;

    /** @typedef {{ state: RecordState }} Self */

    const METHODS = Object.freeze([
        ...IUNKNOWN_METHODS,
        { sig: 'HRESULT RecordInit(PVOID pvNew)',
            name: 'RecordInit',
            /** @param {Self} object @param {number[]} args */
            invoke: ({ state }, [record])=>{
                if (record === 0)
                {
                    return E_INVALIDARG;
                }
                guest.fill(record, 0, bytesOf(state));
                return S_OK;
            } },
        { sig: 'HRESULT RecordClear(PVOID pvExisting)',
            name: 'RecordClear',
            /** @param {Self} object @param {number[]} args */
            invoke: ({ state }, [record])=>(record === 0 ? E_INVALIDARG
                : inOrder(clearSteps(state.library, state.description, record,
                    host.thread()))) },
        { sig: 'HRESULT RecordCopy(PVOID pvExisting, PVOID pvNew)',
            name: 'RecordCopy',
            /** @param {Self} object @param {number[]} args */
            invoke: ({ state }, [from, to])=>{
                if (from === 0 || to === 0)
                {
                    return E_INVALIDARG;
                }
                const thread = host.thread();
                return inOrder([
                    ...clearSteps(state.library, state.description, to, thread),
                    ...copySteps(state.library, state.description, from, to,
                        thread)]);
            } },
        { sig: 'HRESULT GetGuid(GUID *pguid)',
            name: 'GetGuid',
            /** @param {Self} object @param {number[]} args */
            invoke: ({ state }, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setGuid(out,
                    state.description.guid ?? '{00000000-0000-0000-0000-000000000000}');
                return S_OK;
            } },
        { sig: 'HRESULT GetName(BSTR *pbstrName)',
            name: 'GetName',
            /** @param {Self} object @param {number[]} args */
            invoke: ({ state }, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                const bstr = host.allocateBstr(state.description.name);
                guest.setPtr(out, bstr);
                return bstr === 0 ? E_OUTOFMEMORY : S_OK;
            } },
        { sig: 'HRESULT GetSize(ULONG *pcbSize)',
            name: 'GetSize',
            /** @param {Self} object @param {number[]} args */
            invoke: ({ state }, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, bytesOf(state));
                return S_OK;
            } },
        { sig: 'HRESULT GetTypeInfo(ITypeInfo **ppTypeInfo)',
            name: 'GetTypeInfo',
            /** @param {Self} object @param {number[]} args */
            invoke: ({ state }, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, state.typeInfo);
                return callMethod(state.typeInfo, 1, [], host.thread()).then(()=>S_OK);
            } },
        { sig: 'HRESULT GetField(PVOID pvData, LPCOLESTR szFieldName, VARIANT *pvarField)',
            name: 'GetField',
            /** @param {Self} object @param {number[]} args */
            invoke: ({ state }, [record, name, out])=>{
                if (record === 0 || name === 0 || out === 0)
                {
                    return E_INVALIDARG;
                }
                const field = fieldNamed(state, guest.wstr(name, WHOLE));
                if (!field)
                {
                    return TYPE_E_FIELDNOTFOUND;
                }
                const vt = field.variable.type.vt;
                const size = PLAIN_BYTES.get(vt);
                const at = record + field.offset;
                if (vt === VT_VARIANT)
                {
                    return host.copyVariant(out, at, host.thread());
                }
                if (vt === VT_BSTR)
                {
                    guest.fill(out, 0, PV.SIZE);
                    guest.set16(out, VT_BSTR);
                    guest.setPtr(out + PV.value, host.copyBstr(guest.ptr(at)));
                    return S_OK;
                }
                if (size === undefined)
                {
                    return DISP_E_BADVARTYPE;
                }
                guest.fill(out, 0, PV.SIZE);
                guest.set16(out, vt);
                guest.copy(out + PV.value, at, size);
                return S_OK;
            } },
        ...[
            'HRESULT GetFieldNoCopy(PVOID pvData, LPCOLESTR szFieldName, VARIANT *pvarField, '
                + 'PVOID *ppvDataCArray)',
            'HRESULT PutField(ULONG wFlags, PVOID pvData, LPCOLESTR szFieldName, '
                + 'VARIANT *pvarField)',
            'HRESULT PutFieldNoCopy(ULONG wFlags, PVOID pvData, LPCOLESTR szFieldName, '
                + 'VARIANT *pvarField)',
        ].map(sig=>({
            sig, name: partsOf(sig).name,
            /** @returns {number} */
            invoke: ()=>{
                host.divergence(`IRecordInfo::${partsOf(sig).name}`, 'not implemented');
                return 0x80004001 | 0;
            },
        })),
        { sig: 'HRESULT GetFieldNames(ULONG *pcNames, BSTR *rgBstrNames)',
            name: 'GetFieldNames',
            /** @param {Self} object @param {number[]} args */
            invoke: ({ state }, [count, names])=>{
                if (count === 0)
                {
                    return E_INVALIDARG;
                }
                const all = state.description.variables;
                if (names === 0)
                {
                    guest.set32(count, all.length);
                    return S_OK;
                }
                const room = Math.min(guest.u32(count), all.length);
                for (let index = 0; index < room; index++)
                {
                    guest.setPtr(names + index * guest.pointerSize,
                        host.allocateBstr(all[index].name ?? ''));
                }
                guest.set32(count, room);
                return S_OK;
            } },
        { sig: 'BOOL IsMatchingType(IRecordInfo *pRecordInfo)',
            name: 'IsMatchingType',
            /**
             * The same GUID is the same type, whatever its fields.
             *
             * @param {Self} object @param {number[]} args
             */
            invoke: ({ state }, [other])=>{
                if (other === 0)
                {
                    return 0;
                }
                const slot = host.heap.allocate(16);
                if (slot === 0)
                {
                    return 0;
                }
                return callMethod(other, 6, [slot], host.thread()).then(hr=>{
                    const same = (hr | 0) >= 0 && guest.guid(slot)
                        === (state.description.guid ?? '{00000000-0000-0000-0000-000000000000}');
                    host.heap.free(slot);
                    return same ? 1 : 0;
                });
            } },
        { sig: 'PVOID RecordCreate(void)',
            name: 'RecordCreate',
            /** @param {Self} object */
            invoke: ({ state })=>{
                const record = host.heap.allocate(Math.max(bytesOf(state), 1));
                if (record !== 0)
                {
                    guest.fill(record, 0, bytesOf(state));
                }
                return record;
            } },
        { sig: 'HRESULT RecordCreateCopy(PVOID pvSource, PVOID *ppvDest)',
            name: 'RecordCreateCopy',
            /** @param {Self} object @param {number[]} args */
            invoke: ({ state }, [from, out])=>{
                if (from === 0 || out === 0)
                {
                    return E_INVALIDARG;
                }
                const record = host.heap.allocate(Math.max(bytesOf(state), 1));
                if (record === 0)
                {
                    return E_OUTOFMEMORY;
                }
                guest.fill(record, 0, bytesOf(state));
                guest.setPtr(out, record);
                return inOrder(copySteps(state.library, state.description, from, record,
                    host.thread()));
            } },
        { sig: 'HRESULT RecordDestroy(PVOID pvRecord)',
            name: 'RecordDestroy',
            /** @param {Self} object @param {number[]} args */
            invoke: ({ state }, [record])=>{
                if (record === 0)
                {
                    return S_OK;
                }
                return inOrder(clearSteps(state.library, state.description, record,
                    host.thread()))
                    .then(()=>{
                        host.heap.free(record);
                        return S_OK;
                    });
            } },
    ]);

    const interfaces = Object.freeze({ [IID_IRECORDINFO]: METHODS });

    return {
        /**
         * An IRecordInfo for a record type, keeping the ITypeInfo it came
         * from for GetTypeInfo.
         *
         * @param {TypeLibrary} library @param {TypeInfoDescription} description
         * @param {number} typeInfo
         * @returns {Promise<number>}
         */
        create(library, description, typeInfo){
            /** @type {RecordState} */
            const state = { library, description, typeInfo };
            // No reference to the type information is taken: what a record
            // is worked by is the description, held here, and a call into the
            // guest from the last Release -- to give one back -- stops the
            // engine's turn.
            return Promise.resolve(
                host.publish(host.adapt(state, interfaces), IID_IRECORDINFO));
        },
    };
}

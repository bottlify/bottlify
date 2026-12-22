/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * CreateStdDispatch's object: an IDispatch over an object a program wrote,
 * answered by the ITypeInfo that describes it.
 *
 * What the caller gets back is the object's own IUnknown, and IDispatch is a
 * second interface it hands out -- a different pointer, as Windows' is. With
 * an outer object the IDispatch is an aggregate's: its QueryInterface, AddRef
 * and Release go to the outer one, which decides what else the whole answers
 * to, while the IUnknown handed back stays the inner, non-delegating one the
 * outer keeps. GetIDsOfNames and Invoke are the type information's, over the
 * program's `this`; the type information is the program's or ours, called
 * through its vtable either way.
 */

import { IUNKNOWN_METHODS } from '../ole32/objects.js';
import { GUID_NULL } from '../../../system/guid.js';

export const IID_IDISPATCH = '{00020400-0000-0000-C000-000000000046}';
const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';

const S_OK = 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_NOINTERFACE = 0x80004002 | 0;
const E_POINTER = 0x80004003 | 0;
const DISP_E_BADINDEX = 0x8002000b | 0;
const DISP_E_UNKNOWNINTERFACE = 0x80020001 | 0;

/** ITypeInfo's vtable: AddRef, Release, GetIDsOfNames and Invoke. */
const TYPEINFO_ADDREF = 1;
const TYPEINFO_RELEASE = 2;
const TYPEINFO_GETIDSOFNAMES = 10;
const TYPEINFO_INVOKE = 11;

/**
 * @typedef {Object} StdDispatchHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(object: any, interfaceId: string) => number} publish
 * @property {(entry: number, args: number[]) => Promise<number>} call  into guest code
 * @property {(state: any, interfaces: Readonly<Record<string, readonly any[]>>,
 *     destroy?: () => void) => any} adapt
 */

/**
 * @typedef {Object} StdDispatchState
 * @property {number} outer  the aggregating object, or 0
 * @property {number} self  the program's object Invoke is made on
 * @property {number} typeInfo
 */

/** @param {StdDispatchHost} host */
export function createStdDispatchObjects(host){
    const { guest } = host;
    /**
     * A method of a guest object, called through its vtable.
     *
     * @param {number} object @param {number} slot @param {number[]} args
     */
    const callMethod = (object, slot, args)=>
        host.call(guest.method(object, slot), [object, ...args]);

    /** @param {number} riid */
    const isNull = riid=>riid !== 0 && guest.guid(riid) === GUID_NULL;

    const DISPATCH_TAIL = Object.freeze([
        { sig: 'HRESULT GetTypeInfoCount(UINT *pctinfo)',
            name: 'GetTypeInfoCount',
            /** @param {unknown} object @param {number[]} args */
            invoke: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, 1);
                return S_OK;
            } },
        { sig: 'HRESULT GetTypeInfo(UINT iTInfo, LCID lcid, ITypeInfo **ppTInfo)',
            name: 'GetTypeInfo',
            /** @param {{ state: StdDispatchState }} object @param {number[]} args */
            invoke: ({ state }, [index, , out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, 0);
                if ((index >>> 0) !== 0)
                {
                    return DISP_E_BADINDEX;
                }
                guest.setPtr(out, state.typeInfo);
                return callMethod(state.typeInfo, TYPEINFO_ADDREF, []).then(()=>S_OK);
            } },
        { sig: 'HRESULT GetIDsOfNames(REFIID riid, LPOLESTR *rgszNames, UINT cNames, LCID lcid, '
                + 'DISPID *rgDispId)',
        name: 'GetIDsOfNames',
        /** @param {{ state: StdDispatchState }} object @param {number[]} args */
        invoke: ({ state }, [riid, names, count, , ids])=>(!isNull(riid)
            ? DISP_E_UNKNOWNINTERFACE
            : callMethod(state.typeInfo, TYPEINFO_GETIDSOFNAMES,
                [names, count >>> 0, ids])) },
        { sig: 'HRESULT Invoke(DISPID dispIdMember, REFIID riid, LCID lcid, WORD wFlags, '
                + 'DISPPARAMS *pDispParams, VARIANT *pVarResult, EXCEPINFO *pExcepInfo, UINT '
                + '*puArgErr)',
        name: 'Invoke',
        /** @param {{ state: StdDispatchState }} object @param {number[]} args */
        invoke: ({ state }, [dispid, riid, , flags, params, result, exception, argError])=>
            (!isNull(riid) ? DISP_E_UNKNOWNINTERFACE
                : callMethod(state.typeInfo, TYPEINFO_INVOKE, [state.self, dispid,
                    flags & 0xffff, params, result, exception,
                    argError])) },
    ]);

    // An aggregate's IDispatch answers for the outer object in all three.
    const DELEGATING = Object.freeze([
        { sig: 'HRESULT QueryInterface(REFIID riid, void **ppvObject)',
            name: 'QueryInterface',
            /** @param {{ state: StdDispatchState }} object @param {number[]} args */
            invoke: ({ state }, [riid, out])=>callMethod(state.outer, 0, [riid, out]) },
        { sig: 'ULONG AddRef(void)',
            name: 'AddRef',
            /** @param {{ state: StdDispatchState }} object */
            invoke: ({ state })=>callMethod(state.outer, 1, []) },
        { sig: 'ULONG Release(void)',
            name: 'Release',
            /** @param {{ state: StdDispatchState }} object */
            invoke: ({ state })=>callMethod(state.outer, 2, []) },
    ]);

    // An aggregate's inner IUnknown counts the inner object, but the IDispatch
    // it hands out is released through the outer one: the count that goes
    // with that pointer has to be the outer's too, or every QueryInterface
    // and Release pair takes one from the object that aggregates this.
    const INNER_UNKNOWN = Object.freeze([
        { sig: 'HRESULT QueryInterface(REFIID riid, void **ppvObject)',
            name: 'QueryInterface',
            /** @param {any} adapter @param {number[]} args */
            invoke: (adapter, [riid, out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                const asked = riid === 0 ? null : guest.guid(riid);
                if (asked === IID_IUNKNOWN)
                {
                    adapter.addRef();
                    guest.setPtr(out, host.publish(adapter, IID_IUNKNOWN));
                    return S_OK;
                }
                if (asked !== IID_IDISPATCH)
                {
                    guest.setPtr(out, 0);
                    return E_NOINTERFACE;
                }
                const pointer = host.publish(adapter, IID_IDISPATCH);
                return callMethod(adapter.state.outer, 1, []).then(()=>{
                    guest.setPtr(out, pointer);
                    return S_OK;
                });
            } },
        IUNKNOWN_METHODS[1],
        IUNKNOWN_METHODS[2],
    ]);

    const STANDALONE = Object.freeze({
        [IID_IDISPATCH]: Object.freeze([...IUNKNOWN_METHODS, ...DISPATCH_TAIL]),
    });
    const AGGREGATED = Object.freeze({
        [IID_IDISPATCH]: Object.freeze([...DELEGATING, ...DISPATCH_TAIL]),
    });

    return {
        /**
         * The inner IUnknown of a standard dispatch object, holding a
         * reference to the type information until its last one goes.
         *
         * @param {number} outer @param {number} self @param {number} typeInfo
         * @returns {Promise<number>}
         */
        create(outer, self, typeInfo){
            /** @type {StdDispatchState} */
            const state = { outer, self, typeInfo };
            const adapter = host.adapt(state, outer !== 0 ? AGGREGATED : STANDALONE);
            // The type information is let go of inside the last Release, which
            // the program waits on, rather than after it with nobody waiting.
            adapter.lastRelease = ()=>callMethod(typeInfo, TYPEINFO_RELEASE, []);
            if (outer !== 0)
            {
                const interfaceFor = adapter.interfaceFor.bind(adapter);
                adapter.interfaceFor = (/** @type {string} */ asked)=>(asked === IID_IUNKNOWN
                    ? { id: asked, methods: INNER_UNKNOWN } : interfaceFor(asked));
            }
            return callMethod(typeInfo, TYPEINFO_ADDREF, [])
                .then(()=>host.publish(adapter, IID_IUNKNOWN));
        },
    };
}

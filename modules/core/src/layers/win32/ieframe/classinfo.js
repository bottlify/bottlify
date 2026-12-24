/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The control's class as IProvideClassInfo::GetClassInfo describes it: the
 * coclass of shdocvw's type library, an ITypeInfo of its attributes, name
 * and the two interfaces it implements (its default and its event source).
 * There is no type library file behind it, so the interfaces themselves
 * are not described, and asking for them is said once.
 */

import { createComObject } from '../ole32/objects.js';
import { GUID, struct, union } from '../../../system/layout.js';
import { partsOf } from '../../../system/signature.js';

const S_OK = 0;
const E_NOTIMPL = 0x80004001;
const E_INVALIDARG = 0x80070057;
const E_OUTOFMEMORY = 0x8007000e;
const TYPE_E_ELEMENTNOTFOUND = 0x8002802b;

export const IID_ITYPEINFO = '{00020401-0000-0000-C000-000000000046}';

/** TYPEDESC: a pointer or a reference's number, then the type. */
const TYPEDESC = struct([[null, union([['lptdesc', 'ptr'], ['hreftype', 'u32']])], ['vt', 'u16']]);
/** IDLDESC: a reserved ULONG_PTR, then the flags. */
const IDLDESC = struct([['dwReserved', 'ptr'], ['wIDLFlags', 'u16']]);
/** TYPEATTR as oaidl.h declares it; the fields not written stay zero. */
const TYPEATTR = struct([['guid', GUID], ['lcid', 'u32'], ['dwReserved', 'u32'],
    ['memidConstructor', 'i32'], ['memidDestructor', 'i32'], ['lpstrSchema', 'ptr'],
    ['cbSizeInstance', 'u32'], ['typekind', 'u32'], ['cFuncs', 'u16'], ['cVars', 'u16'],
    ['cImplTypes', 'u16'], ['cbSizeVft', 'u16'], ['cbAlignment', 'u16'], ['wTypeFlags', 'u16'],
    ['wMajorVerNum', 'u16'], ['wMinorVerNum', 'u16'], ['tdescAlias', TYPEDESC],
    ['idldescType', IDLDESC]]);
const TKIND_COCLASS = 5;
/** TYPEFLAG_FCANCREATE | TYPEFLAG_FCONTROL: a control a container makes. */
const COCLASS_FLAGS = 0x2 | 0x20;
/** IMPLTYPEFLAG_FDEFAULT, and FSOURCE with it for the events. */
const IMPL_DEFAULT = 0x1;
const IMPL_SOURCE = 0x2;
/** MEMBERID_NIL, what TYPEATTR names no constructor with. */
const MEMBERID_NIL = -1;

/** ITypeInfo after IUnknown, with each method's stdcall bytes (`this` included). */
const METHODS = Object.freeze([
    'HRESULT GetTypeAttr(TYPEATTR **ppTypeAttr)',
    'HRESULT GetTypeComp(ITypeComp **ppTComp)',
    'HRESULT GetFuncDesc(UINT index, FUNCDESC **ppFuncDesc)',
    'HRESULT GetVarDesc(UINT index, VARDESC **ppVarDesc)',
    'HRESULT GetNames(MEMBERID memid, BSTR *rgBstrNames, UINT cMaxNames, UINT *pcNames)',
    'HRESULT GetRefTypeOfImplType(UINT index, HREFTYPE *pRefType)',
    'HRESULT GetImplTypeFlags(UINT index, INT *pImplTypeFlags)',
    'HRESULT GetIDsOfNames(LPOLESTR *rgszNames, UINT cNames, MEMBERID *pMemId)',
    'HRESULT Invoke(PVOID pvInstance, MEMBERID memid, WORD wFlags, DISPPARAMS *pDispParams, '
        + 'VARIANT *pVarResult, EXCEPINFO *pExcepInfo, UINT *puArgErr)',
    'HRESULT GetDocumentation(MEMBERID memid, BSTR *pBstrName, BSTR *pBstrDocString, '
        + 'DWORD *pdwHelpContext, BSTR *pBstrHelpFile)',
    'HRESULT GetDllEntry(MEMBERID memid, INVOKEKIND invKind, BSTR *pBstrDllName, '
        + 'BSTR *pBstrName, WORD *pwOrdinal)',
    'HRESULT GetRefTypeInfo(HREFTYPE hRefType, ITypeInfo **ppTInfo)',
    'HRESULT AddressOfMember(MEMBERID memid, INVOKEKIND invKind, PVOID *ppv)',
    'HRESULT CreateInstance(IUnknown *pUnkOuter, REFIID riid, PVOID *ppvObj)',
    'HRESULT GetMops(MEMBERID memid, BSTR *pBstrMops)',
    'HRESULT GetContainingTypeLib(ITypeLib **ppTLib, UINT *pIndex)',
    'void ReleaseTypeAttr(TYPEATTR *pTypeAttr)',
    'void ReleaseFuncDesc(FUNCDESC *pFuncDesc)',
    'void ReleaseVarDesc(VARDESC *pVarDesc)',
]);

/**
 * @typedef {Object} ClassInfoHost
 * @property {import('../common/guest.js').Guest} guest  the process's memory, at its width
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any }} heap
 * @property {(text: string) => number} bstr  a BSTR the caller frees, or 0
 * @property {(api: string, detail: string) => void} sayOnce
 */

/**
 * @param {ClassInfoHost} host
 */
export function createClassInfo(host){
    const { guest } = host;
    const T = TYPEATTR.at(guest.pointerSize);

    /** @type {Record<string, (object: any, args: number[]) => number>} */
    const IMPL = {
        GetTypeAttr: (object, [out])=>{
            if (!out)
            {
                return E_INVALIDARG;
            }
            const at = host.heap.allocate(T.SIZE);
            if (!at)
            {
                return E_OUTOFMEMORY;
            }
            guest.fill(at, 0, T.SIZE);
            guest.setGuid(at + T.guid, object.state.clsid);
            guest.set32(at + T.memidConstructor, MEMBERID_NIL);
            guest.set32(at + T.memidDestructor, MEMBERID_NIL);
            guest.set32(at + T.typekind, TKIND_COCLASS);
            guest.set16(at + T.cImplTypes, 2);
            guest.set16(at + T.cbAlignment, 4);
            guest.set16(at + T.wTypeFlags, COCLASS_FLAGS);
            guest.set16(at + T.wMajorVerNum, 1);
            guest.set16(at + T.wMinorVerNum, 1);
            guest.setPtr(out, at);
            return S_OK;
        },
        ReleaseTypeAttr: (_, [attr])=>{
            if (attr)
            {
                host.heap.free(attr);
            }
            return S_OK;
        },
        GetImplTypeFlags: (_, [index, out])=>{
            if (!out)
            {
                return E_INVALIDARG;
            }
            if ((index >>> 0) > 1)
            {
                return TYPE_E_ELEMENTNOTFOUND;
            }
            guest.set32(out, index === 0 ? IMPL_DEFAULT : IMPL_DEFAULT | IMPL_SOURCE);
            return S_OK;
        },
        GetDocumentation: (object, [, name, doc, context, file])=>{
            for (const [at, text] of /** @type {[number, string][]} */ ([[name, object.state.name],
                [doc, object.state.doc]]))
            {
                if (at)
                {
                    guest.setPtr(at, host.bstr(text));
                }
            }
            // DWORD *pdwHelpContext, BSTR *pBstrHelpFile: none.
            if (context)
            {
                guest.set32(context, 0);
            }
            if (file)
            {
                guest.setPtr(file, 0);
            }
            return S_OK;
        },
    };

    /**
     * The ITypeInfo of one class, its reference held by the caller.
     *
     * @param {string} clsid @param {string} name @param {string} doc
     */
    return (clsid, name, doc)=>createComObject(IID_ITYPEINFO, {
        interfaces: [{
            id: IID_ITYPEINFO,
            methods: METHODS.map(sig=>{
                const { name: method } = partsOf(sig);
                return { sig, name: method, invoke: IMPL[method] ?? (()=>{
                    host.sayOnce(`ITypeInfo::${method}`, 'the WebBrowser class\'s type is'
                        + ' described by its attributes alone: E_NOTIMPL');
                    return E_NOTIMPL;
                }) };
            }),
        }],
        state: { clsid, name, doc },
    });
}

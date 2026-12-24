/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { partsOf } from '../../../system/signature.js';
import { GUID_NULL } from './filter.js';
import { IBASIC_AUDIO_SLOTS, IID_IBASIC_AUDIO } from './interfaces.js';

const S_OK = 0;
const E_POINTER = 0x80004003;
const E_OUTOFMEMORY = 0x8007000e;
const DISP_E_BADINDEX = 0x8002000b;
const DISP_E_UNKNOWNINTERFACE = 0x80020001;
const IID_IDISPATCH = '{00020400-0000-0000-C000-000000000046}';
const VT_HRESULT = 25;
const VT_I4 = 3;
const VT_PTR = 26;
const PROPERTYGET = 2;
const PROPERTYPUT = 4;
const PARAM_IN = 1;
const PARAM_RETURN = 2 | 8;
const TKIND_DISPATCH = 4;
const TYPEFLAG_FDUAL = 0x40;
const TYPEFLAG_FDISPATCHABLE = 0x1000;
const CC_STDCALL = 4;

/** @param {number} vt */
const scalar = vt=>({ vt, element: null, array: null, hreftype: -1 });

/**
 * A type library has its own SYSKIND. Describe slots in the Win32 library's
 * units and let oleaut32 lay them out for the process reading the library.
 */
const WORD = 4;
const IDISPATCH_SLOTS = 7;

/** @type {import('../oleaut32/typelib.js').TypeInfoDescription} */
const audio = {
    index: 0, hreftype: 0, name: 'IBasicAudio', guid: IID_IBASIC_AUDIO, kind: TKIND_DISPATCH,
    flags: TYPEFLAG_FDUAL | TYPEFLAG_FDISPATCHABLE, majorVersion: 0, minorVersion: 0,
    helpString: null, instanceSize: WORD, alignment: WORD, alias: null, variables: [],
    vtableSize: (3 + IBASIC_AUDIO_SLOTS.length) * WORD,
    implementedTypes: [{ hreftype: 1, flags: 0 }],
    functions: IBASIC_AUDIO_SLOTS.slice(IDISPATCH_SLOTS - 3).map((sig, index)=>{
        const method = partsOf(sig).name;
        const name = method.slice(4);
        const get = method.startsWith('get_');
        const type = get ? { ...scalar(VT_PTR), element: scalar(VT_I4) } : scalar(VT_I4);
        return {
            name, memberId: 0x60020000 + (index & ~1), funcKind: 1,
            invokeKind: get ? PROPERTYGET : PROPERTYPUT, callingConvention: CC_STDCALL,
            vtableOffset: (IDISPATCH_SLOTS + index) * WORD, flags: 0, helpString: null,
            returns: scalar(VT_HRESULT), optionalParameters: 0,
            parameters: [{ name: get ? 'p' + name : name, type,
                flags: get ? PARAM_RETURN : PARAM_IN }],
        };
    }),
};

/** @type {import('../oleaut32/typelib.js').TypeLibrary} */
const quartz = {
    name: 'QuartzTypeLib', guid: '{56A868B0-0AD4-11CE-B03A-0020AF0BA770}',
    lcid: 0, sysKind: 1, majorVersion: 1, minorVersion: 0, flags: 0,
    helpString: null, helpFile: null, typeInfos: [audio],
    imports: [{ hreftype: 1, kind: 3, guid: IID_IDISPATCH, typeIndex: -1,
        library: { name: 'stdole2.tlb', guid: '{00020430-0000-0000-C000-000000000046}',
            lcid: 0, majorVersion: 2, minorVersion: 0 } }],
};

/**
 * The interface and the type object must resolve names and invoke members alike.
 * @param {import('./filter.js').FilterHost | undefined} host
 * @param {string} iid
 * @returns {Record<string, import('../common/com-interface.js').Method<any>>}
 */
export function dispatch(host, iid){
    const type = quartz.typeInfos.find(entry=>entry.guid === iid);
    if (!host?.automation || !type)
    {
        return {};
    }
    const { guest, automation } = host;
    return {
        GetTypeInfoCount: (_, [out])=>{
            if (!out)
            {
                return E_POINTER;
            }
            guest.set32(out, 1);
            return S_OK;
        },
        GetTypeInfo: async(_, [index, , out])=>{
            if (!out)
            {
                return E_POINTER;
            }
            guest.setPtr(out, 0);
            if (index)
            {
                return DISP_E_BADINDEX;
            }
            const types = await automation();
            const info = types.openTypeInfo(quartz, type);
            guest.setPtr(out, info);
            return info ? S_OK : E_OUTOFMEMORY;
        },
        GetIDsOfNames: async(_, [id, names, count, , out])=>{
            if (!id || guest.guid(id) !== GUID_NULL)
            {
                return DISP_E_UNKNOWNINTERFACE;
            }
            return (await automation()).getIDsOfNames(quartz, type, names, count, out);
        },
        Invoke: async(_, [member, id, , flags, params, result, exception, error], object)=>{
            if (!id || guest.guid(id) !== GUID_NULL)
            {
                return DISP_E_UNKNOWNINTERFACE;
            }
            const self = host.publish(object, iid);
            return self ? (await automation()).invoke(quartz, type, self, member, flags,
                params, result, exception, error) : E_OUTOFMEMORY;
        },
    };
}

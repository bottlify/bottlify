/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { parametersOf, partsOf } from '../../../system/signature.js';
import { GUID_NULL } from './filter.js';
import {
    IBASIC_AUDIO_SLOTS, IBASIC_VIDEO_SLOTS, IID_IBASIC_AUDIO, IID_IBASIC_VIDEO,
    IID_IMEDIA_EVENT, IMEDIA_EVENT_SLOTS, IID_IVIDEO_WINDOW, IVIDEO_WINDOW_SLOTS,
} from './interfaces.js';

const S_OK = 0;
const E_POINTER = 0x80004003;
const E_OUTOFMEMORY = 0x8007000e;
const DISP_E_BADINDEX = 0x8002000b;
const DISP_E_UNKNOWNINTERFACE = 0x80020001;
const IID_IDISPATCH = '{00020400-0000-0000-C000-000000000046}';
const VT_HRESULT = 25;
const VT_I4 = 3;
const VT_I8 = 20;
const VT_R8 = 5;
const VT_BSTR = 8;
const VT_PTR = 26;
const METHOD = 1;
const PROPERTYGET = 2;
const PROPERTYPUT = 4;
const PARAM_IN = 1;
const PARAM_OUT = 2;
const PARAM_RETURN = PARAM_OUT | 8;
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

/** A local HREFTYPE is a byte offset into the MSFT type table. */
const TYPEINFO_BYTES = 0x64;

/**
 * Event handles and parameters widen with the caller. Event codes stay LONGs.
 * A property's two accessors share the first one's dispatch ID.
 * @param {number} index @param {string} name @param {string} guid @param {string[]} slots
 * @param {number} [wordType]
 * @returns {import('../oleaut32/typelib.js').TypeInfoDescription}
 */
function dual(index, name, guid, slots, wordType = VT_I4){
    const members = slots.slice(IDISPATCH_SLOTS - 3);
    return {
        index, hreftype: index * TYPEINFO_BYTES, name, guid, kind: TKIND_DISPATCH,
        flags: TYPEFLAG_FDUAL | TYPEFLAG_FDISPATCHABLE, majorVersion: 0, minorVersion: 0,
        helpString: null, instanceSize: WORD, alignment: WORD, alias: null, variables: [],
        vtableSize: (3 + slots.length) * WORD,
        implementedTypes: [{ hreftype: 1, flags: 0 }],
        functions: members.map((sig, slot)=>{
            const method = partsOf(sig);
            const get = method.name.startsWith('get_');
            const put = method.name.startsWith('put_');
            const member = get || put ? method.name.slice(4) : method.name;
            const paired = (get || put) && slot > 0 && partsOf(members[slot - 1]).name
                === (get ? 'put_' : 'get_') + member;
            return {
                name: member, memberId: 0x60020000 + slot - Number(paired), funcKind: 1,
                invokeKind: get ? PROPERTYGET : put ? PROPERTYPUT : METHOD,
                callingConvention: CC_STDCALL, vtableOffset: (IDISPATCH_SLOTS + slot) * WORD,
                flags: 0, helpString: null, returns: scalar(VT_HRESULT), optionalParameters: 0,
                parameters: parametersOf(method.params).map(({ written })=>{
                    const word = written.startsWith('LONG_PTR ') || written.startsWith('OAEVENT ')
                        || written.startsWith('OAHWND ');
                    const value = scalar(word ? wordType
                        : written.startsWith('BSTR ') ? VT_BSTR
                            : written.startsWith('REFTIME ') ? VT_R8 : VT_I4);
                    const pointer = written.includes('*');
                    const size = member === 'GetCurrentImage' && written.endsWith('pBufferSize');
                    return {
                        name: written.slice(written.lastIndexOf(' ') + 1).replace(/^\*/, ''),
                        type: pointer ? { ...scalar(VT_PTR), element: value } : value,
                        flags: get ? PARAM_RETURN : size ? PARAM_IN | PARAM_OUT
                            : pointer ? PARAM_OUT : PARAM_IN,
                    };
                }),
            };
        }),
    };
}

/**
 * @param {number} wordType
 * @returns {import('../oleaut32/typelib.js').TypeLibrary}
 */
const library = wordType=>({
    name: 'QuartzTypeLib', guid: '{56A868B0-0AD4-11CE-B03A-0020AF0BA770}',
    lcid: 0, sysKind: 1, majorVersion: 1, minorVersion: 0, flags: 0,
    helpString: null, helpFile: null, typeInfos: [
        dual(0, 'IBasicAudio', IID_IBASIC_AUDIO, IBASIC_AUDIO_SLOTS),
        dual(1, 'IBasicVideo', IID_IBASIC_VIDEO, IBASIC_VIDEO_SLOTS),
        dual(2, 'IMediaEvent', IID_IMEDIA_EVENT, IMEDIA_EVENT_SLOTS, wordType),
        dual(3, 'IVideoWindow', IID_IVIDEO_WINDOW, IVIDEO_WINDOW_SLOTS, wordType),
    ],
    imports: [{ hreftype: 1, kind: 3, guid: IID_IDISPATCH, typeIndex: -1,
        library: { name: 'stdole2.tlb', guid: '{00020430-0000-0000-C000-000000000046}',
            lcid: 0, majorVersion: 2, minorVersion: 0 } }],
});
const win32 = library(VT_I4);
const win64 = library(VT_I8);

/**
 * The interface and the type object must resolve names and invoke members alike.
 * @param {import('./filter.js').FilterHost | undefined} host
 * @param {string} iid
 * @returns {Record<string, import('../common/com-interface.js').Method<any>>}
 */
export function dispatch(host, iid){
    const quartz = host?.guest.pointerSize === 8 ? win64 : win32;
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

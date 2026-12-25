/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The error-information object: what CreateErrorInfo hands out, filled
 * through ICreateErrorInfo by the code that failed and read through
 * IErrorInfo by the code that caught it, with SetErrorInfo and GetErrorInfo
 * carrying it between the two.
 *
 * One object, two interfaces over the same five fields. The strings are
 * copied in on Set and copied out as fresh BSTRs on Get, because the caller
 * of Get frees what it is given and the caller of Set keeps what it passed.
 */

import { IUNKNOWN_METHODS } from '../ole32/objects.js';
import { WHOLE } from '../common/guest.js';

/** The two interfaces. */
export const IID_ICREATEERRORINFO = '{22F03340-547D-101B-8E65-08002B2BD119}';
export const IID_IERRORINFO = '{1CF2B120-547D-101B-8E65-08002B2BD119}';

const S_OK = 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;

/**
 * @typedef {Object} ErrorInfoHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(object: any, interfaceId: string) => number} publish
 * @property {(text: string) => number} allocateBstr
 * @property {(state: ErrorInfoState, interfaces: Record<string, readonly any[]>) => any} adapt
 *           Makes the object the bridge publishes.
 */

/**
 * @typedef {Object} ErrorInfoState
 * @property {string | null} guid
 * @property {string | null} source
 * @property {string | null} description
 * @property {string | null} helpFile
 * @property {number} helpContext
 */

/**
 * @param {ErrorInfoHost} host
 * @returns {{ create: () => number }} the ICreateErrorInfo pointer, or 0
 */
export function createErrorInfoObjects(host){
    const { guest } = host;

    /**
     * @param {string} name  what it sets, `Set` before it
     * @param {(state: ErrorInfoState, text: string | null) => void} set
     */
    const setter = (name, set)=>({
        sig: `HRESULT Set${name}(LPOLESTR sz${name})`, name: `Set${name}`,
        /** @param {{ state: ErrorInfoState }} object @param {number[]} args */
        invoke: (object, [text])=>{
            set(object.state, text === 0 ? null : guest.wstr(text, WHOLE));
            return S_OK;
        },
    });
    /**
     * @param {string} name  what it answers, `Get` before it
     * @param {(state: ErrorInfoState) => string | null} get
     */
    const getter = (name, get)=>({
        sig: `HRESULT Get${name}(BSTR *pBstr${name})`, name: `Get${name}`,
        /** @param {{ state: ErrorInfoState }} object @param {number[]} args */
        invoke: (object, [out])=>{
            if (out === 0)
            {
                return E_INVALIDARG;
            }
            const text = get(object.state);
            const bstr = text === null ? 0 : host.allocateBstr(text);
            guest.setPtr(out, bstr);
            return text !== null && bstr === 0 ? E_OUTOFMEMORY : S_OK;
        },
    });

    const CREATE_METHODS = Object.freeze([
        ...IUNKNOWN_METHODS,
        { sig: 'HRESULT SetGUID(REFGUID rguid)',
            name: 'SetGUID',
            /** @param {{ state: ErrorInfoState }} object @param {number[]} args */
            invoke: (object, [guid])=>{
                if (guid === 0)
                {
                    return E_INVALIDARG;
                }
                object.state.guid = guest.guid(guid);
                return S_OK;
            } },
        setter('Source', (state, text)=>{
            state.source = text;
        }),
        setter('Description', (state, text)=>{
            state.description = text;
        }),
        setter('HelpFile', (state, text)=>{
            state.helpFile = text;
        }),
        { sig: 'HRESULT SetHelpContext(DWORD dwHelpContext)',
            name: 'SetHelpContext',
            /** @param {{ state: ErrorInfoState }} object @param {number[]} args */
            invoke: (object, [context])=>{
                object.state.helpContext = context >>> 0;
                return S_OK;
            } },
    ]);

    const ERROR_METHODS = Object.freeze([
        ...IUNKNOWN_METHODS,
        { sig: 'HRESULT GetGUID(GUID *pGUID)',
            name: 'GetGUID',
            /** @param {{ state: ErrorInfoState }} object @param {number[]} args */
            invoke: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.setGuid(out, object.state.guid ?? '{00000000-0000-0000-0000-000000000000}');
                return S_OK;
            } },
        getter('Source', state=>state.source),
        getter('Description', state=>state.description),
        getter('HelpFile', state=>state.helpFile),
        { sig: 'HRESULT GetHelpContext(DWORD *pdwHelpContext)',
            name: 'GetHelpContext',
            /** @param {{ state: ErrorInfoState }} object @param {number[]} args */
            invoke: (object, [out])=>{
                if (out === 0)
                {
                    return E_INVALIDARG;
                }
                guest.set32(out, object.state.helpContext);
                return S_OK;
            } },
    ]);
    const interfaces = Object.freeze({
        [IID_ICREATEERRORINFO]: CREATE_METHODS,
        [IID_IERRORINFO]: ERROR_METHODS,
    });

    return {
        create(){
            /** @type {ErrorInfoState} */
            const state = {
                guid: null, source: null, description: null, helpFile: null, helpContext: 0,
            };
            return host.publish(host.adapt(state, interfaces), IID_ICREATEERRORINFO);
        },
    };
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A COM interface by its methods' signatures, as its header lists them: the signature says how
 * many arguments a call takes and which are addresses, at either width.
 */

import { partsOf } from '../../../system/signature.js';

/** IPersistFile's methods after IUnknown's three; GetClassID is IPersist's. */
export const IPERSIST_FILE = Object.freeze([
    'HRESULT GetClassID(CLSID *pClassID)',
    'HRESULT IsDirty(void)',
    'HRESULT Load(LPCOLESTR pszFileName, DWORD dwMode)',
    'HRESULT Save(LPCOLESTR pszFileName, BOOL fRemember)',
    'HRESULT SaveCompleted(LPCOLESTR pszFileName)',
    'HRESULT GetCurFile(LPOLESTR *ppszFileName)',
]);

/**
 * @template S
 * @typedef {(state: S, args: number[], object: import('../ole32/objects.js').ComObject)
 *     => number | Promise<number>} Method  the object for one that hands out a pointer to its own
 */

/**
 * An interface's descriptor. A method nothing implements keeps its place and answers E_NOTIMPL.
 *
 * @template S
 * @param {string} id @param {readonly string[]} signatures  after IUnknown's three, in order
 * @param {Record<string, Method<S>>} [implemented]  by name
 * @returns {import('../ole32/objects.js').ComInterfaceDescriptor}
 */
export function describe(id, signatures, implemented = {}){
    return { id, methods: signatures.map(sig=>{
        const { name } = partsOf(sig);
        const method = implemented[name];
        return { sig, name,
            invoke: method ? (object, args)=>method(object.state, args, object) : undefined };
    }) };
}

/**
 * An interface whose every method is taken and answers S_OK, as one that only shows something is
 * where there is nowhere to show it.
 *
 * @param {string} id @param {readonly string[]} signatures  after IUnknown's three
 * @returns {import('../ole32/objects.js').ComInterfaceDescriptor}
 */
export const accepting = (id, signatures)=>({ id, methods: signatures.map(sig=>
    ({ sig, name: partsOf(sig).name, invoke: ()=>0 })) });

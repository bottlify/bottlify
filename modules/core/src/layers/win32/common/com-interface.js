/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A COM interface by its methods' signatures, as its header lists them: the signature says how
 * many arguments a call takes and which are addresses, at either width.
 */

import { parametersOf, partsOf } from '../../../system/signature.js';
import { handlersOf, methodsBy } from '../../bridge/com-seam.js';
import { pointerWidth } from './pointers.js';

export { handlersOf };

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
    return { id, methods: methodsBy(id, signatures, implemented).map(({ sig, name, method })=>({
        sig, name,
        invoke: method ? (object, args)=>method(object.state, args, object) : undefined,
    })) };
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

/**
 * A method's arguments, as the bridge hands them, for the same method of another object: a
 * 64-bit integer or a double, two dwords here, is one argument in a 64-bit process.
 *
 * @param {string} sig @param {number[]} args  the 32-bit layout's dwords, an address whole
 * @param {4 | 8} pointerSize
 */
export function passedOn(sig, args, pointerSize){
    const { quadword } = pointerWidth(pointerSize);
    let at = 0;
    return parametersOf(partsOf(sig).params).flatMap(({ words })=>{
        const from = at;
        at += words;
        return words === 2
            ? quadword(BigInt(args[from + 1] >>> 0) << 32n | BigInt(args[from] >>> 0))
            : args.slice(from, at);
    });
}

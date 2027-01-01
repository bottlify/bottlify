/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A device method's failures, said aloud. A program told D3DERR_INVALIDCALL goes on
 * without what it asked for -- a copy not made, a target not set -- and nothing on the
 * screen says why; the report must. Each method and code is said once, so a failure in a
 * frame loop is one line, with the arguments of its first call: "answered
 * D3DERR_INVALIDCALL" alone does not say which of a program's textures was refused.
 */

import { wholeAddress } from '../../../system/address.js';
import { LateAnswer } from '../../../system/late-answer.js';

/** The failures a device method answers with, by name. */
const HRESULT_NAMES = new Map([
    [0x8876086c, 'D3DERR_INVALIDCALL'], [0x8876086a, 'D3DERR_NOTAVAILABLE'],
    [0x8876017c, 'D3DERR_OUTOFVIDEOMEMORY'], [0x88760868, 'D3DERR_DEVICELOST'],
    [0x88760869, 'D3DERR_DEVICENOTRESET'], [0x88760866, 'D3DERR_NOTFOUND'],
    [0x88760867, 'D3DERR_MOREDATA'], [0x8876081d, 'D3DERR_CONFLICTINGRENDERSTATE'],
    [0x80004001, 'E_NOTIMPL'], [0x80070057, 'E_INVALIDARG'], [0x8007000e, 'E_OUTOFMEMORY'],
    [0x80004005, 'E_FAIL'],
]);

/**
 * Failures that answer a question rather than refuse a call: a getter's
 * D3DERR_NOTFOUND says nothing is bound at that place.
 */
const ANSWERS = new Set(['GetRenderTarget:2289436774', 'GetDepthStencilSurface:2289436774']);

/** @param {number} hr */
const hresultName = hr=>HRESULT_NAMES.get(hr >>> 0) ?? `0x${(hr >>> 0).toString(16)}`;

/**
 * A reporter for one API's device methods.
 *
 * @param {string} api   'Direct3D 9'
 * @param {((api: string, detail: string, severity?: 'loss') => void) | undefined} divergence
 * @returns {(name: string, answer: any, args?: number[]) => any}  the answer, passed
 *     through, a promise too
 */
export function loudRefusals(api, divergence){
    /** @type {Set<string>} */
    const said = new Set();
    /** @param {string} name @param {any} hr @param {number[]} [args] */
    const say = (name, hr, args)=>{
        if (typeof hr === 'number' && (hr & 0x80000000) !== 0 && divergence)
        {
            const key = `${name}:${hr >>> 0}`;
            if (!said.has(key) && !ANSWERS.has(key))
            {
                said.add(key);
                const asked = args ? `(${args.map(arg=>(typeof arg === 'number'
                    ? `0x${wholeAddress(arg).toString(16)}` : String(arg))).join(', ')})` : '';
                divergence(api, `${name}${asked} answered ${hresultName(hr)}`);
            }
        }
        return hr;
    };
    // Apart: the closure here would cost every call of the device's a scope.
    /** @param {string} name @param {Promise<any>} answer @param {number[]} [args] */
    const sayLater = (name, answer, args)=>answer.then(hr=>say(name, hr, args));
    return (name, answer, args)=>{
        if (!(answer instanceof Promise))
        {
            return say(name, answer, args);
        }
        if (answer instanceof LateAnswer)
        {
            say(name, answer.value, args);
            return answer;
        }
        return sayLater(name, answer, args);
    };
}

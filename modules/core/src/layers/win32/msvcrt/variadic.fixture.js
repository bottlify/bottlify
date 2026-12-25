/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A variadic function called as C calls it, its arguments after the declared ones: they are put
 * in guest memory, a slot each, and the handler is given where, as the bridge gives it.
 */

import { argBytesOf } from '../../../system/signature.js';
import { createScanStore } from './scan.js';
import { createTextForms } from './text-forms.js';

/**
 * msvcrt's scans of a string over a memory, with no runtime around them.
 *
 * @template {string} N
 * @param {{ guest: any }} host @param {N[]} names @returns {Record<N, any>}
 */
export const scansOver = (host, names)=>createTextForms({ guest: host.guest, errno: ()=>{},
    text: ()=>'', values: ()=>[], store: createScanStore(/** @type {any} */ (host)),
    toConsole: ()=>{}, streams: ()=>null })(names);

/**
 * A runtime's table, each variadic function's handler taking its arguments one after another.
 *
 * @template {Record<string, any>} T
 * @param {T} table
 * @param {Pick<import('../common/guest.js').Guest, 'setPtr' | 'set64' | 'pointerSize'>} guest
 * @param {number} at  Where the arguments go.
 * @returns {T}
 */
export function spreadLists(table, guest, at){
    const spread = /** @type {any} */ ({ ...table });
    /** One function under two names stays one. @type {Map<any, any>} */
    const made = new Map();
    for (const key of Reflect.ownKeys(table))
    {
        const spec = spread[key];
        if (!spec?.sig?.includes('...'))
        {
            continue;
        }
        if (!made.has(spec))
        {
            const fixed = /** @type {number} */ (argBytesOf({ sig: spec.sig })) / 4;
            made.set(spec, { ...spec, handler: (/** @type {any[]} */ args)=>{
                args.slice(fixed).forEach((value, slot)=>
                    (typeof value === 'bigint' ? guest.set64 : guest.setPtr)(
                        at + slot * guest.pointerSize, value));
                return spec.handler([...args.slice(0, fixed), at]);
            } });
        }
        spread[key] = made.get(spec);
    }
    return spread;
}

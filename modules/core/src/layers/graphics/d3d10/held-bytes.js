/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What Direct3D 10 and 11 resources hold in the bottle, by kind: which copies
 * of the program's bytes a run pays for is read off a real title's report.
 */

import { createHeldBy } from '../internal/held-by.js';
import { D3D10_RESOURCE_DIMENSION } from './constants.js';

/**
 * The kind of a resource's held bytes.
 *
 * @param {any} resource
 * @param {{ format: string | null, storage: any }} layout
 * @param {boolean} given  whether the program gave it first bytes
 */
export function heldKind(resource, layout, given){
    const shape = resource.dimension === D3D10_RESOURCE_DIMENSION.BUFFER ? 'buffer' : 'texture';
    if (resource.desc.CPUAccessFlags)
    {
        return `mapped-${shape}`;
    }
    if (shape === 'texture')
    {
        if (!layout.format)
        {
            return 'texture-undrawn';
        }
        if (layout.storage?.depth)
        {
            return 'texture-depth';
        }
        if (layout.storage?.conversion)
        {
            return 'texture-converted';
        }
    }
    return `${shape}-${given ? 'given' : 'later'}`;
}

/** The bytes held by holders the collector may be the one to let go of. */
export function createHeldByHolder(){
    const by = createHeldBy();
    /** Each holder's kind and bytes. @type {WeakMap<object, { kind: string, bytes: number }>} */
    const holders = new WeakMap();
    const collected = new FinalizationRegistry(
        (/** @type {{ kind: string, bytes: number }} */ one)=>by.gave(one.kind, one.bytes));
    return {
        /** @param {object} holder @param {string} kind @param {number} bytes */
        held(holder, kind, bytes){
            by.took(kind, bytes);
            const one = { kind, bytes };
            holders.set(holder, one);
            collected.register(holder, one, holder);
        },
        /** @param {object} holder */
        letGo(holder){
            const one = holders.get(holder);
            if (one)
            {
                holders.delete(holder);
                collected.unregister(holder);
                by.gave(one.kind, one.bytes);
            }
        },
        line: by.line,
    };
}

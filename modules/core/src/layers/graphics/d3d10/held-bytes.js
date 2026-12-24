/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What Direct3D 10 and 11 resources hold in the bottle, by kind: which copies
 * of the program's bytes a run pays for is read off a real title's report.
 */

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

/** The bytes held now by kind, and the most each came to. */
export function createHeldBy(){
    /** @type {Map<string, { count: number, bytes: number, most: number }>} */
    const kinds = new Map();
    /** Each holder's kind and bytes. @type {WeakMap<object, { kind: string, bytes: number }>} */
    const holders = new WeakMap();
    // One let go of by the collector is taken off as its bytes are.
    const collected = new FinalizationRegistry(
        (/** @type {{ kind: string, bytes: number }} */ one)=>takeOff(one));
    /** @param {{ kind: string, bytes: number }} one */
    const takeOff = ({ kind, bytes })=>{
        const now = /** @type {{ count: number, bytes: number }} */ (kinds.get(kind));
        now.count--;
        now.bytes -= bytes;
    };
    return {
        /** @param {object} holder @param {string} kind @param {number} bytes */
        held(holder, kind, bytes){
            const now = kinds.get(kind) ?? { count: 0, bytes: 0, most: 0 };
            kinds.set(kind, now);
            now.count++;
            now.bytes += bytes;
            now.most = Math.max(now.most, now.bytes);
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
                takeOff(one);
            }
        },
        /** As one line, which a report keeps where it drops a deeper structure. */
        line: ()=>[...kinds].sort(([, one], [, two])=>two.most - one.most)
            .map(([kind, { count, bytes, most }])=>`${kind} ${count}: ${mib(bytes)} MiB`
                + ` (most ${mib(most)})`).join('; ') || 'nothing',
    };
}

/** @param {number} bytes */
const mib = bytes=>(bytes / (1 << 20)).toFixed(2);

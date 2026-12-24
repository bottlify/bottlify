/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The bytes of the program's resources held in the bottle, counted by kind, so
 * that a real title's report says which copies cost what.
 */

/** @param {number} bytes */
const mib = bytes=>(bytes / (1 << 20)).toFixed(2);

/** The bytes held now by kind, and the most each came to. */
export function createHeldBy(){
    /** @type {Map<string, { count: number, bytes: number, most: number }>} */
    const kinds = new Map();
    return {
        /** @param {string} kind @param {number} bytes */
        took(kind, bytes){
            let now = kinds.get(kind);
            if (!now)
            {
                now = { count: 0, bytes: 0, most: 0 };
                kinds.set(kind, now);
            }
            now.count++;
            now.bytes += bytes;
            now.most = Math.max(now.most, now.bytes);
        },
        /** @param {string} kind  one `took` was given @param {number} bytes */
        gave(kind, bytes){
            const now = /** @type {{ count: number, bytes: number }} */ (kinds.get(kind));
            now.count--;
            now.bytes -= bytes;
        },
        /** As one line, which a report keeps where it drops a deeper structure. */
        line: ()=>[...kinds].sort(([, one], [, two])=>two.most - one.most)
            .map(([kind, { count, bytes, most }])=>`${kind} ${count}: ${mib(bytes)} MiB`
                + ` (most ${mib(most)})`).join('; ') || 'nothing',
    };
}

/**
 * What a Direct3D 8 or 9 device's textures and buffers are counted as, by `D3DPOOL`: a managed
 * one's copy is owed by contract, a default one's is not.
 */
export const TEXTURES_BY_POOL = Object.freeze(['texture-default', 'texture-managed',
    'texture-systemmem', 'texture-scratch']);
export const BUFFERS_BY_POOL = Object.freeze(['buffer-default', 'buffer-managed',
    'buffer-systemmem', 'buffer-scratch']);

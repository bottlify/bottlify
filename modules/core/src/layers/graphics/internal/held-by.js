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
        /**
         * As one line, which a report keeps where it drops a deeper structure.
         *
         * @param {boolean} [most]  with the most each came to
         */
        line: (most = true)=>[...kinds].sort(([, one], [, two])=>two.most - one.most)
            .map(([kind, now])=>`${kind} ${now.count}: ${mib(now.bytes)} MiB${
                most ? ` (most ${mib(now.most)})` : ''}`).join('; ') || 'nothing',
    };
}

/**
 * What a Direct3D 8 or 9 device's textures and buffers are counted as, by `D3DPOOL`: a managed
 * one's copy is owed by contract, a default one's is not.
 */
export const TEXTURES_BY_POOL = Object.freeze(['texture-default', 'texture-managed',
    'texture-systemmem', 'texture-scratch']);
const BUFFERS_BY_POOL = Object.freeze(['buffer-default-static', 'buffer-managed',
    'buffer-systemmem', 'buffer-scratch']);

/** D3DUSAGE_DYNAMIC. */
const DYNAMIC = 0x200;

/**
 * What such a device's buffer is counted as: a default one written over and over apart from one
 * that is filled at a load.
 *
 * @param {number} pool @param {number} usage
 */
export const bufferKind = (pool, usage)=>(pool === 0 && (usage & DYNAMIC) !== 0
    ? 'buffer-default-dynamic' : BUFFERS_BY_POOL[pool]);

/** D3DPOOL_MANAGED. */
const MANAGED = 1;

/**
 * Whether a buffer's bytes are guest memory's alone, its copy on the GPU written from there
 * (A302): every one but a dynamic buffer, whose many small writes gather in a copy of the
 * renderer's for one upload a frame, as Direct3D 7's all do (`gathered`). A managed one is,
 * whatever its usage says.
 *
 * @param {{ pool?: number, usage?: number, gathered?: boolean }} buffer
 */
export const inGuestAlone = buffer=>!buffer.gathered && (buffer.pool === MANAGED
    || ((buffer.usage ?? 0) & DYNAMIC) === 0);

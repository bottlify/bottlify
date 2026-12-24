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

/** What a Direct3D 8 or 9 pool is called in the count, by `D3DPOOL`. */
const POOLS = Object.freeze(['default', 'managed', 'systemmem', 'scratch']);

/**
 * A Direct3D 8 or 9 device's allocator, counting what each pool's textures and buffers take:
 * a managed one's copy is owed by contract, a default one's is not.
 *
 * @param {(bytes: number, cleared?: boolean) => number} allocate
 * @param {(address: number) => void} free
 */
export function countedByPool(allocate, free){
    const by = createHeldBy();
    /** What each address was taken for. @type {Map<number, { kind: string, bytes: number }>} */
    const taken = new Map();
    /** @param {string} kind @param {boolean} [cleared] */
    const taker = (kind, cleared = true)=>(/** @type {number} */ bytes)=>{
        const address = allocate(bytes, cleared);
        by.took(kind, bytes);
        taken.set(address, { kind, bytes });
        return address;
    };
    const textures = POOLS.map(pool=>taker(`texture-${pool}`));
    const buffers = POOLS.map(pool=>taker(`buffer-${pool}`));
    return {
        /** @param {number} pool @returns {(bytes: number) => number} */
        texture: pool=>textures[pool] ?? textures[0],
        /** @param {number} pool @returns {(bytes: number) => number} */
        buffer: pool=>buffers[pool] ?? buffers[0],
        /** A surface of its own: a back buffer, a depth buffer, an offscreen one. */
        surface: taker('surface'),
        target: taker('target'),
        /** A target's bytes left as the heap had them. */
        unread: taker('target', false),
        /** @param {number} address */
        free(address){
            const one = taken.get(address);
            if (one)
            {
                taken.delete(address);
                by.gave(one.kind, one.bytes);
            }
            free(address);
        },
        line: by.line,
    };
}

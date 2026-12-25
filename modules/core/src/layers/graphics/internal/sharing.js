/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Resources one device makes and another opens by a handle, each with an object of its own over
 * one storage: Direct3D 10 and 11 and Direct3D 9Ex alike. A process's devices draw with one GPU,
 * and see each other's writes in the order the program made them (`remote/order.js`).
 *
 * A legacy (KMT) handle is a number of the system's range, never closed or duplicated. An NT
 * handle is a kernel object of the process (`DxgkSharedResource`) that names the same share.
 */

/** Where the legacy handles start: is_kmt_handle in Windows' tests is `h & 0xc0000000`. */
const FIRST_KMT = 0xc0000100;
/** How many of them a root has, and how many roots there are of. */
const ROOT_SHARES = 1 << 20;
const MOST_ROOTS = 255;

/**
 * @typedef {Object} Share
 * @property {number} key  The legacy handle; also what an NT handle names.
 * @property {boolean} nt  Made with SHARED_NTHANDLE: opened only by an NT handle.
 * @property {any} resource  The object it was made as.
 * @property {any} [backing]  Direct3D 10's: the storage and
 * @property {readonly string[]} [interfaces]  the interfaces every object of it has.
 * @property {any} desc  What it is, as Direct3D 10 describes a texture; null for one it has no
 *     description of, which Direct3D 9 alone opens.
 * @property {number} format  Its D3DFORMAT; 0 for one Direct3D 9 does not open.
 * @property {{ width: number, height: number, levels: number }} size
 * @property {any} texture  The GPU's texture; null where nothing is drawn.
 * @property {number} holders  Objects over it that are alive.
 * @property {number} users  Renderers over its texture, which goes with the last.
 * @property {{ key: number, owner: any, abandoned: boolean,
 *     waiters: Set<() => void> } | null} mutex
 */

/**
 * What the roots of one process share. A handle is numbered by the root that made it, so that a
 * root recorded and its twin that draws give each the same.
 *
 * @param {() => void} [started]  called with each share made
 */
export function createShares(started){
    /** @type {Map<number, Share>} */
    const shares = new Map();
    /** The share a GPU texture is of. @type {WeakMap<object, Share>} */
    const ofTexture = new WeakMap();
    return {
        /**
         * @param {number} root @param {any} [backend]  the GPU's, which outlives the root
         */
        of: (root, backend = null)=>sharingOf({ shares, ofTexture, started }, root, backend),
    };
}

/** @typedef {ReturnType<typeof sharingOf>} Sharing  what one root shares, and opens */

/**
 * @param {{ shares: Map<number, Share>, ofTexture: WeakMap<object, Share>,
 *     started?: () => void }} all
 * @param {number} root @param {any} backend
 */
function sharingOf({ shares, ofTexture, started }, root, backend){
    let next = 0;
    return {
        backend,

        /**
         * @param {any} resource
         * @param {{ desc: any, format: number, backing?: any, nt?: boolean, keyed?: boolean,
         *     interfaces?: readonly string[], size?: Share['size'] }} kind
         * @returns {Share}
         */
        share(resource, kind){
            const { desc, format, backing, interfaces, nt = false, keyed = false } = kind;
            const size = kind.size ?? { width: desc?.Width ?? 0, height: desc?.Height ?? 0,
                levels: desc?.MipLevels ?? 0 };
            const key = (FIRST_KMT + 4 * ((root % MOST_ROOTS) * ROOT_SHARES + next++)) >>> 0;
            /** @type {Share} */
            const made = { key, nt, resource, backing, interfaces, desc, format, size,
                texture: null,
                holders: 1, users: 0,
                mutex: keyed ? { key: 0, owner: null, abandoned: false, waiters: new Set() }
                    : null };
            shares.set(key, made);
            started?.();
            return made;
        },

        /**
         * A renderer draws with the share's texture from now on: the one it made, where the
         * share has none yet.
         *
         * @param {Share} share @param {any} [texture] @returns {any} the texture
         */
        use(share, texture = null){
            if (share.texture === null && texture !== null)
            {
                share.texture = texture;
                ofTexture.set(texture, share);
            }
            share.users += share.texture === null ? 0 : 1;
            return share.texture;
        },

        /**
         * A renderer lets go of a texture: whether it was a share's, and so not that
         * renderer's to destroy.
         *
         * @param {any} texture
         */
        leave(texture){
            const share = ofTexture.get(texture);
            if (!share)
            {
                return false;
            }
            if (--share.users === 0)
            {
                ofTexture.delete(texture);
                backend.destroyTexture(texture);
            }
            return true;
        },

        /** @param {number} key @returns {Share | null} */
        find(key){
            return shares.get(key >>> 0) ?? null;
        },

        /** @param {Share} share */
        hold(share){
            share.holders++;
        },

        /**
         * An object over a share is gone: a mutex it held is abandoned, and the
         * share with its last object.
         *
         * @param {Share} share @param {any} device  the device the object was of
         * @returns {boolean} whether it was the last
         */
        letGo(share, device){
            const mutex = share.mutex;
            if (mutex && mutex.owner === device)
            {
                mutex.owner = null;
                mutex.abandoned = true;
                wake(mutex);
            }
            share.holders--;
            if (share.holders > 0)
            {
                return false;
            }
            shares.delete(share.key);
            return true;
        },
    };
}

/** Those that wait for a keyed mutex look again. @param {NonNullable<Share['mutex']>} mutex */
export function wake(mutex){
    for (const waiter of mutex.waiters)
    {
        waiter();
    }
}

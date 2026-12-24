/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a bundle's block cache (`cache.js`) left in the origin's store, read
 * without the engine and without opening anything for writing: what a page asks
 * before a start (how much of a bundle is here), and a bundle put together from
 * the cache alone. A consumer of the cache layer's store, so it lives beside
 * the facade and not in the filesystem layer, which does not require the cache.
 */

import { readStore } from './layers/cache/store.js';
import { Codec, HEADER_SIZE, openBundle, withManifest } from './layers/filesystem/internal/bundle/format.js';
import { blockCacheName, blockPrefixOf } from './layers/filesystem/internal/bundle/saved.js';

/**
 * The blocks of a bundle the origin's store holds as its last saved index
 * names them, read without opening anything for writing (a page asking, the
 * engine elsewhere): each block's pack and place, by the block's own name
 * (its index, `order`), those past their pack's end left out. Null where
 * there is no store or no index; an error of the origin's other than a file
 * not found rejects.
 *
 * @param {any} root  the origin's file system
 * @param {string} name  the cache's (`blockCacheName`)
 * @returns {Promise<Pick<import('./layers/cache/store.js').SavedStore,
 *     'bodies' | 'slice' | 'whole'> | null>}
 */
export async function savedBlocks(root, name){
    const saved = await readStore(root);
    if (saved === null)
    {
        return null;
    }
    const prefix = blockPrefixOf(name);
    /** @type {Map<string, import('./layers/cache/store.js').SavedPlace>} */
    const bodies = new Map();
    for (const [body, place] of saved.bodies)
    {
        if (body.startsWith(prefix))
        {
            bodies.set(body.slice(prefix.length), place);
        }
    }
    return { bodies, slice: saved.slice, whole: saved.whole };
}

/** Whether block `index` is a block of the translation seed, the translator's store's. */
const inSeed = (/** @type {any} */ bundle, /** @type {number} */ index)=>{
    const seed = bundle.translations;
    return Boolean(seed) && index >= seed.firstBlock && index < seed.firstBlock + seed.blocks;
};

/**
 * How much of a bundle this machine already holds, read from the cache's
 * index without opening it for writing: what a page asks before a start, to
 * say whether the game is here whole. The blocks of the translation seed are
 * not counted, being the translator's store's and read once.
 *
 * @param {Object} options
 * @param {any} options.root  The origin's file system (`navigator.storage.getDirectory()`).
 * @param {string} options.id  The bundle's id, as the engine is given it.
 * @param {{ fingerprint: string, blockCount: number,
 *     block: (index: number) => { packed: number, codec: number, length: number },
 *     translations: { firstBlock: number, blocks: number } | null }} options.bundle  Opened.
 * @returns {Promise<{ blocks: number, resident: number, bytes: number, residentBytes: number }>}
 */
export async function bundleResidency({ root, id, bundle }){
    const saved = await savedBlocks(root, blockCacheName(id, bundle.fingerprint));
    const out = { blocks: 0, resident: 0, bytes: 0, residentBytes: 0 };
    for (let index = 0; index < bundle.blockCount; index++)
    {
        if (inSeed(bundle, index))
        {
            continue;
        }
        const { packed, length } = bundle.block(index);
        out.blocks++;
        out.bytes += packed;
        if (saved?.bodies.get(String(index))?.length === length)
        {
            out.resident++;
            out.residentBytes += packed;
        }
    }
    return out;
}

/**
 * A bundle as this machine holds it, put together as a container of its own
 * from the block cache alone: a game played or downloaded here is saved
 * without its bytes fetched again. Only the index is read from the container,
 * and with it the description to write in. Every block comes out stored, as
 * the cache keeps it decoded, and without its checksum, which was of the
 * packed bytes; the translation seed is left out, being the translator's
 * store's and not the cache's, and the next start translates afresh.
 *
 * @param {Object} options
 * @param {any} options.root  The origin's file system (`navigator.storage.getDirectory()`).
 * @param {string} options.id  The bundle's id, as the engine is given it.
 * @param {import('./layers/filesystem/internal/bundle/format.js').FetchRange} options.fetchRange  The container.
 * @param {import('./layers/filesystem/internal/bundle/format.js').IndexDecode} options.decode
 * @param {Record<string, unknown> | null} options.manifest
 * @returns {Promise<Blob | null>}  A Blob of slices of the cache, copied only as it is
 *     read; null when the cache does not hold every block whole.
 */
export async function cachedBundle({ root, id, fetchRange, decode, manifest }){
    /** @type {Map<string, Promise<Uint8Array>>} */
    const fetched = new Map();
    /** @type {import('./layers/filesystem/internal/bundle/format.js').FetchRange} */
    const once = (offset, length)=>{
        const key = `${offset}+${length}`;
        if (!fetched.has(key))
        {
            fetched.set(key, fetchRange(offset, length));
        }
        return /** @type {Promise<Uint8Array>} */ (fetched.get(key));
    };
    const bundle = await openBundle(once, decode);
    const saved = await savedBlocks(root, blockCacheName(id, bundle.fingerprint));
    if (saved === null)
    {
        return null;
    }
    /** @type {Blob[]} */
    const parts = [];
    /** @type {import('./layers/cache/store.js').SavedPlace[]} */
    const used = [];
    let whole = true;
    const { header, index } = await withManifest(once, decode, manifest, stored=>{
        let offset = HEADER_SIZE;
        stored.blocks = stored.blocks.map((/** @type {any} */ record, /** @type {number} */ at)=>{
            if (inSeed(bundle, at))
            {
                return { offset, packed: 0, codec: Codec.STORED };
            }
            const { length } = bundle.block(at);
            const body = saved.bodies.get(String(at));
            // A body of another length is not this block as a read hands it out.
            whole &&= body?.length === length;
            if (body?.length === length)
            {
                used.push(body);
                parts.push(saved.slice(body));
            }
            const laid = { ...record, offset, packed: length, codec: Codec.STORED };
            delete laid.crc;
            offset += length;
            return laid;
        });
        delete stored.translations;
        return offset;
    });
    // One at a time: a block a power cut tore is told from its sum, not written into the file.
    for (let at = 0; whole && at < used.length; at++)
    {
        whole = await saved.whole(used[at]);
    }
    return whole ? new Blob(/** @type {BlobPart[]} */ ([header, ...parts, index])) : null;
}

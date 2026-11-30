/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The origin's store: the folder of the origin's private file system the
 * run's cache keeps its disk in (`process/run-cache.js`), one for every run.
 * Cellar keeps it - its packs, its index, their compaction - and one keeper
 * at a time manages it. What is here is what a page reads of it without a
 * keeper (the index as last saved, `readStore`) and leaves for the next
 * keeper to let go of (`forgetLater`), as only a keeper writes the index.
 */

import { INDEX_FILES, packFile, readSaved } from '@bottlify/cellar/advanced';
import { utf8 } from '../../system/text.js';

const STORE_NAME = 'bottlify-cache';

/**
 * The version of the names and bodies the store holds: a run of another
 * version opens a store of its own, and the one it does not read goes.
 */
export const STORE_VERSION = 1;

/** The store's folder, under the origin's root. */
export const STORE_FOLDER = `${STORE_NAME}.v${STORE_VERSION}`;

/** Whether a folder at the origin's root is a store of another version. */
export const isOtherStore = (/** @type {string} */ name)=>name !== STORE_FOLDER
    && name.startsWith(`${STORE_NAME}.v`);

/**
 * The file a page writes the prefixes of the names it let go of into, one a
 * line, for the next keeper to release as it opens (`forgotten`).
 */
const FORGET_FILE = 'forget';

/** @param {any} error @returns {null} */
const notFound = error=>{
    if (error?.name === 'NotFoundError')
    {
        return null;
    }
    throw error;
};

/** @param {any} root */
const folderOf = root=>root.getDirectoryHandle(STORE_FOLDER).catch(notFound);

/** @param {any} directory @param {string} file @returns {Promise<Blob | null>} */
const fileOf = (directory, file)=>directory.getFileHandle(file)
    .then((/** @type {any} */ handle)=>handle.getFile()).catch(notFound);

/**
 * @typedef {{ pack: number, offset: number, length: number }} SavedPlace
 * @typedef {{ bodies: Map<string, SavedPlace>, modified: number,
 *     slice: (body: SavedPlace) => Blob }} SavedStore
 */

/**
 * The bodies the store holds as its last saved index names them, read without
 * opening anything for writing (a page asking, the engine elsewhere): each
 * body's pack and place, by name, those past their pack's end left out, and
 * when the index was last written (`modified`). Null where there is no store
 * or no index; an error of the origin's other than a file not found rejects.
 *
 * @param {any} root  the origin's file system
 * @returns {Promise<SavedStore | null>}
 */
export async function readStore(root){
    const directory = await folderOf(root);
    if (directory === null)
    {
        return null;
    }
    /** @type {(Uint8Array | null)[]} */
    const files = [];
    let modified = 0;
    for (const file of INDEX_FILES)
    {
        const blob = await fileOf(directory, file);
        modified = Math.max(modified, /** @type {any} */ (blob)?.lastModified ?? 0);
        files.push(blob === null ? null : new Uint8Array(await blob.arrayBuffer()));
    }
    const saved = readSaved(files);
    if (saved === null)
    {
        return null;
    }
    /** @type {Map<number, Blob | null>} */
    const packs = new Map();
    for (const number of saved.packs)
    {
        packs.set(number, await fileOf(directory, packFile(number)));
    }
    /** @type {Map<string, SavedPlace>} */
    const bodies = new Map();
    for (const [body, place] of saved.bodies)
    {
        // The index is true of the disk as of its save: a pack cut since is
        // no body.
        const blob = packs.get(place.pack);
        if (blob && place.length > 0 && place.offset + place.length <= blob.size)
        {
            bodies.set(body, place);
        }
    }
    return { bodies, modified, slice: ({ pack, offset, length })=>/** @type {Blob} */ (
        packs.get(pack)).slice(offset, offset + length) };
}

/**
 * Leaves `prefixes` for the next keeper of the store to let go of every name
 * under as it opens: what a page clears of a bottle while no run holds the
 * store, its bytes the store's again at that open and its packs' compaction.
 *
 * @param {any} root @param {string[]} prefixes
 */
export async function forgetLater(root, prefixes){
    const directory = await root.getDirectoryHandle(STORE_FOLDER, { create: true });
    const handle = await directory.getFileHandle(FORGET_FILE, { create: true });
    const before = await handle.getFile().then((/** @type {Blob} */ file)=>file.text());
    const writable = await handle.createWritable();
    await writable.write(before + prefixes.map(prefix=>`${prefix}\n`).join(''));
    await writable.close();
}

/**
 * The prefixes left to let go of (`forgetLater`), and what takes the file
 * naming them away, once the keeper opening the store released each and saved
 * an index without them: a run ended before that releases them again.
 *
 * @param {any} directory  the store's folder
 * @returns {Promise<{ prefixes: string[], taken: () => Promise<void> }>}
 */
export async function forgotten(directory){
    const file = await fileOf(directory, FORGET_FILE);
    if (file === null)
    {
        return { prefixes: [], taken: async()=>{} };
    }
    const prefixes = utf8.decode(new Uint8Array(await file.arrayBuffer())).split('\n')
        .filter(line=>line.length > 0);
    return { prefixes, taken: ()=>directory.removeEntry(FORGET_FILE) };
}

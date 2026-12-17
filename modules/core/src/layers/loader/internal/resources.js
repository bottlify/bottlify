/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The resource directory: icons, bitmaps, cursors, version blocks and strings.
 *
 * A three-level tree - type, then name, then language - of identical directory
 * nodes, and two things about it are easy to get wrong and silent when wrong.
 *
 * The first is that an entry's two dwords are read differently. Both use the top
 * bit as a tag, but the offsets underneath mean different things: every offset
 * *within the tree* is relative to the start of the resource directory, while
 * the one in the leaf, `OffsetToData`, is an RVA like any other. Reading the
 * leaf as directory-relative lands inside the tree and returns a fragment of the
 * directory as if it were the resource.
 *
 * The second is that a name is counted, not terminated: an entry tagged as named
 * points at a WORD length followed by exactly that many UTF-16 code units, with
 * no NUL after them. Reading it as a C string runs into the next name.
 */

import { fileBytes, parsePe, rvaToFileOffset } from './pe.js';
import { foldName } from '../../../system/text.js';
import { checkedSpan } from '../../../system/byte-source.js';
import { guestFields } from '../../../system/port.js';

export const DIR_RESOURCE = 2;

/** IMAGE_RESOURCE_DIRECTORY: four fields we skip, then the two counts. */
const DIRECTORY_HEADER_SIZE = 16;
const ENTRY_SIZE = 8;

/** The tag bit on both of an entry's dwords, meaning "name" and "subdirectory". */
const HIGH_BIT = 0x80000000;

/** Strings live in bundles of sixteen under this type, and nowhere else. */
export const RT_STRING = 6;

/** How many strings share one bundle. */
const STRINGS_PER_BUNDLE = 16;

/**
 * The language this machine's user interface is in: what a lookup naming no
 * language prefers, and what GetUserDefaultUILanguage answers.
 */
export const UI_LANGUAGE = 0x0409;

/** MAKELANGID(LANG_ENGLISH, SUBLANG_DEFAULT). */
const ENGLISH = 0x0409;

/** A LANGID's primary language is its low ten bits; the sublanguage is above them. */
const PRIMARY_MASK = 0x3ff;

/**
 * The languages a lookup naming none tries, in order, before settling for the
 * first there is: LANG_NEUTRAL with SUBLANG_NEUTRAL itself, then the user
 * interface's language, its primary language with
 * SUBLANG_NEUTRAL, LANG_NEUTRAL with SUBLANG_DEFAULT, and English. A program
 * that carries its dialogs in many languages gets its user's rather than
 * whichever sorts first; one that carries a neutral entry beside a localised
 * one gets the neutral, which is the one it was built to read.
 *
 * @param {number | string} language @param {number} ui
 */
const languageRank = (language, ui)=>language === 0 ? 0 : language === ui ? 1
    : language === (ui & PRIMARY_MASK) ? 2 : language === 0x400 ? 3 : language === ENGLISH ? 4 : 5;

/** Only the types worth naming in a listing; anything else is reported by number. */
const TYPE_NAMES = new Map([
    [1, 'CURSOR'], [2, 'BITMAP'], [3, 'ICON'], [4, 'MENU'], [5, 'DIALOG'],
    [RT_STRING, 'STRING'], [9, 'ACCELERATOR'], [10, 'RCDATA'],
    [12, 'GROUP_CURSOR'], [14, 'GROUP_ICON'], [16, 'VERSION'], [24, 'MANIFEST'],
]);

/**
 * A directory record or string bundle can cross physical frames. Use the
 * same field access contract for a borrowed file range and the guest port.
 * @typedef {Uint8Array | import('../../../system/port.js').GuestFields} ResourceRange
 * @typedef {Uint8Array | {length: number,
 *     at: (offset: number, length: number) => ResourceRange}} ResourceFile
 */

/** @param {ResourceRange} range */
export function resourceFields(range){
    return range instanceof Uint8Array
        ? new DataView(range.buffer, range.byteOffset, range.byteLength) : range;
}

/**
 * An image as it lies mapped, indexed by RVA: a module's own memory, read in
 * place, where Windows reads a module's resources from. Its file is no longer
 * needed once it is mapped, and a packed image's directory is the one its own
 * code left there.
 *
 * @typedef {{ mapped: ResourceFile }} MappedImage
 */

/**
 * How a directory is read, and where an RVA lies in what is read: the raw file by its
 * sections, in bytes of the host's own or read by offset where it lies, or a mapped
 * image at the RVA itself.
 *
 * @param {ResourceFile | MappedImage} source
 * @param {import('./pe.js').PeImage} image
 */
const layoutOf = (source, image)=>{
    const mapped = 'mapped' in source;
    const bytes = mapped ? source.mapped : source;
    const file = bytes instanceof Uint8Array ? fileBytes(bytes) : bytes;
    return {
        read: file.at, length: file.length, direct: bytes instanceof Uint8Array,
        /** @param {number} rva */
        at: rva=>mapped ? rva : rvaToFileOffset(image, rva),
    };
};

/**
 * One resource, found.
 *
 * @typedef {Object} FoundResource
 * @property {number} rva       Where its bytes are, relative to the image base.
 *                              Already mapped, so a caller adds the base and has
 *                              an address -- there is nothing to copy.
 * @property {number} size
 * @property {number} entryOffset  IMAGE_RESOURCE_DATA_ENTRY relative to the directory.
 * @property {number} codePage
 * @property {number | string} language
 */

/**
 * @typedef {Object} ListedResource
 * @property {number | string} type
 * @property {string} typeName   The type's usual name, or its number as text.
 * @property {number | string} name
 * @property {number | string} language
 * @property {number} rva
 * @property {number} size
 */

/**
 * Finds one resource by type, name and language.
 *
 * `null` for the language is LANG_NEUTRAL: the search `languageRank`
 * orders, ending with whatever the image has, since a title that ships one
 * locale still tags its resources with it and must be given them. A language
 * named is that language alone (Wine's kernel32 resource tests,
 * test_find_resource).
 *
 * @param {ResourceFile | MappedImage} bytes  The raw file,
 *     or the image as mapped.
 * @param {import('./pe.js').PeImage} image
 * @param {number | string} type
 * @param {number | string} name
 * @param {number | string | null} [language]
 * @param {number} [uiLanguage]  The user interface's language, for a neutral search.
 * @returns {FoundResource | null}
 */
export function findResource(bytes, image, type, name, language = null, uiLanguage = UI_LANGUAGE){
    return lookupResource(openTree(bytes, image), type, name, language, uiLanguage);
}

/**
 * The resource directory can cover the payloads too. A ranged reader starts
 * with the tables and expands the prefix only for entries the lookup visited.
 * A missing entry can change even a successful match (language fallback).
 *
 * @param {Uint8Array} bytes @param {number} limit
 * @param {string | number} type @param {string | number} name
 */
export function resourceInPrefix(bytes, limit, type, name){
    let need = 0;
    const tree = treeOf(bytes, limit, end=>{ need = Math.max(need, end); });
    const found = lookupResource(tree, type, name, null, UI_LANGUAGE);
    return { found, need };
}

/**
 * @param {ReturnType<typeof openTree>} tree
 * @param {number | string} type @param {number | string} name
 * @param {number | string | null} language @param {number} uiLanguage
 * @returns {FoundResource | null}
 */
function lookupResource(tree, type, name, language, uiLanguage){
    if (!tree)
    {
        return null;
    }

    const byType = tree.lookup(tree.root, numbered(type));
    if (byType === null)
    {
        return null;
    }
    // A level that answers with a leaf rather than a subdirectory ends the walk.
    // Two-level trees are unusual but legal, and refusing them would refuse an
    // image over a shape that costs nothing to accept.
    if (!byType.directory)
    {
        return tree.leaf(byType.offset, language ?? 0);
    }

    const byName = tree.lookup(byType.offset, numbered(name));
    if (byName === null)
    {
        return null;
    }
    if (!byName.directory)
    {
        return tree.leaf(byName.offset, language ?? 0);
    }

    let byLanguage = null;
    if (language !== null)
    {
        byLanguage = tree.lookup(byName.offset, language);
    }
    else
    {
        let best = Infinity;
        for (const candidate of tree.entries(byName.offset))
        {
            const rank = languageRank(candidate.key, uiLanguage);
            if (rank < best)
            {
                best = rank;
                byLanguage = candidate;
                if (rank === 0)
                {
                    break;
                }
            }
        }
    }
    if (byLanguage === null || byLanguage.directory)
    {
        return null;
    }
    return tree.leaf(byLanguage.offset, byLanguage.key);
}

/**
 * A type or name given as text that is `#` and decimal digits names that
 * integer, as FindResource documents: a resource script's numeric id
 * travelling as a string ("#100" is 100), whoever looks it up.
 *
 * @param {number | string} key
 * @returns {number | string}
 */
function numbered(key){
    if (typeof key !== 'string')
    {
        return key;
    }
    const digits = /^#(\d+)$/.exec(key);
    return digits && Number(digits[1]) < 0x10000 ? Number(digits[1]) : key;
}

/**
 * Reads one string resource.
 *
 * Strings are not stored one per identifier. Sixteen of them share a bundle
 * whose own resource id is `(id >> 4) + 1`, and inside it they sit end to end,
 * each a WORD length followed by that many UTF-16 code units. The length counts
 * code units rather than bytes, and the bundle id is one-based rather than
 * zero-based; either mistaken quietly returns a different string, which is worse
 * than returning none.
 *
 * A slot whose length is zero holds no string. That is how a gap in a range of
 * identifiers is stored, so it is absence rather than an empty string.
 *
 * @param {ResourceFile | MappedImage} bytes  The raw file,
 *     or the image as mapped.
 * @param {import('./pe.js').PeImage} image
 * @param {number} id
 * @param {number | string | null} [language]
 * @returns {string | null}
 */
export function loadString(bytes, image, id, language = null){
    const wanted = id >>> 0;
    const found = findResource(
        bytes, image, RT_STRING, (wanted >> 4) + 1, language);
    if (!found)
    {
        return null;
    }
    const layout = layoutOf(bytes, image);
    /** @type {number} */
    let at;
    try
    {
        at = layout.at(found.rva);
    }
    catch {
        // Data outside every section: a file that describes a table it does
        // not hold, as a packed image does until its own code unpacks it.
        return null;
    }
    return stringInBundle(layout.read(at, found.size), wanted & STRINGS_PER_BUNDLE - 1);
}

/**
 * The string in one slot of a string bundle's bytes; null for an empty slot,
 * and for one the bytes end before.
 *
 * @param {ResourceRange} bundle @param {number} slot
 * @returns {string | null}
 */
export function stringInBundle(bundle, slot){
    const view = resourceFields(bundle);
    let at = 0;
    for (let index = 0; index < STRINGS_PER_BUNDLE; index++)
    {
        if (at + 2 > view.byteLength)
        {
            return null;
        }
        const length = view.getUint16(at, true);
        at += 2;
        if (index === slot)
        {
            if (length === 0 || at + length * 2 > view.byteLength)
            {
                return null;
            }
            let text = '';
            for (let unit = 0; unit < length; unit++)
            {
                text += String.fromCharCode(view.getUint16(at + unit * 2, true));
            }
            return text;
        }
        at += length * 2;
    }
    return null;
}

/**
 * Everything an image carries, flattened.
 *
 * Worth having because it turns a question into a fact: an executable that will
 * not load a string either has none, or has them somewhere this reader is not
 * looking, and a listing says which without guessing.
 *
 * @param {ResourceFile | MappedImage} bytes  The raw file,
 *     or the image as mapped.
 * @param {import('./pe.js').PeImage} image
 * @returns {ListedResource[]}
 */
export function listResources(bytes, image){
    /** @type {ListedResource[]} */
    const found = [];
    visitResources(bytes, image, (type, name, language, rva, size)=>{
        found.push({ type, name, language, rva, size,
            typeName: typeof type === 'number' ? TYPE_NAMES.get(type) ?? String(type) : type });
        return true;
    });
    return found;
}

/**
 * Visit each valid leaf while the directory is borrowed. Return false
 * from the callback as soon as the answer is known.
 * @param {ResourceFile | MappedImage} bytes
 * @param {import('./pe.js').PeImage} image
 * @param {(type: number | string, name: number | string, language: number | string,
 *     rva: number, size: number) => boolean} each
 */
export function visitResources(bytes, image, each){
    const tree = openTree(bytes, image);
    if (!tree)
    {
        return;
    }
    for (const type of tree.entries(tree.root))
    {
        if (!type.directory)
        {
            continue;
        }
        for (const name of tree.entries(type.offset))
        {
            if (!name.directory)
            {
                continue;
            }
            for (const language of tree.entries(name.offset))
            {
                if (!language.directory && !tree.visitLeaf(language.offset, type.key,
                    name.key, language.key, each))
                {
                    return;
                }
            }
        }
    }
}

/**
 * The directory, and the three readings that only make sense inside it.
 *
 * Every offset here is measured from the directory's own start, so the base is
 * bound once and the walk never has to remember which of its numbers are
 * relative to what.
 *
 * @param {ResourceFile | MappedImage} source
 * @param {import('./pe.js').PeImage} image
 */
function openTree(source, image){
    const directory = image.directories[DIR_RESOURCE];
    if (!directory || directory.size === 0)
    {
        return null;
    }

    const layout = layoutOf(source, image);
    const start = layout.at(directory.address);
    const limit = Math.min(directory.size, layout.length - start);
    if (limit <= 0)
    {
        return null;
    }
    if (layout.direct)
    {
        return treeOf(layout.read(start, limit), limit);
    }
    // A module may span unrelated or absent pages. Keep only the current
    // window, expanding across a boundary only for a record that straddles it.
    /** @param {number} offset @param {number} span */
    const windowAt = (offset, span)=>{
        const room = 0x1000 - (start + offset) % 0x1000;
        return layout.read(start + offset, Math.min(limit - offset, Math.max(room, span)));
    };
    return treeOf(windowAt(0, DIRECTORY_HEADER_SIZE), limit, undefined, windowAt);
}

/**
 * @param {ResourceRange} bytes @param {number} limit @param {(end: number) => void} [missing]
 * @param {(offset: number, span: number) => ResourceRange} [windowAt]
 */
function treeOf(bytes, limit, missing, windowAt){
    let view = resourceFields(bytes);
    let base = 0;

    /** A node outside the directory is a malformed image, not a resource. */
    const within = (/** @type {number} */ offset, /** @type {number} */ span)=>{
        const end = offset + span;
        if (offset < 0 || end > limit)
        {
            return false;
        }
        if (base + offset >= 0 && base + end <= view.byteLength)
        {
            return true;
        }
        if (!windowAt)
        {
            missing?.(end);
            return false;
        }
        const next = windowAt(offset, span);
        view = resourceFields(next);
        base = -offset;
        return span <= view.byteLength;
    };

    /**
     * The entries of one directory node, in file order: named first, then id.
     *
     * @param {number} offset  Of the node, from the directory's start.
     */
    const entries = function *(offset){
        if (!within(offset, DIRECTORY_HEADER_SIZE))
        {
            return;
        }
        const at = base + offset;
        const count = view.getUint16(at + 12, true) + view.getUint16(at + 14, true);
        for (let index = 0; index < count; index++)
        {
            const entry = offset + DIRECTORY_HEADER_SIZE + index * ENTRY_SIZE;
            if (!within(entry, ENTRY_SIZE))
            {
                return;
            }
            const first = view.getUint32(base + entry, true);
            const second = view.getUint32(base + entry + 4, true);
            yield {
                key: (first & HIGH_BIT) !== 0
                    ? readName(first & ~HIGH_BIT)
                    : first >>> 0,
                directory: (second & HIGH_BIT) !== 0,
                offset: second & ~HIGH_BIT,
            };
        }
    };

    /**
     * An IMAGE_RESOURCE_DIR_STRING_U: a count of code units, then that many,
     * with nothing after them to stop at.
     *
     * @param {number} offset
     */
    function readName(offset){
        if (!within(offset, 2))
        {
            return '';
        }
        const length = view.getUint16(base + offset, true);
        if (!within(offset, 2 + length * 2))
        {
            return '';
        }
        let text = '';
        for (let unit = 0; unit < length; unit++)
        {
            text += String.fromCharCode(view.getUint16(base + offset + 2 + unit * 2, true));
        }
        return text;
    }

    return {
        root: 0,
        entries,

        /**
         * The entry a key names, or the first one when the key is null.
         *
         * Names match without regard to case, which is what the API promises and
         * what a program relying on it depends on.
         *
         * @param {number} node
         * @param {number | string | null} key
         */
        lookup(node, key){
            for (const entry of entries(node))
            {
                if (key === null)
                {
                    return entry;
                }
                if (typeof key === 'string' && typeof entry.key === 'string')
                {
                    if (foldName(key) === foldName(entry.key))
                    {
                        return entry;
                    }
                    continue;
                }
                if (entry.key === key)
                {
                    return entry;
                }
            }
            return null;
        },

        /**
         * @param {number} offset @param {number | string} type
         * @param {number | string} name @param {number | string} language
         * @param {Parameters<typeof visitResources>[2]} each
         */
        visitLeaf(offset, type, name, language, each){
            if (!within(offset, 16))
            {
                return true;
            }
            const at = base + offset;
            return each(type, name, language, view.getUint32(at, true),
                view.getUint32(at + 4, true));
        },

        /**
         * IMAGE_RESOURCE_DATA_ENTRY. Its first field is an RVA, unlike every
         * other offset in this directory.
         *
         * @param {number} offset
         * @param {number | string} language
         * @returns {FoundResource | null}
         */
        leaf(offset, language){
            if (!within(offset, 16))
            {
                return null;
            }
            const at = base + offset;
            return {
                rva: view.getUint32(at, true),
                size: view.getUint32(at + 4, true),
                codePage: view.getUint32(at + 8, true),
                entryOffset: offset,
                language,
            };
        },
    };
}

/**
 * A synchronous consumer of a mapped resource borrows its address. No
 * table or payload outlives the mapping, even across physical frames.
 * @param {import('../../../system/port.js').Port} guest
 * @param {import('./pe.js').PeImage} image @param {number} base
 * @param {number} type @param {number} id
 */
export function guestResource(guest, image, base, type, id){
    const mapped = {
        length: image.sizeOfImage,
        /** @param {number} offset @param {number} length */
        at: (offset, length)=>guestFields(guest, base + offset, length),
    };
    try
    {
        const found = findResource({ mapped }, image, type, id);
        return found && found.rva + found.size <= mapped.length
            ? checkedSpan(guest, base + found.rva, found.size) : null;
    }
    catch (e){
        if (e instanceof RangeError || /** @type {{code?: string}} */ (e)?.code === 'GUEST_ACCESS')
        {
            return null;
        }
        throw e;
    }
}

/**
 * Borrow one resource until the next file read. A null id asks for the
 * lowest numbered entry of the type. All callers parse synchronously.
 *
 * @param {Uint8Array | import('./pe.js').FileBytes | null} file @param {number} type
 * @param {number | null} id
 * @returns {Uint8Array | null}
 */
export function resourceOfImage(file, type, id){
    if (!file)
    {
        return null;
    }
    try
    {
        const image = parsePe(file, { wide: true });
        // No id: the lowest numbered one, whatever languages it has; its
        // language then chosen as FindResource chooses one, neutral first.
        const name = id ?? listResources(file, image)
            .filter(entry=>entry.type === type && typeof entry.name === 'number')
            .map(entry=>Number(entry.name)).sort((a, b)=>a - b)[0];
        if (name === undefined)
        {
            return null;
        }
        const found = findResource(file, image, type, name);
        if (!found)
        {
            return null;
        }
        return fileBytes(file).at(rvaToFileOffset(image, found.rva), found.size);
    }
    catch {
        return null;
    }
}

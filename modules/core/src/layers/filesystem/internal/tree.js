/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The overlay: read-only sources, a writable layer, and the rules that make
 * them look like a single volume to a program that cannot be told its
 * installation is not writable.
 *
 * The read-only layer, `source`, is the bundle, and a title owns the files in
 * it: writing one lays it over the bundle's, and deleting one leaves a tombstone.
 *
 * Three rules do all of the work:
 *
 * - A lookup finds the writable layer first, then the bundle.
 * - The first change to a file that exists only in the bundle lays it over the
 *   bundle's: the writable layer holds what was written, a piece at a time, and
 *   reads the rest where it lies, so the bundle is never modified.
 * - Deleting something that came from the bundle leaves a tombstone, because
 *   the bundle cannot forget it and would otherwise hand it back on the next
 *   enumeration.
 *
 * Every layer is indexed into one tree of nodes when the drive is mounted, and
 * the tree is kept in step by every mutation that goes through here. A node is
 * therefore the single answer to "does this exist, in which layer, and under
 * what spelling" -- which is also what makes case-insensitive lookup with
 * case-preserving enumeration cheap: the folded name is the key, the node's own
 * name is what enumeration reports.
 *
 * The stores do not fold case, and two layers need not agree on a spelling:
 * the machine makes `WINDOWS\TEMP` before a bundle that spells it `Windows`
 * is mounted over it. A node therefore keeps each layer's own key -- `path`
 * in the writable store, `sourcePath` in the source -- and a store is changed
 * before the node records the change, so a store that refuses leaves the tree
 * as it was. `verify` says where the two disagree.
 */

import { ErrorCode, fsError } from './errors.js';
import { createKinds } from './change-words.js';
import { foldName, hasWildcard, matchFolded } from './paths.js';
import { bytesOf, readFromInto } from './memory-store.js';
import { fromBase64, toBase64 } from '../../../system/base64.js';

/**
 * A directory's entries in the order NTFS keeps its index and FindNextFile
 * reads it: by name upper-cased a unit at a time through the upcase table
 * (`foldName`), compared as UTF-16 code units - not in the order the names were
 * created, nor the bundle's before the session's.
 *
 * @template {{ name: string }} T
 * @param {T[]} entries
 * @returns {T[]}
 */
function inIndexOrder(entries){
    return entries.map(entry=>({ entry, key: foldName(entry.name) }))
        .sort((left, right)=>(left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
        .map(one=>one.entry);
}

/**
 * @typedef {Object} Node
 * @property {string} name        As created; enumeration reports this.
 * @property {string} path        Its key in the writable store: where it is there,
 *                                or where it will be made.
 * @property {string} sourcePath  Its key in the source, which may spell a directory
 *                                on the way to it otherwise.
 * @property {number} sourceSize  A file's size there, as the source listed it: it does not change
 *                                (`SourceStore`), and a loading program asks at every look.
 * @property {Node | null} parent
 * @property {boolean} directory
 * @property {boolean} inSource
 * @property {boolean} inWritable
 * @property {boolean} tombstone  Deleted here, still present in the source.
 * @property {Map<string, Node>} children  Keyed by folded name.
 * @property {number} modified    Milliseconds since the epoch; when it was last written.
 * @property {boolean} hidden     The source records it as hidden.
 * @property {Body | null} body   For a file with more than one name: what its names share.
 * @property {string[] | null} junction  For a reparse point that names a place
 *                                on this drive (a mount point, a symbolic
 *                                link): what it stands for - a directory's
 *                                contents are seen through it.
 * @property {ReparsePoint | null} reparse  The reparse point set on it, as set.
 * @property {number} id          Its number on the volume once anyone asked for it, 0
 *                                before: every name of a file has the same one.
 * @property {number | null} attributes  The attribute bits a program set on the file,
 *                                null for none: every name of a file has the same.
 */

/**
 * A reparse point as FSCTL_SET_REPARSE_POINT left it: its tag and the whole
 * buffer it was set with, which FSCTL_GET_REPARSE_POINT hands back as it
 * was. A junction a session recorded before buffers were kept has none.
 *
 * @typedef {Object} ReparsePoint
 * @property {number} tag
 * @property {Uint8Array | null} data
 */

/**
 * What a session carries beside the files themselves: a file's further
 * names (`owner` and `names`), a junction (`junction`: `owner` the directory
 * it stands for), or any other reparse point (`owner` and its only name
 * itself, `target` what it stands for when it names a place here). A
 * reparse point's buffer travels as base64; a junction recorded before
 * buffers were kept has none, and reads back as a mount point.
 *
 * @typedef {Object} LinkRecord
 * @property {string} owner
 * @property {string[]} names
 * @property {boolean} [junction]
 * @property {{ tag: number, data?: string }} [reparse]
 * @property {string} [target]
 * @property {number} [id]  A file's number on the volume (`owner`, no further names).
 * @property {number} [attributes]  The attribute bits a program set on the file
 *           (`owner`, no further names); a session saved before they were kept
 *           has none, and its files read as never set.
 */

/**
 * A file with more than one name -- a hard link made it one. Each name is a
 * node of its own, in its own directory; the bytes are the writable store's
 * once, at the path of the name that `owner` is, and every store operation
 * on any of the names goes there. A name going away takes the bytes with it
 * only when it is the last: the owner's leaving moves them to another name's
 * path first, so the store never holds bytes under a name nobody sees.
 *
 * @typedef {Object} Body
 * @property {Node} owner
 * @property {Set<Node>} names  the owner among them
 */

/**
 * @typedef {Object} Entry
 * @property {string} name
 * @property {string} path
 * @property {boolean} directory
 * @property {number} size
 * @property {number} modified  Milliseconds since the epoch.
 * @property {boolean} hidden
 * @property {boolean} readOnly  On a volume nothing can be written to.
 * @property {number} links  How many names the file has.
 * @property {string} identity  What the file is known by under any of its names.
 * @property {string | null} [junction]  For a junction, the directory it stands for.
 * @property {number} [reparseTag]  The tag of the reparse point it is, 0 for none.
 * @property {number | null} [attributes]  The attribute bits a program set, null for none.
 */

/**
 * The time a file that nobody here has written carries: what came from the
 * source was written before this machine existed, and a program comparing
 * dates has to find it older than anything it writes itself. The start of
 * the DOS calendar is the oldest date every convention can still express.
 */
const SOURCE_MODIFIED_MS = Date.UTC(1980, 0, 1);

/** A mount point's tag: the reparse point every junction is. */
const IO_REPARSE_TAG_MOUNT_POINT = 0xa0000003;

/** A node's reparse tag: what it was set with, a junction recorded alone a mount point's. */
const tagOf = (/** @type {Node} */ node)=>node.reparse?.tag
    ?? (node.junction ? IO_REPARSE_TAG_MOUNT_POINT : 0);

/** A record for `stat` to fill, all its fields there from the first. @returns {Entry} */
export const emptyEntry = ()=>({ name: '', path: '', directory: false, size: 0, modified: 0,
    hidden: false, readOnly: false, links: 1, identity: '', junction: null, reparseTag: 0,
    attributes: null });

/** How many junctions a path may pass through before it is a loop: Windows' own limit. */
const MAX_JUNCTIONS = 63;

/**
 * The longest name an NTFS volume holds, in UTF-16 units: the maximum
 * component length GetVolumeInformation answers.
 */
const MAX_COMPONENT = 255;

/** @param {string} directory @param {string} name */
const joinPath = (directory, name)=>(directory.length === 0 ? name : `${directory}\\${name}`);

/**
 * @param {Node | null} parent
 * @param {string} name
 * @returns {Node}
 */
function makeNode(parent, name){
    return {
        name,
        path: joinPath(parent?.path ?? '', name),
        sourcePath: joinPath(parent?.sourcePath ?? '', name),
        sourceSize: 0,
        parent,
        directory: false,
        inSource: false,
        inWritable: false,
        tombstone: false,
        children: new Map(),
        modified: SOURCE_MODIFIED_MS,
        hidden: false,
        body: null,
        junction: null,
        reparse: null,
        id: 0,
        attributes: null,
    };
}

/**
 * The path the stores hold a file's bytes under: its own, or its owner's.
 * Also what the file is known by under any of its names: always one of its
 * live names, so no other file can have it.
 *
 * @param {Node} node
 */
const storePath = node=>(node.body?.owner ?? node).path;

/** Every name a file has: itself alone, or its body's. @param {Node} node @returns {Node[]} */
const namesOf = node=>(node.body ? [...node.body.names] : [node]);

/**
 * `each` for every name a file has, with no list made of them: a write says itself so.
 *
 * @template T
 * @param {Node} node @param {(name: Node, given: T) => void} each @param {T} given
 */
function forNames(node, each, given){
    if (!node.body)
    {
        each(node, given);
        return;
    }
    for (const name of node.body.names)
    {
        each(name, given);
    }
}

/** @param {Node} name @param {number} time */
const setTime = (name, time)=>{ name.modified = time; };

/**
 * The root's number, as NTFS numbers its root directory. A file's number is
 * handed out from FIRST_FILE_ID up, past the records NTFS keeps for itself.
 */
const ROOT_ID = 5;
const FIRST_FILE_ID = 64;

/** What changes a drive: everything else of it only reads. */
const CHANGES = /** @type {const} */ (['setModified', 'replace', 'write', 'truncate', 'createFile',
    'createDirectory', 'moveFile', 'removeFile', 'removeDirectory', 'link', 'setReparse',
    'setAttributes', 'restoreLinks', 'copyWithin']);
/** How much of a file `copyBytes` reads at once, and why it may not go on. */
const COPIED_AT_ONCE = 1 << 20;
const NOT_WHOLE = new Set(['BLOCK_MISS', 'PIECE_AWAY', ErrorCode.DISK_FULL]);
/** Those that change what a file holds, and those after which a name may be another file's. */
const CONTENTS = new Set(['replace', 'write', 'truncate', 'copyWithin']);
const NAMES = new Set(['moveFile', 'removeFile', 'removeDirectory', 'link', 'setReparse',
    'restoreLinks']);

/**
 * @param {Object} options
 * @param {import('./memory-store.js').SourceStore | null} [options.source]
 * @param {import('./memory-store.js').WritableStore} options.writable
 * @param {((path: string, kind: string) => void) | null} [options.onChanged]
 * @param {() => number} [options.now]  The clock a write is stamped with.
 * @param {boolean} [options.readOnly]
 *        The whole volume is read-only media, a disc: every write, create and
 *        delete is `WRITE_PROTECTED`, whatever layer the name is in.
 * @param {{ words: Int32Array, index: number } | null} [options.revision]
 *        A word raised after every change to the drive, whatever made it: a
 *        process in another thread keeps what it read of the drive for as long
 *        as the word stands where it stood when it read (`volume-link.js`).
 * @param {import('./change-words.js').ChangeWords | null} [options.changes]
 *        Told which file changed, for what the guest's own code keeps of one.
 */
export function createOverlay({
    source = null, writable, onChanged = null, now = Date.now, readOnly = false, revision = null,
    changes = null,
})
{
    /**
     * Announces that a path in the writable layer now differs from what anyone
     * outside has. Only the fact and the path: a program writes a save in
     * hundreds of small writes, and carrying the bytes on each of them would
     * mean copying the file once per write to deliver something already stale
     * by the next one. Whoever listens reads the file when it settles.
     * 'named' is a change to what is recorded of the file - its number, its
     * attributes - and not to its bytes.
     *
     * @param {string} path
     * @param {'written' | 'removed' | 'named'} kind
     */
    const changed = (path, kind)=>onChanged?.(path, kind);
    /** @param {Node} name @param {'written' | 'removed' | 'named'} kind */
    const tellChanged = (name, kind)=>changed(name.path, kind);
    const root = makeNode(null, '');
    root.directory = true;
    /** Grows with every name made, gone or pointed elsewhere (`find`). */
    let names = 0;
    root.inSource = source !== null;
    root.inWritable = true;
    root.id = ROOT_ID;
    /**
     * Each numbered file by its number: a file is numbered the first time
     * anyone asks (FileInternalInformation, an open by id), and keeps its
     * number across renames and under every name it is given. Numbering on
     * asking keeps a bundle of a hundred thousand files from a map entry each.
     *
     * @type {Map<number, Node>}
     */
    const numbered = new Map([[ROOT_ID, root]]);
    /** Files a miss stopped as they were brought in whole (`layOver`). @type {WeakSet<Node>} */
    const copying = new WeakSet();
    let nextId = FIRST_FILE_ID;

    /**
     * A file's number, given it now if it had none.
     *
     * @param {Node} node @returns {number}
     */
    const idOf = node=>{
        if (node.id === 0)
        {
            const id = nextId++;
            for (const name of namesOf(node))
            {
                name.id = id;
            }
            numbered.set(id, node);
            // The number is the file's for good, a run after this one as well:
            // the session saves it as it saves what was written ('named', no
            // bytes changed).
            changed(storePath(node), 'named');
        }
        return node.id;
    };

    /**
     * Hands what a name holds of the file - its number and its attributes -
     * to the name that takes its place (`to`: a rename, a recreated
     * directory), or gives them up when the file has no other name left: a
     * deleted file's number is never another file's.
     *
     * @param {Node} node @param {Node | null} to
     */
    const passFile = (node, to)=>{
        if (to)
        {
            to.attributes = node.attributes;
        }
        node.attributes = null;
        const id = node.id;
        if (id === 0)
        {
            return;
        }
        node.id = 0;
        const heir = to ?? (node.body ? [...node.body.names].find(name=>name !== node) : null);
        if (to)
        {
            to.id = id;
        }
        if (numbered.get(id) === node)
        {
            if (heir)
            {
                numbered.set(id, heir);
            }
            else
            {
                numbered.delete(id);
            }
        }
    };

    /**
     * @param {string} path
     * @param {boolean} directory
     * @param {'source' | 'writable'} layer
     * @param {import('./memory-store.js').StoredEntry} [entry]
     *        What the store said of it: a disc records when each file was
     *        written and which are hidden, and a program reading those reads
     *        the disc's answer rather than the overlay's default.
     */
    const index = (path, directory, layer, entry)=>{
        let node = root;
        const parts = path.split('\\').filter(part=>part.length > 0);
        let key = '';
        parts.forEach((part, position)=>{
            const folded = foldName(part);
            key = joinPath(key, part);
            let child = node.children.get(folded);
            if (!child)
            {
                child = makeNode(node, part);
                node.children.set(folded, child);
            }
            // Anything with something under it is a directory, whether or not
            // the store bothered to list it as one.
            const leaf = position === parts.length - 1;
            child.directory = child.directory || !leaf || directory;
            // The store's own spelling, whatever the other layer calls it.
            if (layer === 'source')
            {
                child.sourcePath = key;
                child.inSource = true;
                child.sourceSize = leaf ? entry?.size ?? 0 : 0;
                if (leaf && typeof entry?.modified === 'number')
                {
                    child.modified = entry.modified;
                }
                if (leaf && entry?.hidden)
                {
                    child.hidden = true;
                }
            }
            else
            {
                child.path = key;
                child.inWritable = true;
            }
            node = child;
        });
    };

    /**
     * What a layer does not hold of a node, it would hold under the node's
     * parent as that layer spells it: a file made under `Windows` that the
     * writable store holds as `WINDOWS` is made in `WINDOWS`. Settled after
     * both layers are indexed, since the second may respell a directory the
     * first already put children under.
     *
     * @param {Node} node
     */
    const settleKeys = node=>{
        for (const child of node.children.values())
        {
            if (!child.inWritable)
            {
                child.path = joinPath(node.path, child.name);
            }
            if (!child.inSource)
            {
                child.sourcePath = joinPath(node.sourcePath, child.name);
            }
            settleKeys(child);
        }
    };

    for (const entry of source?.list() ?? [])
    {
        index(entry.path, entry.directory, 'source', entry);
    }
    for (const entry of writable.list())
    {
        index(entry.path, entry.directory, 'writable');
    }
    settleKeys(root);

    /** Whether a junction is being followed, and those followed for it so far (`follow`). */
    let following = false;
    let followed = 0;
    /** @param {string[]} components @returns {Node | null} */
    const lookUp = components=>{
        let node = root;
        for (let i = 0; i < components.length; i++)
        {
            const inside = follow(node);
            if (!inside?.directory)
            {
                return null;
            }
            const child = inside.children.get(foldName(components[i]));
            if (!child || child.tombstone)
            {
                return null;
            }
            node = child;
        }
        return node;
    };

    /**
     * Where the paths an open file goes by led, found again only once a name has changed: a
     * program that logs a byte at a time looked its one file up at every byte.
     *
     * @type {WeakMap<string[], { node: Node | null, names: number }>}
     */
    const places = new WeakMap();
    /** @param {string[]} components @returns {Node | null} */
    const find = components=>{
        const place = places.get(components);
        if (place === undefined)
        {
            return lookUp(components);
        }
        if (place.names !== names)
        {
            place.node = lookUp(components);
            place.names = names;
        }
        return place.node;
    };

    /**
     * The directory a junction stands for, followed to the end of a chain of
     * them; any other node itself. A junction whose directory is gone, or a
     * chain that loops, stands for nothing.
     *
     * @param {Node} node
     * @returns {Node | null}
     */
    const follow = node=>{
        let at = /** @type {Node | null} */ (node);
        const outermost = !following;
        while (at?.junction)
        {
            following = true;
            // Counted through the paths they stand for too: one may lead into itself, and two
            // into each other at every step of the way.
            at = followed++ < MAX_JUNCTIONS ? find(at.junction) : null;
        }
        if (outermost)
        {
            following = false;
            followed = 0;
        }
        return at;
    };

    /**
     * The parent a create or a delete has to act on. Missing it is a different
     * failure from missing the file itself, and Win32 reports it differently.
     *
     * @param {string[]} components
     * @returns {Node}
     */
    const parentOf = components=>{
        const found = find(components.slice(0, -1));
        const node = found && follow(found);
        if (!node)
        {
            throw fsError(ErrorCode.PATH_NOT_FOUND,
                `No directory holds "${components.join('\\')}"`);
        }
        if (!node.directory)
        {
            throw fsError(ErrorCode.NOT_A_DIRECTORY, `"${node.path}" is not a directory`);
        }
        return node;
    };

    /**
     * Where a name is to be made: its parent, and the name. Every name made
     * goes through here - a file, a directory, the target of a move or a
     * link - so a path no NTFS volume could hold is refused once, before
     * anything is made: a component is at most 255 UTF-16 units (MS-FSCC
     * 2.1.5.2), and a longer one is STATUS_OBJECT_NAME_INVALID (MS-FSA
     * 2.1.5.1), ERROR_INVALID_NAME to Win32.
     *
     * @param {string[]} components @param {string} rootRefusal  what a root is answered: no name
     * @returns {{ parent: Node, name: string }}
     */
    const placeOf = (components, rootRefusal)=>{
        const name = components[components.length - 1];
        if (name === undefined)
        {
            throw fsError(ErrorCode.INVALID_PATH, rootRefusal);
        }
        if (components.some(component=>component.length > MAX_COMPONENT))
        {
            throw fsError(ErrorCode.INVALID_PATH,
                `A name in "${components.join('\\')}" is longer than ${MAX_COMPONENT} units`);
        }
        return { parent: parentOf(components), name };
    };

    /** @param {string[]} components @returns {Node} */
    const mustFind = components=>{
        const node = find(components);
        if (!node)
        {
            // Distinguishing the two costs one extra walk and saves a caller
            // from reporting "file not found" for a missing directory.
            parentOf(components);
            throw fsError(ErrorCode.NOT_FOUND, `Nothing at "${components.join('\\')}"`);
        }
        return node;
    };

    /** @param {Node} node @returns {number} */
    const sizeOf = node=>{
        if (node.directory)
        {
            return 0;
        }
        if (node.inWritable)
        {
            return writable.stat(storePath(node))?.size ?? 0;
        }
        return node.inSource ? node.sourceSize : 0;
    };
    /** Whether a file is there and of that size. @param {string[]} components
     * @param {number} size */
    const isLong = (components, size)=>{
        const node = find(components);
        return node !== null && !node.directory && sizeOf(node) === size;
    };

    /**
     * Stamps a file's time on every name it has: the time is the file's,
     * not a name's.
     *
     * @param {Node} node @param {number} time
     */
    const stamp = (node, time)=>forNames(node, setTime, time);

    /**
     * Announces a write to a file under every name it has: a reader watching
     * any of them sees it change.
     *
     * @param {Node} node
     */
    const written = node=>forNames(node, tellChanged, 'written');

    /**
     * Refuses a change on read-only media before anything else is looked at:
     * the device refuses it, not the file, so whether the name exists does
     * not change the answer.
     *
     * @param {string[]} components
     */
    const mustBeWritable = components=>{
        if (readOnly)
        {
            throw fsError(ErrorCode.WRITE_PROTECTED,
                `"${components.join('\\')}" is on read-only media`);
        }
    };

    /**
     * Makes a directory and every one above it in the writable layer, so that
     * something can be put in it. A store is never asked to invent a
     * directory it was not told about.
     *
     * @param {Node} directory
     */
    const materialise = directory=>{
        /** @type {Node[]} */
        const missing = [];
        for (let at = /** @type {Node | null} */ (directory); at && !at.inWritable; at = at.parent)
        {
            missing.unshift(at);
        }
        for (const made of missing)
        {
            writable.mkdir(made.path);
            made.inWritable = true;
        }
    };

    /**
     * `copyWithin` by the bytes, each piece from where the store holds it.
     *
     * @param {string[]} from @param {string[]} to @param {number} size
     */
    const copyBytes = (from, to, size)=>{
        let at = 0;
        const put = (/** @type {Uint8Array} */ piece, /** @type {number} */ offset)=>
            overlay.write(to, at + offset, piece);
        try
        {
            for (; at < size; at += COPIED_AT_ONCE)
            {
                overlay.readInto(from, at, Math.min(COPIED_AT_ONCE, size - at), put);
            }
            return true;
        }
        catch (e){
            if (!NOT_WHOLE.has(/** @type {any} */ (e)?.code))
            {
                throw e;
            }
            return false;
        }
    };

    /**
     * Whether a file is one its source keeps as its own, a session's: a save puts another
     * in its place, so one laid over it may not go on reading there.
     *
     * @param {Node} node
     */
    const replaceable = node=>Boolean(source?.kept?.(node.sourcePath));

    /**
     * Has the writable layer hold the first `length` bytes of a file of the source's, which
     * it reads there until they are written over: a game that writes into an archive of a
     * gigabyte holds what it wrote and no more. A file a save may replace is brought in
     * whole, a piece at a time: one a miss stopped goes on from there, or a source that
     * keeps a few pieces at once would never be read to its end.
     *
     * @param {Node} node @param {number} length
     */
    const layOver = (node, length)=>{
        if (node.inWritable)
        {
            return;
        }
        materialise(/** @type {Node} */ (node.parent));
        const from = /** @type {import('./memory-store.js').SourceStore} */ (source);
        const size = Math.min(node.sourceSize, length);
        if (!copying.has(node) || writable.stat(node.path)?.size !== size)
        {
            writable.over(node.path, from, node.sourcePath, size);
        }
        if (replaceable(node))
        {
            copying.add(node);
            writable.bringIn(node.path);
            copying.delete(node);
        }
        node.inWritable = true;
    };

    /**
     * `work` done to a file the writable layer holds, laid over the source's first where it
     * is one. Where it fails - a full disk, a miss - the file is the source's again: one
     * nobody changed is no part of a session. One brought in whole stays, for `work` again.
     *
     * @param {Node} node @param {() => void} work
     * @param {number} [length]  how much of the source's file `work` leaves
     */
    const changeFile = (node, work, length = Infinity)=>{
        const undone = !node.inWritable && !replaceable(node);
        layOver(node, length);
        try
        {
            work();
        }
        catch (e){
            if (undone)
            {
                writable.remove(node.path);
                node.inWritable = false;
            }
            throw e;
        }
    };

    /**
     * The first write to a file of the source's (`changeFile`): apart, as a function given for
     * the work is made at each call, and most writes are not a file's first.
     *
     * @param {Node} node @param {number} offset @param {Uint8Array} bytes @param {boolean} urgent
     */
    const writeOver = (node, offset, bytes, urgent)=>
        changeFile(node, ()=>writable.write(storePath(node), offset, bytes, urgent));

    /**
     * @param {Node} parent
     * @param {string} name
     * @returns {Node}
     */
    const childFor = (parent, name)=>{
        names++;
        const key = foldName(name);
        const existing = parent.children.get(key);
        if (!existing)
        {
            const created = makeNode(parent, name);
            parent.children.set(key, created);
            return created;
        }
        if (existing.tombstone)
        {
            // Recreating a deleted name must not resurrect what used to live
            // under it, and takes the spelling it is being recreated with.
            // `inSource` stays, and `sourcePath` with it: the source still
            // holds the name, so deleting this again has to leave a tombstone
            // rather than uncover it.
            existing.children.clear();
            existing.tombstone = false;
            existing.attributes = null;
            existing.name = name;
            existing.path = joinPath(parent.path, name);
        }
        return existing;
    };

    /**
     * Drops a node from the writable layer, leaving a tombstone if the source
     * would otherwise hand it straight back on the next enumeration.
     *
     * @param {Node} node
     */
    const forget = node=>{
        names++;
        passFile(node, null);
        if (node.body)
        {
            unname(node);
        }
        else if (node.inWritable || copying.delete(node))
        {
            writable.remove(node.path);
            node.inWritable = false;
        }
        if (node.inSource)
        {
            node.tombstone = true;
            return;
        }
        node.parent?.children.delete(foldName(node.name));
    };

    /**
     * Takes one name off a file with several: the bytes stay for the others,
     * moved to one of their paths first when they lived at this one's, and a
     * file left with one name is an ordinary file again.
     *
     * @param {Node} node
     */
    const unname = node=>{
        const body = /** @type {Body} */ (node.body);
        body.names.delete(node);
        node.body = null;
        node.inWritable = false;
        const [heir] = body.names;
        if (body.owner === node)
        {
            relocate(node.path, heir.path);
            body.owner = heir;
        }
        if (body.names.size === 1)
        {
            heir.body = null;
        }
    };

    /**
     * Moves a file's bytes in the writable store from one path to another,
     * by the store's own move where it has one.
     *
     * @param {string} from @param {string} to
     */
    const relocate = (from, to)=>{
        if (writable.move)
        {
            writable.move(from, to);
            return;
        }
        const size = writable.stat(from)?.size ?? 0;
        writable.truncate(to, 0);
        writable.write(to, 0, writable.read(from, 0, size));
        writable.remove(from);
    };

    /**
     * Gives an existing file one more name. A source's file is laid over it
     * first, as a write would: the names share a file only the writable layer
     * can keep.
     *
     * @param {Node} node @param {Node} parent @param {string} name
     */
    const addName = (node, parent, name)=>{
        changeFile(node, ()=>materialise(parent));
        const body = node.body ?? { owner: node, names: new Set([node]) };
        node.body = body;
        const target = childFor(parent, name);
        target.directory = false;
        target.inWritable = true;
        target.body = body;
        target.modified = node.modified;
        target.id = node.id;
        target.attributes = node.attributes;
        // A reparse point is the file's, so every name of it is one.
        target.reparse = node.reparse;
        target.junction = node.junction;
        body.names.add(target);
        return target;
    };

    /**
     * Moves one name of a file with several to another place in the drive:
     * the other names stay, and the bytes move only when they were kept at
     * this name's path.
     *
     * @param {Node} node @param {string[]} to
     * @returns {boolean}
     */
    const renameName = (node, to)=>{
        const { parent, name } = placeOf(to, 'A root is not a file');
        const existing = parent.children.get(foldName(name));
        if (existing && !existing.tombstone)
        {
            throw fsError(ErrorCode.ALREADY_EXISTS, `"${existing.path}" already exists`);
        }
        const body = /** @type {Body} */ (node.body);
        // The store first: one that refuses leaves the names as they were.
        materialise(parent);
        if (body.owner === node)
        {
            relocate(node.path, joinPath(parent.path, name));
        }
        const target = childFor(parent, name);
        target.directory = false;
        target.inWritable = true;
        target.modified = node.modified;
        target.body = body;
        body.names.add(target);
        passFile(node, target);
        if (body.owner === node)
        {
            body.owner = target;
        }
        body.names.delete(node);
        node.body = null;
        node.inWritable = false;
        if (node.inSource)
        {
            node.tombstone = true;
        }
        else
        {
            node.parent?.children.delete(foldName(node.name));
        }
        changed(node.path, 'removed');
        changed(target.path, 'written');
        return true;
    };

    const overlay = {
        readOnly,

        /**
         * `components`, this very array, is an open file's path from here on: where it leads
         * is kept until a name changes.
         *
         * @param {string[]} components
         */
        remember(components){
            places.set(components, { node: null, names: -1 });
        },

        /**
         * What an open asks of a name, the node itself: `stat` spells out all there is.
         *
         * @param {string[]} components
         * @returns {{ readonly path: string, readonly directory: boolean } | null}
         */
        peek: components=>find(components),

        /**
         * @param {string[]} components
         * @returns {Entry | null}
         */
        stat(components){
            return this.look(components, emptyEntry());
        },

        /**
         * `stat` into a record of the caller's: a tree of this process's alone, as one across
         * a link answers with its own.
         *
         * @param {string[]} components @param {Entry} told
         * @returns {Entry | null}
         */
        look(components, told){
            const node = find(components);
            if (!node)
            {
                return null;
            }
            told.name = node.name;
            told.path = node.path;
            told.directory = node.directory;
            told.size = sizeOf(node);
            told.modified = node.modified;
            told.hidden = node.hidden;
            told.readOnly = readOnly;
            told.links = node.body?.names.size ?? 1;
            told.identity = storePath(node);
            told.junction = node.junction ? node.junction.join('\\') : null;
            told.reparseTag = tagOf(node);
            told.attributes = node.attributes;
            return told;
        },

        /**
         * Sets the attribute bits of the file or directory at `components`,
         * or forgets them with null, which leaves it as the volume reports
         * it: every name of a file shows them, and the session keeps them.
         *
         * @param {string[]} components @param {number | null} attributes
         */
        setAttributes(components, attributes){
            mustBeWritable(components);
            const node = mustFind(components);
            const bits = attributes === null ? null : attributes >>> 0;
            if (node.attributes === bits)
            {
                return;
            }
            for (const name of namesOf(node))
            {
                name.attributes = bits;
            }
            changed(storePath(node), 'named');
        },

        /**
         * Stamps a file with a time of the caller's choosing, which is what an
         * installer does to every file it unpacks: the archive carries the
         * time, and the next pass compares against it.
         *
         * @param {string[]} components @param {number} modified
         */
        setModified(components, modified){
            mustBeWritable(components);
            stamp(mustFind(components), modified);
        },

        /**
         * Merges both layers into one listing: tombstoned names are gone, and a
         * name present in both appears once, under the spelling it was created
         * with rather than the one the caller asked about.
         *
         * @param {string[]} components
         * @param {string} [pattern]
         * @returns {Entry[]}
         */
        list(components, pattern){
            const node = follow(mustFind(components));
            if (!node)
            {
                throw fsError(ErrorCode.PATH_NOT_FOUND,
                    `The junction "${components.join('\\')}" stands for nothing`);
            }
            if (!node.directory)
            {
                throw fsError(ErrorCode.NOT_A_DIRECTORY, `"${node.path}" is not a directory`);
            }
            const entries = [];
            const wanted = pattern ? foldName(pattern) : null;
            // A name is one look: a folder may hold thousands. Not one that ends in a dot,
            // which the matcher takes for none.
            const only = wanted === null || hasWildcard(wanted) || wanted.endsWith('.') ? null
                : node.children.get(wanted);
            const among = only === null ? node.children.values() : only === undefined ? [] : [only];
            for (const child of among)
            {
                if (child.tombstone || (only === null && wanted !== null
                    && !matchFolded(wanted, foldName(child.name))))
                {
                    continue;
                }
                entries.push({
                    name: child.name,
                    path: child.path,
                    directory: child.directory,
                    size: sizeOf(child),
                    modified: child.modified,
                    hidden: child.hidden,
                    readOnly,
                    links: child.body?.names.size ?? 1,
                    identity: storePath(child),
                    junction: child.junction ? child.junction.join('\\') : null,
                    reparseTag: tagOf(child),
                    attributes: child.attributes,
                });
            }
            return inIndexOrder(entries);
        },

        /** @param {string[]} components @returns {number} */
        size(components){
            return sizeOf(mustFind(components));
        },

        /**
         * @param {string[]} components @param {number} offset @param {number} length
         * @returns {Uint8Array}
         */
        read(components, offset, length){
            const node = mustFind(components);
            if (node.directory)
            {
                throw fsError(ErrorCode.IS_A_DIRECTORY, `"${node.path}" is a directory`);
            }
            if (node.inWritable)
            {
                return writable.read(storePath(node), offset, length);
            }
            return node.inSource && source
                ? source.read(node.sourcePath, offset, length)
                : new Uint8Array(0);
        },

        /**
         * read, the bytes handed to `put` where the store holds them; how
         * many there were.
         *
         * @param {string[]} components @param {number} offset @param {number} length
         * @param {import('./memory-store.js').Put} put
         * @returns {number}
         */
        readInto(components, offset, length, put){
            const node = mustFind(components);
            if (node.directory)
            {
                throw fsError(ErrorCode.IS_A_DIRECTORY, `"${node.path}" is a directory`);
            }
            if (node.inWritable)
            {
                return readFromInto(writable, storePath(node), offset, length, put);
            }
            return node.inSource && source
                ? readFromInto(source, node.sourcePath, offset, length, put)
                : 0;
        },

        /**
         * A file's bytes made another's: shared where the store keeps them in pieces, one of
         * which is copied as either file is written there, and read where they lie where they are
         * a source's still. A process in another worker asks this once, and no byte crosses.
         * False where it was not done whole, for what is not here yet or for want of room: the
         * caller goes over it by reads and writes, which wait for either.
         *
         * @param {string[]} from @param {string[]} to
         * @returns {boolean}
         */
        copyWithin(from, to){
            mustBeWritable(to);
            const mine = mustFind(from);
            const its = mustFind(to);
            if (mine.directory || its.directory)
            {
                throw fsError(ErrorCode.IS_A_DIRECTORY, 'A directory is not copied so');
            }
            const size = sizeOf(mine);
            // A session's own file is replaced by a save, so another may not go on reading it.
            if (!writable.shareInto || (!mine.inWritable && (!mine.inSource || replaceable(mine))))
            {
                return copyBytes(from, to, size);
            }
            layOver(its, 0);
            if (mine.inWritable)
            {
                writable.shareInto(storePath(mine), storePath(its));
            }
            else
            {
                writable.over(storePath(its),
                    /** @type {import('./memory-store.js').SourceStore} */ (source),
                    mine.sourcePath, size);
            }
            writable.shared?.(size);
            stamp(its, now());
            written(its);
            return true;
        },

        /**
         * Where a file lies in the run's cache, read there in place (the source's
         * `placeOf`): null for one the program wrote, or a source keeps elsewhere.
         *
         * @param {string[]} components
         * @param {boolean} [scan]
         * @returns {import('./memory-store.js').FilePlace | null}
         */
        placeOf(components, scan = true){
            const node = mustFind(components);
            return !node.directory && !node.inWritable && node.inSource && source
                ? source.placeOf?.(node.sourcePath, scan) ?? null : null;
        },

        /**
         * A file's whole contents, shared rather than copied where the store
         * can: what one process wrote goes to the next as the same bytes.
         *
         * @param {string[]} components @returns {Uint8Array}
         */
        share(components){
            const node = mustFind(components);
            if (node.directory)
            {
                throw fsError(ErrorCode.IS_A_DIRECTORY, `"${node.path}" is a directory`);
            }
            if (node.inWritable && writable.share)
            {
                return writable.share(storePath(node));
            }
            return this.read(components, 0, sizeOf(node));
        },

        /**
         * A file's contents as the writable store hands them to another of its
         * kind without copying, or null when it cannot -- a file the source
         * holds, a store that keeps none: `share` is the way then.
         *
         * @param {string[]} components
         * @returns {import('./memory-store.js').FileContents | null}
         */
        contentsOf(components){
            const node = mustFind(components);
            return !node.directory && node.inWritable && writable.contents
                ? writable.contents(storePath(node))
                : null;
        },

        /**
         * Replaces a file's contents with `bytes`, taken as they are where the
         * store can keep them without copying (see `share`) -- or with what
         * another store's `contentsOf` handed out, given as `contents`, which
         * a store that cannot adopt takes as their bytes.
         *
         * @param {string[]} components @param {Uint8Array | null} bytes
         * @param {import('./memory-store.js').FileContents} [contents]
         */
        replace(components, bytes, contents){
            mustBeWritable(components);
            const node = mustFind(components);
            if (node.directory)
            {
                throw fsError(ErrorCode.IS_A_DIRECTORY, `"${node.path}" is a directory`);
            }
            if (!node.inWritable)
            {
                materialise(/** @type {Node} */ (node.parent));
            }
            const at = storePath(node);
            if (contents && writable.adoptContents)
            {
                writable.adoptContents(at, contents);
            }
            else
            {
                const whole = bytes ?? (contents ? bytesOf(contents) : new Uint8Array(0));
                if (writable.adopt)
                {
                    writable.adopt(at, whole);
                }
                else
                {
                    writable.truncate(at, 0);
                    writable.write(at, 0, whole);
                }
            }
            node.inWritable = true;
            stamp(node, now());
            written(node);
        },

        /**
         * @param {string[]} components @param {number} offset @param {Uint8Array} bytes
         * @param {boolean} [urgent]  as the page file's `write`
         */
        write(components, offset, bytes, urgent = false){
            mustBeWritable(components);
            const node = mustFind(components);
            if (node.directory)
            {
                throw fsError(ErrorCode.IS_A_DIRECTORY, `"${node.path}" is a directory`);
            }
            if (node.inWritable)
            {
                writable.write(storePath(node), offset, bytes, urgent);
            }
            else
            {
                writeOver(node, offset, bytes, urgent);
            }
            stamp(node, now());
            written(node);
        },

        /** @param {string[]} components @param {number} size */
        truncate(components, size){
            mustBeWritable(components);
            const node = mustFind(components);
            if (node.directory)
            {
                throw fsError(ErrorCode.IS_A_DIRECTORY, `"${node.path}" is a directory`);
            }
            changeFile(node, ()=>writable.truncate(storePath(node), size), size);
            stamp(node, now());
            written(node);
        },

        /**
         * Creates an empty file, failing if the name is taken.
         *
         * @param {string[]} components
         * @returns {Entry}
         */
        createFile(components){
            mustBeWritable(components);
            const { parent, name } = placeOf(components, 'A root is not a file');
            const existing = parent.children.get(foldName(name));
            if (existing && !existing.tombstone)
            {
                throw fsError(ErrorCode.ALREADY_EXISTS, `"${existing.path}" already exists`);
            }
            materialise(parent);
            writable.truncate(joinPath(parent.path, name), 0);
            const node = childFor(parent, name);
            node.directory = false;
            node.inWritable = true;
            node.modified = now();
            changed(node.path, 'written');
            return { name: node.name, path: node.path, directory: false, size: 0,
                modified: node.modified, hidden: false, readOnly, links: 1, identity: node.path };
        },

        /**
         * Creates a directory. One that already exists in the source is joined
         * rather than replaced, so what the source put in it stays visible.
         *
         * @param {string[]} components
         * @returns {boolean} false when the directory was already there.
         */
        createDirectory(components){
            mustBeWritable(components);
            const { parent, name } = placeOf(components, 'A root always exists');
            const existing = parent.children.get(foldName(name));
            if (existing && !existing.tombstone)
            {
                if (!existing.directory)
                {
                    throw fsError(ErrorCode.ALREADY_EXISTS, `"${existing.path}" is a file`);
                }
                if (existing.inWritable)
                {
                    return false;
                }
                materialise(existing);
                return false;
            }
            materialise(parent);
            writable.mkdir(joinPath(parent.path, name));
            const node = childFor(parent, name);
            node.directory = true;
            node.inWritable = true;
            return true;
        },

        /**
         * Gives a file another name with its bytes where they are: what a
         * rename is for a file the writable layer holds. One the source holds
         * is laid over it first, as a write would, and its old name left a
         * tombstone - the source keeps the name whatever happens. False, with
         * nothing done, for a directory or a store that cannot move a file;
         * the caller copies it then.
         *
         * @param {string[]} from @param {string[]} to
         * @returns {boolean}
         */
        moveFile(from, to){
            mustBeWritable(from);
            const node = mustFind(from);
            if (node.body)
            {
                return renameName(node, to);
            }
            if (node.directory || !(node.inWritable || node.inSource) || !writable.move)
            {
                return false;
            }
            const { parent, name } = placeOf(to, 'A root is not a file');
            const existing = parent.children.get(foldName(name));
            if (existing && !existing.tombstone)
            {
                throw fsError(ErrorCode.ALREADY_EXISTS, `"${existing.path}" already exists`);
            }
            const move = /** @type {NonNullable<typeof writable.move>} */ (writable.move);
            changeFile(node, ()=>{
                materialise(parent);
                move(node.path, joinPath(parent.path, name));
            });
            const target = childFor(parent, name);
            target.directory = false;
            target.inWritable = true;
            target.modified = node.modified;
            passFile(node, target);
            node.inWritable = false;
            forget(node);
            changed(node.path, 'removed');
            changed(target.path, 'written');
            return true;
        },

        /** @param {string[]} components */
        removeFile(components){
            mustBeWritable(components);
            const node = mustFind(components);
            if (node.directory)
            {
                throw fsError(ErrorCode.IS_A_DIRECTORY, `"${node.path}" is a directory`);
            }
            forget(node);
            changed(node.path, 'removed');
        },

        /**
         * Removes an empty directory. A directory holding anything at all --
         * including something that only exists in the source -- is refused.
         *
         * @param {string[]} components
         */
        removeDirectory(components){
            mustBeWritable(components);
            const node = mustFind(components);
            if (!node.directory)
            {
                throw fsError(ErrorCode.NOT_A_DIRECTORY, `"${node.path}" is not a directory`);
            }
            if (node === root)
            {
                throw fsError(ErrorCode.ACCESS_DENIED, 'A root cannot be removed');
            }
            const live = [...node.children.values()].some(child=>!child.tombstone);
            if (live)
            {
                throw fsError(ErrorCode.DIRECTORY_NOT_EMPTY, `"${node.path}" is not empty`);
            }
            const link = tagOf(node) !== 0;
            forget(node);
            if (link)
            {
                // The session keeps links, and no directory for itself.
                changed(node.path, 'removed');
            }
        },

        /**
         * Gives the file at `from` the further name `to`, in this drive: the
         * names share the file's bytes, times and identity from then on. A
         * directory has no second name (ACCESS_DENIED), and a name taken is
         * ALREADY_EXISTS.
         *
         * @param {string[]} from @param {string[]} to
         * @returns {Entry}
         */
        link(from, to){
            mustBeWritable(to);
            const node = mustFind(from);
            if (node.directory)
            {
                throw fsError(ErrorCode.ACCESS_DENIED, `"${node.path}" is a directory`);
            }
            const { parent, name } = placeOf(to, 'A root is not a file');
            const existing = parent.children.get(foldName(name));
            if (existing && !existing.tombstone)
            {
                throw fsError(ErrorCode.ALREADY_EXISTS, `"${existing.path}" already exists`);
            }
            const target = addName(node, parent, name);
            changed(target.path, 'written');
            return /** @type {Entry} */ (this.stat(to));
        },

        /**
         * Sets the reparse point `point` on the file or directory at
         * `components` - FSCTL_SET_REPARSE_POINT - or, with `point` null,
         * takes its reparse point off. One that names a place on this drive
         * (`target`: a mount point, a symbolic link) stands for it, a
         * directory's contents seen through it; any other tag is kept for
         * whoever reads it back. A directory with anything in it is
         * DIRECTORY_NOT_EMPTY; a reparse point set again is replaced.
         *
         * @param {string[]} components
         * @param {{ tag: number, data: Uint8Array | null, target: string[] | null } | null} point
         */
        setReparse(components, point){
            mustBeWritable(components);
            const node = mustFind(components);
            names++;
            if (point === null)
            {
                if (!node.reparse && !node.junction)
                {
                    throw fsError(ErrorCode.NOT_A_REPARSE_POINT,
                        `"${node.path}" is not a reparse point`);
                }
                for (const name of namesOf(node))
                {
                    name.reparse = null;
                    name.junction = null;
                }
                changed(node.path, 'written');
                return;
            }
            if (node.directory && [...node.children.values()].some(child=>!child.tombstone))
            {
                throw fsError(ErrorCode.DIRECTORY_NOT_EMPTY, `"${node.path}" is not empty`);
            }
            // The point is the file's: a file with several names is one under each.
            const reparse = { tag: point.tag >>> 0, data: point.data ? point.data.slice() : null };
            for (const name of namesOf(node))
            {
                name.reparse = reparse;
                name.junction = point.target ? [...point.target] : null;
            }
            changed(node.path, 'written');
        },

        /**
         * The reparse point at `components` as it was set, null for none: a
         * junction recorded without its buffer has a tag and no data.
         *
         * @param {string[]} components @returns {ReparsePoint | null}
         */
        reparseOf(components){
            const node = find(components);
            if (!node || (!node.reparse && !node.junction))
            {
                return null;
            }
            return node.reparse ?? { tag: IO_REPARSE_TAG_MOUNT_POINT, data: null };
        },

        /** Room for a write refused as a full disk, where the writable layer can make any.
         * @param {boolean} [urgent]  asked of the programs' frames too */
        makeRoom: urgent=>writable.makeRoom?.(urgent) === true,
        /** Whether writes left anything in memory for want of room, and that put to the disk. */
        owes: ()=>writable.owes?.() === true,
        putOwed: ()=>writable.putOwed?.(),
        /** Such a write refused for good. */
        sayFull: ()=>writable.sayFull?.(),

        /**
         * The number of the file or directory at `components` on this volume:
         * the same under every name it has and across renames, never another
         * file's while the volume stands (FileInternalInformation's).
         *
         * @param {string[]} components @returns {number}
         */
        fileId(components){
            return idOf(mustFind(components));
        },

        /**
         * The name `components` reaches, as the volume spells it, every
         * junction on the way taken: what a handle opened by it is named
         * (GetFinalPathNameByHandle). The last component is not followed.
         *
         * @param {string[]} components @returns {string[]}
         */
        finalPath(components){
            return mustFind(components).path.split('\\').filter(part=>part.length > 0);
        },

        /**
         * Where the file numbered `id` is, as components: one of its names,
         * null for a number no file here has.
         *
         * @param {number} id @returns {string[] | null}
         */
        pathOfId(id){
            const node = numbered.get(id);
            if (!node)
            {
                return null;
            }
            /** @type {string[]} */
            const components = [];
            for (let at = node; at.parent; at = at.parent)
            {
                components.unshift(at.name);
            }
            return components;
        },

        /**
         * Gives the directory at `to` the number and the attributes the one
         * at `from` had: a directory is moved by making it anew and moving
         * what it holds, and on NTFS it stays the same file.
         *
         * @param {string[]} from @param {string[]} to
         */
        carryFile(from, to){
            const leaving = find(from);
            const arriving = find(to);
            if (leaving && arriving && arriving.id === 0)
            {
                passFile(leaving, arriving);
            }
        },

        /**
         * Whether a name made at `to` would lie under the directory at `from`, by whichever
         * junctions the way to it leads.
         *
         * @param {string[]} from @param {string[]} to
         */
        holds(from, to){
            const holder = find(from);
            for (let at = /** @type {Node | null} */ (parentOf(to)); at !== null; at = at.parent)
            {
                if (at === holder)
                {
                    return true;
                }
            }
            return false;
        },

        /**
         * Every name the file at `components` has, as paths: itself alone
         * unless it is linked.
         *
         * @param {string[]} components @returns {string[]}
         */
        namesOf(components){
            return namesOf(mustFind(components)).map(name=>name.path);
        },

        /**
         * The files with more than one name, each as the path its bytes are
         * kept under and its other names: what a session carries besides the
         * files themselves. Empty for a drive with no links.
         *
         * @returns {LinkRecord[]}
         */
        links(){
            /** @type {Set<Body>} */
            const bodies = new Set();
            /** @type {LinkRecord[]} */
            const junctions = [];
            /** @param {Node} node */
            const walk = node=>{
                for (const child of node.children.values())
                {
                    if (child.body)
                    {
                        bodies.add(child.body);
                    }
                    const reparse = child.tombstone ? null : child.reparse;
                    const data = !reparse ? {} : { reparse: { tag: reparse.tag,
                        ...reparse.data ? { data: toBase64(reparse.data) } : {} } };
                    // A directory standing for another is a junction record, as
                    // sessions have always carried it; any other reparse point
                    // is its own owner, its target beside it.
                    if (child.junction && !child.tombstone && child.directory)
                    {
                        junctions.push({ owner: child.junction.join('\\'), names: [child.path],
                            junction: true, ...data });
                    }
                    else if (reparse)
                    {
                        junctions.push({ owner: child.path, names: [child.path], ...data,
                            ...child.junction ? { target: child.junction.join('\\') } : {} });
                    }
                    // A file's attributes once, under the name its bytes are kept at.
                    if (child.attributes !== null && !child.tombstone
                        && (!child.body || child.body.owner === child))
                    {
                        marked.set(child, child.attributes);
                    }
                    if (child.directory)
                    {
                        walk(child);
                    }
                }
            };
            /** @type {Map<Node, number>} */
            const marked = new Map();
            walk(root);
            // Numbers and attributes last: a restored file is given its names
            // first. One record a file, whichever of the two it has.
            /** @type {Map<Node, LinkRecord>} */
            const files = new Map();
            for (const [id, node] of numbered)
            {
                if (id !== ROOT_ID)
                {
                    files.set(node, { owner: storePath(node), names: [], id });
                }
            }
            for (const [node, attributes] of marked)
            {
                const record = files.get(node);
                if (record)
                {
                    record.attributes = attributes;
                }
                else
                {
                    files.set(node, { owner: storePath(node), names: [], attributes });
                }
            }
            const numbers = [...files.values()];
            return [...[...bodies].map(body=>({ owner: body.owner.path,
                names: [...body.names].filter(name=>name !== body.owner).map(name=>name.path) })),
            ...junctions, ...numbers];
        },

        /**
         * Gives files back the further names a session recorded for them,
         * once the files themselves are on the drive. A name that a file
         * already holds is taken over: the session is what the program left.
         *
         * @param {LinkRecord[]} records
         */
        restoreLinks(records){
            /** @param {LinkRecord} record @returns {ReparsePoint | null} */
            const pointOf = record=>(record.reparse ? { tag: record.reparse.tag >>> 0,
                data: record.reparse.data ? fromBase64(record.reparse.data) : null } : null);
            for (const record of records)
            {
                if (typeof record.id === 'number' || typeof record.attributes === 'number')
                {
                    const node = find(record.owner.split('\\').filter(part=>part.length > 0));
                    const id = (record.id ?? 0) >>> 0;
                    if (node && node.id === 0 && id >= FIRST_FILE_ID && !numbered.has(id))
                    {
                        for (const name of namesOf(node))
                        {
                            name.id = id;
                        }
                        numbered.set(id, node);
                        nextId = Math.max(nextId, id + 1);
                    }
                    if (node && typeof record.attributes === 'number')
                    {
                        for (const name of namesOf(node))
                        {
                            name.attributes = record.attributes >>> 0;
                        }
                    }
                    continue;
                }
                if (record.reparse && !record.junction)
                {
                    const node = find(record.owner.split('\\').filter(part=>part.length > 0));
                    if (node)
                    {
                        node.reparse = pointOf(record);
                        names++;
                        node.junction = record.target
                            ? record.target.split('\\').filter(part=>part.length > 0) : null;
                    }
                    continue;
                }
                if (record.junction)
                {
                    for (const path of record.names)
                    {
                        const components = path.split('\\').filter(part=>part.length > 0);
                        for (let depth = 1; depth <= components.length; depth++)
                        {
                            if (!find(components.slice(0, depth)))
                            {
                                overlay.createDirectory(components.slice(0, depth));
                            }
                        }
                        const node = find(components);
                        if (node?.directory && !node.junction)
                        {
                            names++;
                            node.junction = record.owner.split('\\')
                                .filter(part=>part.length > 0);
                            node.reparse = pointOf(record);
                        }
                    }
                    continue;
                }
                const owner = find(record.owner.split('\\').filter(part=>part.length > 0));
                if (!owner || owner.directory)
                {
                    continue;
                }
                for (const path of record.names)
                {
                    const components = path.split('\\').filter(part=>part.length > 0);
                    const present = find(components);
                    if (present && (present.directory || present.body === owner.body
                        && owner.body !== null))
                    {
                        continue;
                    }
                    if (present)
                    {
                        forget(present);
                    }
                    for (let depth = 1; depth < components.length; depth++)
                    {
                        if (!find(components.slice(0, depth)))
                        {
                            overlay.createDirectory(components.slice(0, depth));
                        }
                    }
                    addName(owner, parentOf(components),
                        /** @type {string} */ (components[components.length - 1]));
                }
            }
        },

        /**
         * Every file that lives in the writable layer: what the program itself
         * has produced, and therefore what a session is made of. Nothing from
         * the source is in it -- a bundle is fetched by digest, never uploaded.
         *
         * @returns {{ path: string, size: number }[]}
         */
        writableFiles(){
            /** @type {{ path: string, size: number }[]} */
            const found = [];
            /** @param {Node} node */
            const walk = node=>{
                for (const child of node.children.values())
                {
                    if (child.tombstone)
                    {
                        continue;
                    }
                    if (child.directory)
                    {
                        walk(child);
                    }
                    else if (child.inWritable && (!child.body || child.body.owner === child))
                    {
                        found.push({
                            path: child.path,
                            size: writable.stat(child.path)?.size ?? 0,
                        });
                    }
                }
            };
            walk(root);
            return found;
        },

        /**
         * The files the source keeps as its own (`SourceStore.kept`) that the
         * program has neither written nor deleted, as the source keeps them:
         * the rest of a session laid under the writable layer.
         *
         * @returns {object[]}
         */
        keptFiles(){
            /** @type {object[]} */
            const found = [];
            if (!source?.kept)
            {
                return found;
            }
            /** @param {Node} node */
            const walk = node=>{
                for (const child of node.children.values())
                {
                    if (child.tombstone)
                    {
                        continue;
                    }
                    if (child.directory)
                    {
                        walk(child);
                        continue;
                    }
                    const kept = !child.inWritable && child.inSource
                        ? source.kept?.(child.sourcePath) : null;
                    if (kept)
                    {
                        found.push(kept);
                    }
                }
            };
            walk(root);
            return found;
        },

        /**
         * The directories the writable layer made that hold nothing. A list of
         * files cannot say they exist, and a program that creates a file in one
         * relies on it being there: CreateDirectory does not make parents.
         *
         * @returns {string[]}
         */
        writableDirectories(){
            /** @type {string[]} */
            const found = [];
            /** @param {Node} node */
            const walk = node=>{
                let live = 0;
                for (const child of node.children.values())
                {
                    if (child.tombstone)
                    {
                        continue;
                    }
                    live++;
                    if (child.directory)
                    {
                        walk(child);
                    }
                }
                if (live === 0 && node !== root && node.inWritable)
                {
                    found.push(node.path);
                }
            };
            walk(root);
            return found;
        },

        /**
         * Where the tree and its stores disagree, one line each; empty when
         * they agree. What the tree says is in a layer must be there under
         * the node's key for that layer (a linked file's bytes under the name
         * that owns them), every node must be in one layer or
         * the other, and nothing may be in the writable store that the tree
         * does not hold there under that same key -- a file the program can
         * neither see nor, if the tree lists it, read.
         *
         * @returns {string[]}
         */
        verify(){
            /** @type {string[]} */
            const problems = [];
            /** @param {Node} node */
            const walk = node=>{
                for (const child of node.children.values())
                {
                    const kind = child.directory ? 'directory' : 'file';
                    if (child.inWritable)
                    {
                        // A further name of a linked file holds nothing of
                        // its own: the bytes are under the name that owns them.
                        const at = child.directory ? child.path : storePath(child);
                        const stored = writable.stat(at);
                        if (!stored || stored.directory !== child.directory)
                        {
                            problems.push(`the writable layer has no ${kind} "${at}"`
                                + (at === child.path ? '' : ` for "${child.path}"`));
                        }
                        if (child.tombstone)
                        {
                            problems.push(`"${child.path}" is deleted and still written`);
                        }
                    }
                    else if (!child.inSource)
                    {
                        problems.push(`"${child.path}" is in neither layer`);
                    }
                    if (child.inSource && !child.tombstone && !child.directory)
                    {
                        const held = source?.stat(child.sourcePath);
                        if (!held || held.directory)
                        {
                            problems.push(`the source has no file "${child.sourcePath}"`);
                        }
                    }
                    walk(child);
                }
            };
            walk(root);
            for (const entry of writable.list())
            {
                let node = /** @type {Node | undefined} */ (root);
                for (const part of entry.path.split('\\').filter(name=>name.length > 0))
                {
                    node = node?.children.get(foldName(part));
                }
                if (!node || !node.inWritable || node.path !== entry.path)
                {
                    problems.push(`the writable layer holds "${entry.path}", which the tree `
                        + (node?.inWritable ? `holds as "${node.path}"` : 'does not hold there'));
                }
            }
            return problems;
        },

        diagnostics(){
            let files = 0;
            let directories = 0;
            let tombstones = 0;
            let copied = 0;
            /** @param {Node} node */
            const walk = node=>{
                for (const child of node.children.values())
                {
                    if (child.tombstone)
                    {
                        tombstones++;
                    }
                    else if (child.directory)
                    {
                        directories++;
                    }
                    else
                    {
                        files++;
                        copied += child.inSource && child.inWritable ? 1 : 0;
                    }
                    walk(child);
                }
            };
            walk(root);
            return { files, directories, tombstones, copied, layered: source !== null,
                disagreements: overlay.verify().length };
        },
    };
    if (changes)
    {
        const kindOf = createKinds();
        for (const name of CHANGES.filter(one=>CONTENTS.has(one) || NAMES.has(one)))
        {
            const change = /** @type {(...args: any[]) => any} */ (overlay[name]);
            const isContents = CONTENTS.has(name);
            overlay[name] = /** @type {any} */ ((/** @type {any[]} */ ...args)=>{
                // A length set to what it is changes nothing a reader keeps.
                const sameLength = name === 'truncate' && isLong(args[0], args[1]);
                try
                {
                    return change.apply(overlay, args);
                }
                finally
                {
                    if (!isContents)
                    {
                        changes.renamed();
                    }
                    else if (!sameLength)
                    {
                        const node = find(args[name === 'copyWithin' ? 1 : 0]);
                        node ? changes.changed(kindOf(storePath(node))) : changes.renamed();
                    }
                }
            });
        }
    }
    if (revision)
    {
        // Raised whether the change finished or failed half way: a reader that
        // throws away what it kept for nothing loses a read, one that keeps
        // what changed reads a file that is not there.
        for (const name of CHANGES)
        {
            const change = /** @type {(...args: any[]) => any} */ (overlay[name]);
            overlay[name] = /** @type {any} */ ((/** @type {any[]} */ ...args)=>{
                try
                {
                    return change.apply(overlay, args);
                }
                finally
                {
                    Atomics.add(revision.words, revision.index, 1);
                }
            });
        }
    }
    return overlay;
}

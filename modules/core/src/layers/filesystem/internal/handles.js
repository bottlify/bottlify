/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Open files: what a handle remembers, and what two handles on one file are
 * allowed to do to each other.
 *
 * A handle is not the file. It carries an intent and a position and nothing
 * else -- the bytes live in the overlay, which is why two handles on the same
 * file see each other's writes immediately, and why a handle closed and
 * reopened finds what was written through the other one.
 *
 * The table is deliberately not the guest's handle table: it hands back an
 * object, and whoever implements CreateFile gives that object a number. Keeping
 * the numbering out of here means this file has no opinion about what a HANDLE
 * is worth.
 */

import { ErrorCode, fsError } from './errors.js';

/** What an open does to a file that is, or is not, already there. */
export const Disposition = {
    /** Fails if the file exists. */
    CREATE_NEW: 'create-new',
    /** Creates it, or empties the one that is there. */
    CREATE_ALWAYS: 'create-always',
    /** Fails if the file is missing. */
    OPEN_EXISTING: 'open-existing',
    /** Opens it, creating it only if it is missing. */
    OPEN_ALWAYS: 'open-always',
    /** Fails if the file is missing, empties it otherwise. */
    TRUNCATE_EXISTING: 'truncate-existing',
};

/** Where a seek counts from. */
export const SeekFrom = {
    BEGIN: 'begin',
    CURRENT: 'current',
    END: 'end',
};

/**
 * @typedef {Object} AccessFlags
 * @property {boolean} read
 * @property {boolean} write
 * @property {boolean} [delete]  DELETE access, or FILE_SHARE_DELETE: what a
 *           rename or a deletion of the file needs every open to allow.
 * @property {boolean} [image]  An image section's hold on the file: no access
 *           of its own, yet it refuses any open that would write the file.
 */

/**
 * What a section mapping a file holds it on, once the handle it was made
 * from is closed: a read-only one nothing, a read-write one writing that
 * every other open has to share, an image one a refusal of every writer.
 *
 * @type {Readonly<Record<string, { access: AccessFlags, share: AccessFlags }>>}
 */
const SECTION_TERMS = Object.freeze({
    readonly: { access: { read: false, write: false },
        share: { read: true, write: true, delete: true } },
    readwrite: { access: { read: false, write: true },
        share: { read: true, write: true, delete: true } },
    image: { access: { read: false, write: false, image: true },
        share: { read: true, write: false, delete: true } },
});

/**
 * @typedef {Object} FileHandle
 * @property {number} id
 * @property {string} key         Identity for the sharing check: drive plus folded path.
 * @property {string} path        As the file is spelled, for diagnostics.
 * @property {string[]} components
 * @property {any} tree           The overlay the file lives in.
 * @property {AccessFlags} access
 * @property {AccessFlags} share
 * @property {number} position
 * @property {boolean} closed
 * @property {number} token       Its open as the volume's sharing records it.
 * @property {'readonly' | 'readwrite' | 'image'} [section]  A section's hold on the file.
 */

/**
 * What one open agreed to, as the volume's sharing keeps it: values, so the
 * volume's half of the system can keep them for a process in another thread.
 *
 * @typedef {Object} OpenTerms
 * @property {string} key       Drive plus folded path.
 * @property {string} path      As the file is spelled, for the refusal's text.
 * @property {AccessFlags} access
 * @property {AccessFlags} share
 * @property {boolean} [inherited]  The same open file another process holds,
 *     handed on: no new terms, so none are checked.
 */

/**
 * Every file open on a volume, by every process that stands on it, and the
 * terms each open agreed to: what a new open is settled against, since
 * CreateFile's sharing is the system's and not a process's.
 *
 * @typedef {Object} Sharing
 * @property {(terms: OpenTerms) => number} admit
 *     Settles an open against every other, and records it: its number, or a
 *     SHARING_VIOLATION thrown. Settled and recorded in one step, so two
 *     processes opening at once cannot both get in.
 * @property {(token: number) => void} release
 * @property {(key: string) => boolean} isOpen
 * @property {(move: FileMove) => void} [moved]
 *     A file was renamed: its opens are kept under the new name, and every
 *     table following the volume's renames (`follow`) is told.
 * @property {(table: (move: FileMove) => void) => () => void} [follow]
 *     Tells a table of open files of every rename; answers how to stop.
 */

/**
 * A file given a new name, which the handles open on it follow: an open file
 * is the file, under whatever name it has now, as on Windows.
 *
 * @typedef {Object} FileMove
 * @property {any} tree          The overlay the file lives in.
 * @property {string} from       Its key before, drive plus folded path.
 * @property {string} to         Its key now.
 * @property {string[]} components  Its path in the tree now.
 * @property {string} path       As its new name is spelled.
 */

/**
 * Whether an open takes part in sharing at all: one that reads, writes or
 * deletes does; one opened for none of them -- to ask a file's attributes,
 * its times -- is settled against nothing and refuses nothing.
 *
 * @param {OpenTerms} terms
 */
const holdsAccess = terms=>Boolean(terms.access.read || terms.access.write
    || terms.access.delete || terms.access.image);

/**
 * What renaming or deleting a file asks of its opens: DELETE access, every
 * other kind shared. Refused when an open that holds access does not share
 * deletion.
 *
 * @param {string} key @param {string} path
 * @returns {OpenTerms}
 */
export const removal = (key, path)=>({ key, path, access: { read: false, write: false,
    delete: true }, share: { read: true, write: true, delete: true } });

/**
 * The sharing of a volume kept here, for the processes on this thread.
 *
 * @returns {Sharing}
 */
export function createSharing(){
    /**
     * An open, and the file's one before it: a new open is settled against the file's own, not
     * against every open of the volume.
     *
     * @typedef {{ key: string, path: string, access: AccessFlags, share: AccessFlags,
     *     before: Open | undefined }} Open
     */
    /** @type {Map<number, Open>} */
    const opens = new Map();
    /** The last open of each file that has one. @type {Map<string, Open>} */
    const files = new Map();
    /** Every table of open files on the volume, told of its renames. */
    /** @type {Set<(move: FileMove) => void>} */
    const tables = new Set();
    let next = 1;
    /** @param {Open} one */
    const drop = one=>{
        let after = files.get(one.key);
        if (after === one)
        {
            one.before ? files.set(one.key, one.before) : files.delete(one.key);
            return;
        }
        while (after && after.before !== one)
        {
            after = after.before;
        }
        if (after)
        {
            after.before = one.before;
        }
    };
    return {
        admit(terms){
            const { key, path, access, share } = terms;
            const before = files.get(key);
            for (let other = terms.inherited ? undefined : before; other; other = other.before)
            {
                const denied = holdsAccess(terms) && holdsAccess(other)
                    && ((access.read && !other.share.read)
                    || (access.write && !other.share.write)
                    || (access.delete && !other.share.delete)
                    || (other.access.read && !share.read)
                    || (other.access.write && !share.write)
                    || (other.access.delete && !share.delete));
                if (denied)
                {
                    throw fsError(ErrorCode.SHARING_VIOLATION,
                        `"${other.path}" is already open on incompatible terms`);
                }
            }
            const token = next++;
            const one = { key, path, access, share, before };
            opens.set(token, one);
            files.set(key, one);
            return token;
        },
        release(token){
            const one = opens.get(token);
            if (one)
            {
                opens.delete(token);
                drop(one);
            }
        },
        isOpen: key=>files.has(key),
        moved(move){
            const last = files.get(move.from);
            if (last && move.from !== move.to)
            {
                files.delete(move.from);
                let first = last;
                for (;; first = first.before)
                {
                    first.key = move.to;
                    first.path = move.path;
                    if (!first.before)
                    {
                        break;
                    }
                }
                // The name it takes may have opens of a file that went by it.
                first.before = files.get(move.to);
                files.set(move.to, last);
            }
            else if (last)
            {
                for (let one = /** @type {Open | undefined} */ (last); one; one = one.before)
                {
                    one.path = move.path;
                }
            }
            for (const table of tables)
            {
                table(move);
            }
        },
        follow(table){
            tables.add(table);
            return ()=>void tables.delete(table);
        },
    };
}

/** Most files a process holds open at once. */
const OPEN_FILE_LIMIT = 4096;

/** What an open may do or lets others do, all eight there are: each is shared by the handles that
 * have it, and changed by none. */
const FLAGS = Array.from({ length: 8 }, (_, mask)=>Object.freeze({
    read: !!(mask & 1), write: !!(mask & 2), delete: !!(mask & 4),
}));

/** @param {boolean} read @param {boolean} write @param {boolean} remove */
export const flagsOf = (read, write, remove)=>FLAGS[(read ? 1 : 0) | (write ? 2 : 0)
    | (remove ? 4 : 0)];

/**
 * Builds the table of open files.
 *
 * @param {Object} [options]
 * @param {Sharing} [options.sharing]
 *     The volume's: every process's opens, which a new one is settled
 *     against. A table with no one to share the volume with keeps its own.
 * @param {() => void} [options.onOpened]  told of each file opened
 */
export function createFileTable({ sharing = createSharing(), onOpened = ()=>{} } = {}){
    /** This process's own. @type {Set<FileHandle>} */
    const open = new Set();
    let nextId = 1;
    let opened = 0;
    let closed = 0;
    // What was opened and how much was read of it, by path. A bring-up
    // question that keeps coming back is whether a program ever went looking
    // for a piece of its own data -- a sound it should be playing, a map it
    // should be loading -- and the handle counts cannot answer it: they say
    // seventeen files were opened and nothing about which.
    /** @type {Map<string, { opens: number, read: number }>} */
    const paths = new Map();
    /** @param {string} path @returns {{ opens: number, read: number }} */
    const track = path=>{
        const known = paths.get(path);
        if (known)
        {
            return known;
        }
        // Bounded, because a program that walks a tree would otherwise grow
        // this without end. The cap is high enough that a normal run is whole.
        const fresh = { opens: 0, read: 0 };
        if (paths.size < 4096)
        {
            paths.set(path, fresh);
        }
        return fresh;
    };

    /** This process's opens of a file renamed, under its new name. @param {FileMove} move */
    const follow = move=>{
        for (const handle of open)
        {
            if (handle.tree === move.tree && handle.key === move.from)
            {
                handle.key = move.to;
                handle.components = move.components;
                handle.tree.remember?.(move.components);
                handle.path = move.path;
            }
        }
    };
    const unfollow = sharing.follow?.(follow) ?? (()=>{});

    /** @param {FileHandle} handle */
    const live = handle=>{
        if (!handle || handle.closed || !open.has(handle))
        {
            throw fsError(ErrorCode.INVALID_HANDLE, 'That file handle is not open');
        }
        return handle;
    };

    /**
     * How many of `length` bytes a read at the handle's position finds, once
     * the handle may be read at all.
     *
     * @param {FileHandle} handle @param {number} length
     */
    const readable = (handle, length)=>{
        live(handle);
        if (!handle.access.read)
        {
            throw fsError(ErrorCode.ACCESS_DENIED,
                `"${handle.path}" was not opened for reading`);
        }
        if (length < 0)
        {
            throw fsError(ErrorCode.INVALID_PARAMETER, 'A read cannot be of negative length');
        }
        const size = handle.tree.size(handle.components);
        return Math.max(0, Math.min(length, size - handle.position));
    };

    return {
        /**
         * Opens a file, creating or emptying it as the disposition asks.
         *
         * Sharing is settled before anything is created, so a refused open
         * leaves the volume exactly as it found it.
         *
         * @param {Object} request
         * @param {any} request.tree
         * @param {string} request.key
         * @param {string[]} request.components
         * @param {AccessFlags} request.access
         * @param {AccessFlags} [request.share]
         * @param {string} [request.disposition]
         * @param {'readonly' | 'readwrite' | 'image'} [request.section]  The open
         *     is a section's hold on the file, on the section's terms.
         * @param {boolean} [request.inherited]  The open is one a process was
         *     handed by another, the same file it already holds: no new terms
         *     are agreed, so none are checked.
         * @param {boolean} [request.asksWhetherThere]  A file that is not there is answered
         *     `undefined`, not thrown: half of a game's opens are of names it only tries.
         * @returns {FileHandle | undefined}
         */
        open(request){
            const { tree, key, components, access } = request;
            const share = request.share ?? { read: true, write: false };
            const disposition = request.disposition ?? Disposition.OPEN_EXISTING;
            if (open.size >= OPEN_FILE_LIMIT)
            {
                throw fsError(ErrorCode.ACCESS_DENIED, 'Too many files open');
            }
            // Read-only media refuses the access itself, whether or not the
            // file is there; creating or emptying one is refused by the tree.
            if (access.write && tree.readOnly)
            {
                throw fsError(ErrorCode.WRITE_PROTECTED,
                    `"${components.join('\\')}" is on read-only media`);
            }
            const existing = tree.peek(components);
            if (existing?.directory)
            {
                // CreateFile without FILE_FLAG_BACKUP_SEMANTICS cannot open a
                // directory; the caller decides which Win32 error says so.
                throw fsError(ErrorCode.IS_A_DIRECTORY, `"${existing.path}" is a directory`);
            }
            // Win32 refuses a second open whose access is not permitted by
            // what the first agreed to share, and equally one whose sharing
            // does not cover what the first already took: a program that
            // opens a save file for writing and then again for reading relies
            // on the second.
            // A section rides on an open already admitted: its own terms are
            // recorded, not settled.
            const section = request.section ? SECTION_TERMS[request.section] : null;
            const own = flagsOf(!!access.read, !!access.write, !!access.delete);
            const shared = flagsOf(!!share.read, !!share.write, !!share.delete);
            const token = sharing.admit({ key, path: existing?.path ?? components.join('\\'),
                access: section?.access ?? own, share: section?.share ?? shared,
                inherited: section !== null || request.inherited === true });
            /** @type {any} */
            let entry;
            try
            {
                if (existing && disposition === Disposition.CREATE_NEW)
                {
                    throw fsError(ErrorCode.ALREADY_EXISTS, `"${existing.path}" already exists`);
                }
                if (!existing && (disposition === Disposition.OPEN_EXISTING
                    || disposition === Disposition.TRUNCATE_EXISTING))
                {
                    if (request.asksWhetherThere)
                    {
                        sharing.release(token);
                        return undefined;
                    }
                    throw fsError(ErrorCode.NOT_FOUND, `No file at "${components.join('\\')}"`);
                }
                entry = existing ?? tree.createFile(components);
                if (existing && (disposition === Disposition.CREATE_ALWAYS
                    || disposition === Disposition.TRUNCATE_EXISTING))
                {
                    tree.truncate(components, 0);
                }
            }
            catch (e){
                sharing.release(token);
                throw e;
            }

            /** @type {FileHandle} */
            const handle = {
                id: nextId++,
                key,
                path: entry.path,
                components,
                tree,
                access: own,
                share: shared,
                position: 0,
                closed: false,
                token,
            };
            if (request.section)
            {
                handle.section = request.section;
            }
            tree.remember?.(components);
            open.add(handle);
            opened++;
            onOpened();
            track(entry.path).opens++;
            return handle;
        },

        /**
         * Reads up to `length` bytes from the handle's position.
         *
         * A read that runs past the end returns what was there and no more --
         * end of file is a short read, never a failure.
         *
         * @param {FileHandle} handle @param {number} length
         * @returns {Uint8Array}
         */
        read(handle, length){
            const available = readable(handle, length);
            const data = available > 0
                ? handle.tree.read(handle.components, handle.position, available)
                : new Uint8Array(0);
            handle.position += data.length;
            track(handle.path).read += data.length;
            return data;
        },

        /**
         * read, the bytes handed to `put(bytes, at)` where the store holds
         * them (`at` from the read's start) rather than copied into an array
         * of their own; how many there were. `bytes` is valid only inside the
         * call and is never written to.
         *
         * @param {FileHandle} handle @param {number} length
         * @param {import('./memory-store.js').Put} put
         * @returns {number}
         */
        readInto(handle, length, put){
            const available = readable(handle, length);
            const count = available > 0
                ? handle.tree.readInto(handle.components, handle.position, available, put)
                : 0;
            handle.position += count;
            track(handle.path).read += count;
            return count;
        },

        /**
         * @param {FileHandle} handle @param {Uint8Array} bytes
         * @param {boolean} [urgent]  as the page file's `write`
         * @returns {number} bytes written
         */
        write(handle, bytes, urgent = false){
            live(handle);
            if (!handle.access.write)
            {
                throw fsError(ErrorCode.ACCESS_DENIED,
                    `"${handle.path}" was not opened for writing`);
            }
            handle.tree.write(handle.components, handle.position, bytes, urgent);
            handle.position += bytes.length;
            return bytes.length;
        },

        /**
         * Moves the position. Seeking past the end is legal and does not grow
         * the file -- the write that follows is what grows it.
         *
         * @param {FileHandle} handle @param {number} offset @param {string} [from]
         * @returns {number} the new position
         */
        seek(handle, offset, from = SeekFrom.BEGIN){
            live(handle);
            let base = 0;
            if (from === SeekFrom.CURRENT)
            {
                base = handle.position;
            }
            else if (from === SeekFrom.END)
            {
                base = handle.tree.size(handle.components);
            }
            const position = base + offset;
            if (position < 0)
            {
                throw fsError(ErrorCode.INVALID_PARAMETER, 'A seek cannot land before the start');
            }
            handle.position = position;
            return position;
        },

        /** @param {FileHandle} handle @returns {number} */
        position(handle){
            return live(handle).position;
        },

        /** @param {FileHandle} handle @returns {number} */
        size(handle){
            live(handle);
            return handle.tree.size(handle.components);
        },

        /**
         * Makes the current position the end of the file, which is what
         * SetEndOfFile does -- it truncates and extends alike.
         *
         * @param {FileHandle} handle
         */
        setEnd(handle){
            live(handle);
            if (!handle.access.write)
            {
                throw fsError(ErrorCode.ACCESS_DENIED,
                    `"${handle.path}" was not opened for writing`);
            }
            handle.tree.truncate(handle.components, handle.position);
        },

        /** @param {FileHandle} handle */
        close(handle){
            live(handle);
            handle.closed = true;
            open.delete(handle);
            sharing.release(handle.token);
            closed++;
        },

        /** Closes everything this process holds: it has ended. */
        closeAll(){
            for (const handle of open)
            {
                handle.closed = true;
                sharing.release(handle.token);
                closed++;
            }
            open.clear();
            unfollow();
        },

        /**
         * A file renamed: every open of it, in this process and every other
         * the volume's sharing reaches, follows it to its new name.
         *
         * @param {FileMove} move
         */
        moved(move){
            if (sharing.moved)
            {
                sharing.moved(move);
            }
            else
            {
                follow(move);
            }
        },

        /**
         * Whether any process sharing the volume holds the file open.
         *
         * @param {string} key
         */
        isOpen: key=>sharing.isOpen(key),

        /**
         * Whether a section of this process maps the file: what CreateFile
         * refuses to empty.
         *
         * @param {string} key @returns {'readonly' | 'readwrite' | 'image' | null}
         */
        mappedAs(key){
            // cold: once a CreateFile, an iterator where it was a copy of every handle
            for (const handle of open)
            {
                if (handle.key === key && !handle.closed && handle.section)
                {
                    return handle.section;
                }
            }
            return null;
        },

        /**
         * Whether the file may be renamed or deleted as its opens stand:
         * SHARING_VIOLATION thrown when one that holds access does not
         * share deletion, across every process on the volume.
         *
         * @param {string} key @param {string} path
         */
        mayRemove(key, path){
            sharing.release(sharing.admit(removal(key, path)));
        },

        /**
         * Holds a directory open on the terms its open agreed to: a
         * directory has no bytes to hand out, but its opens share and refuse
         * as a file's do - another open, a rename, a RemoveDirectory is
         * settled against them. Its number, or SHARING_VIOLATION thrown.
         *
         * @param {OpenTerms} terms @returns {number}
         */
        holdDirectory(terms){
            return sharing.admit(terms);
        },

        /** @param {number} token */
        releaseDirectory(token){
            sharing.release(token);
        },

        /** @returns {FileHandle[]} */
        list(){
            return [...open];
        },

        diagnostics(){
            return {
                open: open.size,
                opened,
                closed,
                // Ordered by what was read rather than by name: the answer this
                // is here for is which files a run actually spent its reads on.
                byPath: Object.fromEntries([...paths]
                    .sort((left, right)=>right[1].read - left[1].read)
                    .slice(0, 40)
                    .map(([path, counts])=>[path, `${counts.opens} opens, ${counts.read} bytes`])),
            };
        },
    };
}

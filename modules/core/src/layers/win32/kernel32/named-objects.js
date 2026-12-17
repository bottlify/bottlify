/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The one namespace every named kernel object shares.
 *
 * A mutex, an event, a semaphore, a waitable timer and a file mapping are
 * different kinds of object, but Windows keeps a single table of names across
 * all of them -- a name is not decoration, it is how one process coordinates
 * with itself across libraries, and how a second copy of a program discovers
 * the first. Kept here rather than in the kernel because naming is a Win32
 * idea: the kernel has objects and no namespace.
 *
 * A name lives exactly as long as some handle onto its object does, counted
 * here rather than asked of the handle table: the handle table is rebuilt
 * from nothing on every process replacement, while this table is handed in
 * from outside and survives one, the same way the log's sinks and the sound
 * ring do. A live count on the table's own entry answers "is this still
 * open" correctly in both cases -- within one process, where the canonical
 * single-instance idiom probes for a copy, closes it and creates one for
 * real, and across a replacement, where a parent's object was never closed
 * at all, just carried into the process that took its place.
 */

import { DIRECTORY, SYMBOLIC_LINK, bootNamespace, createObjectNamespace, nameIn }
    from './object-namespace.js';
import { foldName } from '../../../system/text.js';

/** What a create reports when the name was already taken. */
const ERROR_ALREADY_EXISTS = 183;
const ERROR_SUCCESS = 0;
/** A name another kind of object holds, as a native call answers it. */
const STATUS_OBJECT_TYPE_MISMATCH = 0xc0000024;

/** A live name standing for an object of a different kind. */
export const TAKEN = Symbol('taken');

/**
 * @param {Object} [options]
 * @param {Map<string, { kind: string, object: any, refs: number }>} [options.table]
 *        The backing store. Handed in so it can be created once and outlive a
 *        process replacement, and defaults to one that does not, for a caller
 *        with nothing to carry across.
 * @param {{ typeOf: (handle: number) => string | null, resolve: (handle: number) => any }}
 *        [options.handles]  this process's handles, which a name relative to a
 *        directory handle is read against; absent, no handle names a directory
 */
export function createNamedObjects({ table: shared, handles } = {}){
    let backing = shared;
    if (shared)
    {
        bootNamespace(shared);
    }
    // A worker can use only simple remote names. It needs no local
    // directories or symbolic links until it actually walks a path.
    const names = ()=>{
        if (!backing)
        {
            backing = new Map();
            bootNamespace(backing);
        }
        return backing;
    };
    /**
     * What the table keeps under a key; in any case, the most recently made
     * of the keys that differ only in case.
     *
     * @param {string} key @param {boolean} insensitive
     */
    const at = (key, insensitive)=>{
        const table = names();
        const held = table.get(key);
        if (held || !insensitive)
        {
            return held ?? null;
        }
        const folded = foldName(key);
        /** @type {string | null} */
        let found = null;
        for (const one of table.keys())
        {
            if (foldName(one) === folded)
            {
                found = one;
            }
        }
        const entry = found === null ? null : table.get(found);
        return found !== null && entry ? { key: found, kind: entry.kind, object: entry.object }
            : null;
    };
    // Look up by identity in insertion order, including objects registered
    // under an alias. Iterating keys avoids a new pair for every skipped name.
    /** @param {any} object @param {number} [by] @returns {string | null} */
    const findName = (object, by = 0)=>{
        const table = backing;
        if (!table)
        {
            return null;
        }
        for (const name of table.keys())
        {
            const held = table.get(name);
            if (!held || held.object !== object)
            {
                continue;
            }
            if (by)
            {
                held.refs += by;
                count(name, by);
                if (held.refs <= 0)
                {
                    table.delete(name);
                }
            }
            return name;
        }
        return null;
    };
    const namespace = createObjectNamespace({
        at,
        handle: handle=>{
            const kind = handles?.typeOf(handle >>> 0) ?? null;
            return { kind, object: kind === null ? null : handles?.resolve(handle >>> 0) };
        },
    });
    /**
     * The references this process holds, by name: what its end takes back,
     * since a process's exit closes every handle it held and closes none of
     * them one by one. A name it opened and an ended process kept would keep
     * that process's object - and through it the process - for the run.
     *
     * @type {Map<string, number> | undefined}
     */
    let mine;
    /** @param {string} name @param {number} by */
    const count = (name, by)=>{
        if (!shared)
        {
            return;
        }
        const now = (mine?.get(name) ?? 0) + by;
        if (now > 0)
        {
            (mine ??= new Map()).set(name, now);
        }
        else
        {
            mine?.delete(name);
        }
    };
    /**
     * The key a Win32 name is kept under: every spelling of one object
     * (`Global\X`, `Local\X`, the native path) is one key, through the
     * namespace's one walk. A name whose path leads nowhere stays as it is
     * spelt: no other spelling can reach it.
     *
     * @param {string | null} name
     */
    const win32Key = name=>{
        if (name === null)
        {
            return null;
        }
        const key = namespace.win32(name);
        return typeof key === 'string' ? key : name;
    };
    return {
        runOwned: false,
        win32Key,

        /**
         * The key a native call's OBJECT_ATTRIBUTES names in the namespace
         * (`object-namespace.js`) - a name something holds already in the
         * spelling it was made with - or the status that refuses the name.
         *
         * @param {import('./object-attributes.js').ObjectAttributes} given
         * @param {string} kind
         * @returns {string | number}
         */
        keyOf(given, kind){
            const place = namespace.place(given, kind);
            if ('status' in place)
            {
                return place.status;
            }
            if (place.held && place.held.kind !== kind)
            {
                return STATUS_OBJECT_TYPE_MISMATCH;
            }
            return place.held?.key ?? place.key;
        },

        /**
         * The names a directory holds, in the order they were made, each with
         * its kind (NtQueryDirectoryObject).
         *
         * @param {string} directory  the directory's path
         * @param {ReadonlyMap<string, string>} types  Count only visible kinds.
         * @param {number} start
         * @param {(name: string, type: string) => boolean} each  False ends this page.
         */
        visit(directory, types, start, each){
            for (const [key, held] of names())
            {
                const type = types.get(held.kind);
                if (!type)
                {
                    continue;
                }
                const name = nameIn(directory, key);
                if (name === null)
                {
                    continue;
                }
                if (start > 0)
                {
                    start--;
                    continue;
                }
                if (!each(name, type))
                {
                    break;
                }
            }
        },

        /**
         * Where a native call's OBJECT_ATTRIBUTES names, as the walk found it.
         *
         * @param {import('./object-attributes.js').ObjectAttributes} given
         * @param {string} kind
         */
        place: (given, kind)=>namespace.place(given, kind),

        /**
         * The object this name already stands for, TAKEN if another kind holds
         * it, or null if the name is free.
         *
         * @param {string | null} name @param {string} kind
         * @param {boolean} [probe]  only whether the name and kind match
         */
        existing(name, kind, probe = false){
            const key = win32Key(name);
            if (key === null)
            {
                return null;
            }
            const held = names().get(key);
            return !held ? null : held.kind !== kind ? TAKEN : probe ? true : held.object;
        },

        /**
         * Records the name and reports what the create should leave behind: a
         * create that found its name already taken says so through the last
         * error, and a reuse counts the handle this create is about to open --
         * the reference that keeps the name alive until it, too, is closed.
         *
         * @param {string | null} name @param {string} kind @param {any} made
         * @param {boolean} reused
         * @param {(code: number) => void} setLastError
         */
        remember(name, kind, made, reused, setLastError){
            const key = win32Key(name);
            if (key !== null)
            {
                const table = names();
                const held = table.get(key);
                if (reused && held)
                {
                    held.refs++;
                }
                else
                {
                    table.set(key, { kind, object: made, refs: 1 });
                }
                count(key, 1);
            }
            setLastError(reused ? ERROR_ALREADY_EXISTS : ERROR_SUCCESS);
        },

        /**
         * The Win32 name an object was made or opened by, or null for an
         * object no name stands for: what NtQueryObject's
         * ObjectNameInformation answers, put under its object directory.
         *
         * @param {any} object
         * @returns {string | null}
         */
        nameOf: object=>findName(object),

        /**
         * An Open* call found the name and is about to hand back a handle onto
         * it -- one more reference, counted the same as a create's, but with
         * no last error of its own to set: opening an existing named object is
         * success, not ERROR_ALREADY_EXISTS, which is a create's answer alone.
         *
         * @param {any} object
         */
        reference(object){
            findName(object, 1);
        },

        /**
         * A handle onto a named object was closed. The last one closes the
         * name too, freeing it for a create that means it for real -- the
         * "probe, close, create again" idiom this table exists to support. A
         * no-op for a handle onto anything unnamed, which is most of them.
         *
         * @param {any} object
         */
        forget(object){
            findName(object, -1);
        },

        /**
         * The process has ended: every reference it still held goes, as its
         * handles close, and a name nobody else holds is free again. What
         * another process still holds stays, and is told this process is gone
         * (`forsake`): its threads leave the object's queue, a mutex they
         * hold is abandoned. Once is enough; a second call finds nothing.
         *
         * @param {(object: any) => void} [forsake]
         */
        ended(forsake){
            if (!shared)
            {
                backing = undefined;
                return;
            }
            if (mine)
            {
                for (const [name, held] of mine)
                {
                    const entry = shared.get(name);
                    if (entry)
                    {
                        entry.refs -= Math.min(held, entry.refs);
                        if (entry.refs <= 0)
                        {
                            shared.delete(name);
                        }
                    }
                }
                mine = undefined;
            }
            if (forsake)
            {
                for (const entry of shared.values())
                {
                    // A directory or a link has no waiters and no owner.
                    if (entry.kind !== DIRECTORY && entry.kind !== SYMBOLIC_LINK)
                    {
                        forsake(entry.object);
                    }
                }
            }
        },
    };
}

/**
 * The run's one namespace as a process across a link reaches it
 * (`system-objects.js`): a name it creates is made there, one it opens is
 * whichever process's object holds it, and the object here is a stand-in --
 * a kernel object of the kind that names the real one by `remote`, so the
 * kernel asks there for every change and wait (`sync.js`). The same
 * operations as the table here, so kernel32 does not know which it has.
 *
 * @param {Object} options
 * @param {any} options.objects  the link's `objects` calls
 * @param {any} options.kernel   for the stand-ins
 * @param {any} [options.handles]  this process's handles (`createNamedObjects`)
 */
export function createRemoteNamedObjects({ objects, kernel, handles }){
    /** @type {Map<number, { object: any, name: string | null, refs: number }> | undefined} */
    let standIns;
    // A file mapping or a waitable timer is not carried across the link yet:
    // its name is this process's own, as every name was before.
    const own = createNamedObjects({ handles });
    /** @param {string} kind */
    const across = kind=>kind === 'event' || kind === 'semaphore' || kind === 'mutex';
    /** @param {any} object @param {string | null} [name] */
    const retain = (object, name)=>{
        const id = object.remote;
        const row = standIns?.get(id);
        if (row)
        {
            row.refs++;
        }
        else
        {
            // A duplicate from another process can be the first reference here.
            (standIns ??= new Map()).set(id, {
                object, name: name ?? own.win32Key(object.name ?? null), refs: 1,
            });
        }
    };
    /** @param {string} kind @param {number} id @param {string} name */
    const standInFor = (kind, id, name)=>{
        const row = standIns?.get(id);
        if (row)
        {
            return row.object;
        }
        const made = kind === 'event' ? kernel.createEvent({ name, runOwned: true })
            : kind === 'semaphore'
                ? kernel.createSemaphore({ initial: 0, maximum: 1, name, runOwned: true })
                : kernel.createMutex({ name, runOwned: true });
        made.remote = id;
        (standIns ??= new Map()).set(id, { object: made, name, refs: 0 });
        return made;
    };
    return {
        runOwned: true,
        win32Key: own.win32Key,
        keyOf: own.keyOf,
        place: own.place,
        visit: own.visit,
        /** @param {string | null} name @param {string} kind @param {boolean} [probe] */
        existing(name, kind, probe = false){
            if (!across(kind))
            {
                return own.existing(name, kind, probe);
            }
            const key = own.win32Key(name);
            if (key === null)
            {
                return null;
            }
            const found = probe ? objects.peek(kind, key, true) : objects.peek(kind, key);
            if (found === null || found.taken)
            {
                return found === null ? null : TAKEN;
            }
            return probe ? true : standInFor(kind, found.id, key);
        },

        /**
         * A fresh object made here is made there instead, with the state it
         * was made in, and becomes its stand-in.
         *
         * @param {string | null} name @param {string} kind @param {any} made
         * @param {boolean} reused
         * @param {(code: number) => void} setLastError
         */
        remember(name, kind, made, reused, setLastError){
            if (!across(kind))
            {
                own.remember(name, kind, made, reused, setLastError);
                return;
            }
            const key = own.win32Key(name);
            if (key !== null)
            {
                if (reused)
                {
                    objects.reference(made.remote);
                    retain(made, key);
                }
                else
                {
                    const answer = objects.create(kind, key, {
                        manualReset: made.manualReset === true, signalled: made.signalled === true,
                        initial: made.count, maximum: made.maximum,
                        owner: made.owner ? made.owner.id : null,
                    });
                    made.remote = answer.id;
                    retain(made, key);
                    reused = answer.reused === true;
                    // Only the run owns the state now. Keeping the creator
                    // here would keep its scheduler alive after a duplicate.
                    if (kind === 'mutex' && made.owner)
                    {
                        if (!reused)
                        {
                            made.owner.usedRemoteMutex = true;
                        }
                        made.owner = null;
                        made.recursion = 0;
                    }
                }
            }
            setLastError(reused ? ERROR_ALREADY_EXISTS : ERROR_SUCCESS);
        },

        /** @param {any} object @returns {string | null} */
        nameOf(object){
            return object.remote ? standIns?.get(object.remote)?.name ?? null : own.nameOf(object);
        },

        /** @param {any} object */
        reference(object){
            if (object.remote)
            {
                objects.reference(object.remote);
                retain(object);
                return;
            }
            own.reference(object);
        },

        /** @param {any} object */
        forget(object){
            if (object.remote)
            {
                objects.close(object.remote);
                const row = standIns?.get(object.remote);
                if (row && --row.refs <= 0)
                {
                    standIns?.delete(object.remote);
                }
                return;
            }
            own.forget(object);
        },

        /**
         * The process has ended: the references it held there close, as its
         * handles do, so a name only it held is free in the run again.
         *
         * @param {(object: any) => void} [forsake]
         */
        ended(forsake){
            const remaining = standIns;
            standIns = undefined;
            if (!remaining)
            {
                own.ended(forsake);
                return;
            }
            for (const [id, { refs: times }] of remaining)
            {
                try
                {
                    for (let left = times; left > 0; left--)
                    {
                        objects.close(id);
                    }
                }
                catch {
                    // Gone there already (the run let the name go with a
                    // duplicate's last close): nothing of this process's is.
                }
            }
            own.ended(forsake);
        },
    };
}

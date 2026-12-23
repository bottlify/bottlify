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
import { NameHolds, RunNames } from '../../../system/object-names.js';
import { KeyedRows } from '../../../system/keyed-rows.js';

/** What a create reports when the name was already taken. */
const ERROR_ALREADY_EXISTS = 183;
const ERROR_SUCCESS = 0;
/** A name another kind of object holds, as a native call answers it. */
const STATUS_OBJECT_TYPE_MISMATCH = 0xc0000024;

/** @typedef {import('../../../system/object-names.js').Named} Named */

/** A live name standing for an object of a different kind. */
export const TAKEN = Symbol('taken');

/**
 * @param {Object} [options]
 * @param {RunNames} [options.table]
 *        The run's, which outlives a process; one of its own by default.
 * @param {{ typeOf: (handle: number) => string | null, resolve: (handle: number) => any }}
 *        [options.handles]  this process's handles, which a name relative to a
 *        directory handle is read against; absent, no handle names a directory
 * @param {import('../../../system/slot-rows.js').Run} [options.run]
 */
export function createNamedObjects({ table: shared, handles, run } = {}){
    const table = shared ?? new RunNames(run);
    /** What this process holds: its end takes it back, none of it closed one by one. */
    const holds = new NameHolds(table);
    // A worker can use only simple remote names. It needs no local
    // directories or symbolic links until it actually walks a path.
    const names = ()=>{
        bootNamespace(table);
        return table;
    };
    if (shared)
    {
        names();
    }
    /**
     * What the table keeps under a key; in any case, the most recently made
     * of the keys that differ only in case.
     *
     * @param {string} key @param {boolean} insensitive
     */
    const at = (key, insensitive)=>{
        const held = names().get(key);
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
    /**
     * What an object is named by, the first where it has several.
     * @param {any} object
     */
    const entryOf = object=>{
        for (const entry of table.values())
        {
            if (entry.object === object)
            {
                return entry;
            }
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
                if (!reused || !names().has(key))
                {
                    names().set(key, { kind, object: made, refs: 0 });
                }
                holds.take(/** @type {Named} */ (table.get(key)));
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
        nameOf: object=>entryOf(object)?.name ?? null,

        /**
         * An Open* call found the name and is about to hand back a handle onto
         * it -- one more reference, counted the same as a create's, but with
         * no last error of its own to set: opening an existing named object is
         * success, not ERROR_ALREADY_EXISTS, which is a create's answer alone.
         *
         * @param {any} object
         */
        reference(object){
            const entry = entryOf(object);
            if (entry)
            {
                holds.take(entry);
            }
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
            const entry = entryOf(object);
            if (entry)
            {
                holds.drop(entry);
            }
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
            holds.end();
            if (forsake && shared)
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
 * @param {import('../../../system/slot-rows.js').Run} [options.run]
 */
export function createRemoteNamedObjects({ objects, kernel, handles, run }){
    /** Each stand-in by its object's number, with this process's references to it. */
    const standIns = new KeyedRows(run, ['refs']);
    const REFS = 1;
    // A file mapping or a waitable timer is not carried across the link yet:
    // its name is this process's own, as every name was before.
    const own = createNamedObjects({ handles, run });
    /** @param {string} kind */
    const across = kind=>kind === 'event' || kind === 'semaphore' || kind === 'mutex';
    /**
     * One more reference to a stand-in, which the run holds for this process
     * already: refused for want of room here, the run's goes back.
     *
     * @param {any} object
     */
    const retain = object=>{
        let row = standIns.find(object.remote);
        const refs = row < 0 ? 0 : standIns.get(row, REFS);
        if (row < 0)
        {
            try
            {
                row = standIns.add(object.remote, object);
            }
            catch (e){
                objects.close(object.remote);
                throw e;
            }
        }
        standIns.set(row, REFS, refs + 1);
    };
    /** @param {string} kind @param {number} id @param {string} name */
    const standInFor = (kind, id, name)=>{
        const row = standIns.find(id);
        if (row >= 0)
        {
            return standIns.objects[row];
        }
        const made = kind === 'event' ? kernel.createEvent({ name, runOwned: true })
            : kind === 'semaphore'
                ? kernel.createSemaphore({ initial: 0, maximum: 1, name, runOwned: true })
                : kernel.createMutex({ name, runOwned: true });
        made.remote = id;
        standIns.set(standIns.add(id, made), REFS, 0);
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
                    retain(made);
                }
                else
                {
                    const answer = objects.create(kind, key, {
                        manualReset: made.manualReset === true, signalled: made.signalled === true,
                        initial: made.count, maximum: made.maximum,
                        owner: made.owner ? made.owner.id : null,
                    });
                    made.remote = answer.id;
                    made.name = key;
                    retain(made);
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
            return !object.remote ? own.nameOf(object)
                : standIns.find(object.remote) < 0 ? null : object.name;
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
                const row = standIns.find(object.remote);
                if (row >= 0)
                {
                    const left = standIns.get(row, REFS) - 1;
                    standIns.set(row, REFS, left);
                    if (left <= 0)
                    {
                        standIns.remove(object.remote);
                    }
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
            standIns.forEach(row=>{
                const { remote } = standIns.objects[row];
                try
                {
                    for (let left = standIns.get(row, REFS); left > 0; left--)
                    {
                        objects.close(remote);
                    }
                }
                catch {
                    // Gone there already (the run let the name go with a
                    // duplicate's last close): nothing of this process's is.
                }
            });
            standIns.dispose();
            own.ended(forsake);
        },
    };
}

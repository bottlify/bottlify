/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The native calls over the object manager's directories and symbolic links
 * (`object-namespace.js`), which ntdll publishes.
 *
 * A directory or link made with a name is kept in the run's table under it
 * and found by every process; one made with none is reached by its handle
 * alone, and a directory of that kind still holds the names made relative to
 * it. A create finds a name already held as every native create does: the
 * same kind is opened where OBJ_OPENIF asks (STATUS_OBJECT_NAME_EXISTS) and a
 * collision otherwise, another kind is STATUS_OBJECT_TYPE_MISMATCH.
 */

import { STATUS } from '../ntdll/status.js';
import { nameToWalk, readObjectAttributes, readObjectName,
    OBJ_OPENIF } from './object-attributes.js';
import { DIRECTORY, SYMBOLIC_LINK, TYPE_NAMES } from './object-namespace.js';
import { grantedAccess } from './access.js';
import { wholeAddress } from '../common/pointers.js';

const STATUS_BUFFER_TOO_SMALL = STATUS.BUFFER_TOO_SMALL;
/** A query that wrote what fitted and has more to give. */
const STATUS_MORE_ENTRIES = 0x00000105;
/**
 * @typedef {Object} DirectoryNativesHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {{ handles: { open: (kind: string, object: any, access?: number | null) => number,
 *     typeOf: (handle: number) => string | null, resolve: (handle: number) => any } }} kernel
 * @property {ReturnType<typeof import('./named-objects.js').createNamedObjects>} namedObjects
 */

/**
 * @param {DirectoryNativesHost} host
 */
export function createDirectoryNatives(host){
    const { guest } = host;
    const width = guest.pointerSize;
    // Two UNICODE_STRINGs per DIRECTORY_BASIC_INFORMATION.
    const entryBytes = 4 * width;
    const { kernel, namedObjects } = host;
    /** Paths no name reaches, for the directories made with none. */
    let unnamed = 0;

    /** @param {number} handle @param {string} kind @param {number} access */
    const opened = (handle, kind, access)=>{
        const granted = grantedAccess(kind, access);
        return 'error' in granted ? null : granted.granted;
    };

    /**
     * A native create of a directory or a link: `make` builds the object for
     * its path (null for one made with no name).
     *
     * @param {string} kind @param {number} out @param {number} access @param {number} attributes
     * @param {(path: string | null) => any} make
     */
    const create = (kind, out, access, attributes, make)=>{
        out = wholeAddress(out);
        if (out === 0)
        {
            return STATUS.ACCESS_VIOLATION;
        }
        guest.setPtr(out, 0);
        const given = readObjectAttributes(guest, attributes, width);
        const walked = nameToWalk(given, false);
        if ('status' in walked)
        {
            return walked.status;
        }
        if (given === null || walked.name === null)
        {
            const object = make(null);
            guest.setPtr(out, kernel.handles.open(kind, object, opened(0, kind, access)));
            return STATUS.SUCCESS;
        }
        const place = namedObjects.place(given, kind);
        if ('status' in place)
        {
            return place.status;
        }
        if (place.held)
        {
            if (place.held.kind !== kind)
            {
                return STATUS.OBJECT_TYPE_MISMATCH;
            }
            if ((given.attributes & OBJ_OPENIF) === 0)
            {
                return STATUS.OBJECT_NAME_COLLISION;
            }
            namedObjects.reference(place.held.object);
            guest.setPtr(out, kernel.handles.open(kind, place.held.object,
                opened(0, kind, access)));
            return STATUS.OBJECT_NAME_EXISTS;
        }
        const path = place.directory === '\\' ? `\\${place.name}`
            : `${place.directory}\\${place.name}`;
        const object = make(path);
        namedObjects.remember(place.key, kind, object, false, ()=>{});
        guest.setPtr(out, kernel.handles.open(kind, object, opened(0, kind, access)));
        return STATUS.SUCCESS;
    };

    /**
     * A native open of a directory or a link by name.
     *
     * @param {string} kind @param {number} out @param {number} access @param {number} attributes
     */
    const open = (kind, out, access, attributes)=>{
        out = wholeAddress(out);
        if (out === 0)
        {
            return STATUS.ACCESS_VIOLATION;
        }
        guest.setPtr(out, 0);
        const given = readObjectAttributes(guest, attributes, width);
        const walked = nameToWalk(given, true);
        if ('status' in walked || given === null)
        {
            return 'status' in walked ? walked.status : STATUS.INVALID_PARAMETER;
        }
        const place = namedObjects.place(given, kind);
        if ('status' in place)
        {
            return place.status;
        }
        if (!place.held)
        {
            return STATUS.OBJECT_NAME_NOT_FOUND;
        }
        if (place.held.kind !== kind)
        {
            return STATUS.OBJECT_TYPE_MISMATCH;
        }
        const granted = grantedAccess(kind, access);
        if ('error' in granted)
        {
            return STATUS.ACCESS_DENIED;
        }
        namedObjects.reference(place.held.object);
        guest.setPtr(out, kernel.handles.open(kind, place.held.object, granted.granted));
        return STATUS.SUCCESS;
    };

    /** @param {number} header @param {number} text @param {string} value */
    const directoryField = (header, text, value)=>{
        guest.set16(header, value.length * 2);
        guest.set16(header + 2, value.length * 2 + 2);
        if (width === 8)
        {
            guest.set32(header + 4, 0);
        }
        guest.setPtr(header + width, text);
        guest.writeWide(text, value);
        return text + value.length * 2 + 2;
    };

    return {
        NtCreateDirectoryObject: {
            sig: 'NTSTATUS NtCreateDirectoryObject(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES)',
            /** @param {number[]} args */
            handler: ([out, access, attributes])=>create(DIRECTORY, out, access, attributes,
                path=>({ path: path ?? `\\<unnamed directory ${++unnamed}>` })),
        },

        NtOpenDirectoryObject: {
            sig: 'NTSTATUS NtOpenDirectoryObject(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES)',
            /** @param {number[]} args */
            handler: ([out, access, attributes])=>open(DIRECTORY, out, access, attributes),
        },

        /**
         * The names a directory holds from the context on (from the first
         * where the scan restarts), in the order they were made: an array of
         * DIRECTORY_BASIC_INFORMATION closed by an empty entry, the names and
         * their types' names after it. As many as fit are written, the
         * context moved past them and STATUS_MORE_ENTRIES answered when some
         * did not; a single entry that does not fit is STATUS_BUFFER_TOO_SMALL
         * and moves nothing. No entry left is STATUS_NO_MORE_ENTRIES, the
         * closing entry's size answered and that entry cleared where it fits.
         */
        NtQueryDirectoryObject: {
            sig: 'NTSTATUS NtQueryDirectoryObject(HANDLE, PVOID Buffer, ULONG Length, '
                + 'BOOLEAN ReturnSingleEntry, BOOLEAN RestartScan, PULONG Context, '
                + 'PULONG ReturnLength)',
            /** @param {number[]} args */
            handler: ([handle, buffer, length, single, restart, context, returned])=>{
                const kind = kernel.handles.typeOf(handle >>> 0);
                if (kind === null)
                {
                    return STATUS.INVALID_HANDLE;
                }
                if (kind !== DIRECTORY)
                {
                    return STATUS.OBJECT_TYPE_MISMATCH;
                }
                if (wholeAddress(context) === 0)
                {
                    return STATUS.ACCESS_VIOLATION;
                }
                const { path } = kernel.handles.resolve(handle >>> 0);
                const start = (restart & 0xff) !== 0 ? 0 : guest.u32(context);
                const room = length >>> 0;
                const one = (single & 0xff) !== 0;
                let size = entryBytes;
                let taken = 0;
                let seen = 0;
                let needed = 0;
                // One more name distinguishes a lone short result from a
                // partial page. Stop as soon as the answer is known.
                namedObjects.visit(path, TYPE_NAMES, start, (name, type)=>{
                    seen++;
                    if (needed !== 0)
                    {
                        return false;
                    }
                    const next = size + entryBytes + (name.length + type.length + 2) * 2;
                    if (next > room)
                    {
                        needed = next;
                        return !one && taken === 0;
                    }
                    size = next;
                    taken++;
                    return !one;
                });
                if (seen === 1 && taken === 0)
                {
                    if (wholeAddress(returned) !== 0)
                    {
                        guest.set32(returned, needed);
                    }
                    return STATUS_BUFFER_TOO_SMALL;
                }
                if (room >= entryBytes)
                {
                    const base = wholeAddress(buffer);
                    const stop = base + taken * entryBytes;
                    if (taken > 0)
                    {
                        // The same live table, synchronously, with the text
                        // starting immediately after the final empty record.
                        let header = base;
                        let text = stop + entryBytes;
                        namedObjects.visit(path, TYPE_NAMES, start, (name, type)=>{
                            text = directoryField(header, text, name);
                            text = directoryField(header + 2 * width, text, type);
                            header += entryBytes;
                            return header < stop;
                        });
                    }
                    guest.fill(stop, 0, entryBytes);
                }
                if (seen > 0)
                {
                    guest.set32(context, start + taken);
                }
                if (wholeAddress(returned) !== 0)
                {
                    guest.set32(returned, size);
                }
                return seen === 0 ? STATUS.NO_MORE_ENTRIES
                    : taken < seen ? STATUS_MORE_ENTRIES : STATUS.SUCCESS;
            },
        },

        /**
         * A link names its target as a path, which is not looked at until a
         * walk goes through it; an empty target is refused.
         */
        NtCreateSymbolicLinkObject: {
            sig: 'NTSTATUS NtCreateSymbolicLinkObject(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, '
                + 'PUNICODE_STRING LinkTarget)',
            /** @param {number[]} args */
            handler: ([out, access, attributes, target])=>{
                if (wholeAddress(out) === 0 || wholeAddress(target) === 0)
                {
                    return STATUS.ACCESS_VIOLATION;
                }
                const text = readObjectName(guest, wholeAddress(target), width);
                if (typeof text === 'number')
                {
                    return text;
                }
                if (text === '')
                {
                    return STATUS.INVALID_PARAMETER;
                }
                return create(SYMBOLIC_LINK, out, access, attributes,
                    path=>({ path, target: text }));
            },
        },

        NtOpenSymbolicLinkObject: {
            sig: 'NTSTATUS NtOpenSymbolicLinkObject(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES)',
            /** @param {number[]} args */
            handler: ([out, access, attributes])=>open(SYMBOLIC_LINK, out, access, attributes),
        },

        /**
         * The target and its terminator are written where both fit, the
         * string's Length the target's; the length needed is answered either
         * way, and a buffer too small for both leaves the string alone.
         */
        NtQuerySymbolicLinkObject: {
            sig: 'NTSTATUS NtQuerySymbolicLinkObject(HANDLE, PUNICODE_STRING LinkTarget, '
                + 'PULONG ReturnedLength)',
            /** @param {number[]} args */
            handler: ([handle, string, returned])=>{
                const kind = kernel.handles.typeOf(handle >>> 0);
                if (kind === null)
                {
                    return STATUS.INVALID_HANDLE;
                }
                if (kind !== SYMBOLIC_LINK)
                {
                    return STATUS.OBJECT_TYPE_MISMATCH;
                }
                const { target } = kernel.handles.resolve(handle >>> 0);
                const needed = target.length * 2 + 2;
                if (wholeAddress(returned) !== 0)
                {
                    guest.set32(returned, needed);
                }
                const room = guest.u32(wholeAddress(string)) >>> 16;
                if (room < needed)
                {
                    return STATUS_BUFFER_TOO_SMALL;
                }
                guest.writeWide(guest.ptr(wholeAddress(string) + width), target);
                guest.set16(wholeAddress(string), needed - 2);
                return STATUS.SUCCESS;
            },
        },
    };
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a process's loader knows of libraries without a process: the names a
 * load is tried under and the directories searched, how a library's export
 * table and resources are read, where a library is placed, the loader's
 * flags and the errors it answers - read by the process's library loader
 * (`app.js`) and nothing kept between calls.
 */

import { cacheSpace } from '../layers/cache/module.js';
import { HEADERS_MOST, parsePe } from '../layers/loader/internal/pe.js';
import { imageLayout } from '../layers/loader/internal/image.js';
import { bodiesFile } from '../system/laid-image.js';
import { mangledCall } from '../layers/loader/internal/mangling.js';
import { Level } from '../layers/log/internal/journal.js';
import { pathKey } from './module-table.js';

/**
 * One event's payload as a line.
 *
 * Built now rather than left as a template argument, which is the journal's
 * usual economy: an event carries an object, and an object read later is the
 * object as it ended up rather than as it was reported. Events are occasional
 * -- a library loading, a write, a failure -- so the string costs nothing that
 * matters, and it is the difference between a log that can be read and one
 * that says [object Object].
 *
 * @param {any} payload
 * @returns {string}
 */
export function describeEvent(payload){
    if (payload === null || payload === undefined)
    {
        return '';
    }
    if (typeof payload !== 'object')
    {
        return String(payload);
    }
    return Object.entries(payload)
        .map(([key, value])=>{
            if (value instanceof Error)
            {
                return `${key}=${value.message}`;
            }
            if (Array.isArray(value))
            {
                return `${key}=[${value.map(item=>(item !== null && typeof item === 'object'
                    ? JSON.stringify(item) : item)).join(' ')}]`;
            }
            // A picture's bytes are not a line: a cursor told every frame
            // would fill the journal with its pixels.
            if (ArrayBuffer.isView(value))
            {
                return `${key}=<${value.byteLength} bytes>`;
            }
            return `${key}=${typeof value === 'object' ? JSON.stringify(value) : value}`;
        })
        .join(' ');
}

/**
 * What a call to an import nothing claims may do: return to its caller, taking
 * the arguments it was passed off the stack as the caller expects, or not
 * return at all -- the stack is the one thing a stub must get right.
 *
 * A C++ name says its own convention and, mostly, its argument bytes: a C
 * runtime's classes are `thiscall` whatever the rest of the library is. A
 * `_name@N` name is stdcall with N bytes. Anything else is cdecl when its
 * library is, and otherwise stdcall with a count nobody knows. A library the
 * program brought is a mismatch between two of its own files, and answers
 * as its name says.
 *
 * @param {string | null} name
 * @param {{ own: boolean, cdeclLibrary: boolean }} library
 * @returns {{ returns: boolean, argBytes?: number, sig?: string }}
 */
export function missingImportCall(name, { own, cdeclLibrary }){
    const mangled = name === null ? null : mangledCall(name);
    if (mangled)
    {
        return { returns: mangled.argBytes !== null || own, argBytes: mangled.argBytes ?? 0 };
    }
    const decorated = name === null ? null : /@(\d+)$/.exec(name);
    return {
        returns: decorated !== null || own || cdeclLibrary,
        argBytes: decorated ? Number(decorated[1]) : 0,
    };
}

/**
 * Binds an import nothing implements, once per label, and bounds what a
 * program that calls it in a loop does to the engine.
 *
 * Leaving the slot alone is not an option: it keeps what the file wrote -- the
 * relative address of the name block -- so a call through it jumps to a small
 * number, runs whatever bytes are there, and dies as an invalid opcode naming
 * an address that has nothing to do with the import. What is wanted instead is
 * the name.
 *
 * Whether the stub may return is decided by the one thing that must be right
 * for the program to go on: what the caller expects of the callee's stack
 * (`missingImportCall`). Where that is known the stub answers zero and returns;
 * where nobody knows the count -- an undecorated name from a stdcall library,
 * a C++ name whose arguments the name does not size -- no stub can return
 * without leaving the stack short, so the first call goes to `fault`, which
 * names the import and its caller and ends the run. That branch cannot flood,
 * since it happens once.
 *
 * The branch that can flood is the returning one. A program calls a missing
 * classifier once per character of every string, and announcing every call puts
 * tens of thousands of structured clones and wake-ups a second through the port
 * to the page, filling its queue until the program freezes. So the event fires
 * once per label, on the first call, which is all a person needs to see that
 * the import exists and is missing; every later call is counted for
 * `diagnostics` and written to the journal, which is a ring in shared memory
 * that never waits and can afford a record a call. One of the engine's own libraries
 * is a hole of this build, and that first call is a loss too.
 *
 * @param {Object} deps
 * @param {(name: string, spec: Object) => number} deps.register
 *        The bridge's `register`; the address it answers is what the import
 *        binds to.
 * @param {ReturnType<typeof import('../events.js').createEvents>} deps.events
 * @param {{ write: (level: number, category: string, template: string,
 *     ...args: any[]) => void } | Record<string, any>} deps.journal
 *        The log's api; its `write` is what keeps a record of a call.
 * @param {(api: string, detail: string) => void} deps.loss
 * @param {(dll: string, name: string | null) => { own: boolean,
 *     returns: boolean, argBytes?: number, sig?: string }} deps.classify
 *        What the library and the decoration say about the call.
 * @param {(label: string, frame: any) => number} deps.fault
 *        The non-returning branch: raise the fault, hold the thread, answer
 *        zero.
 * @returns {{ bind: (dll: string, name: string | null, ordinal: number | null)
 *     => number, calls: Map<string, number> }}
 */
export function createMissingImports({ register, events, journal, loss, classify, fault }){
    /** @type {Map<string, number>} */
    const addresses = new Map();
    // How often a program actually called an import nothing claims. Binding one
    // is routine and mostly harmless -- a program imports far more than it
    // calls -- so the list of unresolved names says little on its own. Being
    // called is the event that matters, and without this counter it leaves no
    // trace anywhere a run can be read.
    /** @type {Map<string, number>} */
    const calls = new Map();

    /**
     * One stub per name, because a program is quite capable of calling the same
     * missing import a thousand times before it gives up.
     *
     * @param {string} label
     * @param {'program' | 'system'} origin
     * @param {boolean} returns
     */
    const handlerFor = (label, origin, returns)=>
        (/** @type {number[]} */ _args, /** @type {any} */ frame)=>{
            const count = (calls.get(label) ?? 0) + 1;
            calls.set(label, count);
            const payload = { import: label, origin, count };
            journal.write(Level.WARN, 'unimplemented', '{0}', describeEvent(payload));
            if (count === 1)
            {
                events.emit('unimplemented', payload);
                if (origin === 'system')
                {
                    loss(label, `not implemented; ${returns ? 'the call answered 0'
                        : 'the run ends'}`);
                }
            }
            if (returns)
            {
                // Zero, and back to the caller. It reads as failure for the
                // commonest shapes -- a null pointer, a null handle, FALSE, a
                // count of none -- so such a caller takes its own failure path
                // and says something about what it wanted. Not for every shape:
                // an HRESULT or an error code of zero is success, and a C
                // runtime call that fails with -1 or EOF (fgetc, _read) or
                // answers "not yet" with zero (feof) reads it as a result, which
                // can leave a read loop going round for ever. No one value
                // fails under every convention; this one fails under most.
                return 0;
            }
            return fault(label, frame);
        };

    /** @param {string} dll @param {string | null} name @param {number | null} ordinal */
    const bind = (dll, name, ordinal)=>{
        const label = `${dll}!${name ?? `#${ordinal}`}`;
        const known = addresses.get(label);
        if (known !== undefined)
        {
            return known;
        }
        const { own, returns, argBytes } = classify(dll, name);
        const address = register(label, {
            argBytes,
            handler: handlerFor(label, own ? 'program' : 'system', returns),
        });
        addresses.set(label, address);
        // Said at bind time as well as when called: a program that is about
        // to run is the moment to read what it imports and nobody answers,
        // before the first of them corrupts a stack.
        events.emit('import-unresolved', { import: label, origin: own ? 'program' : 'system' });
        return address;
    };

    return { bind, calls };
}

/**
 * The API sets Windows 10 resolves by its schema rather than by file, and the
 * library each is: a program imports `api-ms-win-crt-stdio-l1-1-0.dll` and is
 * bound to ucrtbase.dll, which GetModuleHandle names it too -- one module, not
 * a copy for each set, and a copy of one a program carries is never loaded.
 * The core sets are kernelbase's on Windows, whose functions kernel32 holds
 * here, but for the registry, event tracing and security ones, which are
 * advapi32's, and the Windows Runtime's, which are combase's; the first match
 * wins.
 *
 * @type {[RegExp, string][]}
 */
const API_SETS = [
    [/^api-ms-win-crt-[a-z0-9-]+$/, 'ucrtbase'],
    [/^api-ms-win-(core-(localregistry|registry)|eventing|security)-[a-z0-9-]+$/, 'advapi32'],
    [/^api-ms-win-core-winrt-[a-z0-9-]+$/, 'combase'],
    [/^api-ms-win-shcore-[a-z0-9-]+$/, 'shcore'],
    [/^api-ms-win-power-[a-z0-9-]+$/, 'powrprof'],
    [/^api-ms-win-core-(?!winrt|com-)[a-z0-9-]+$/, 'kernel32'],
];

/**
 * The key a module is known by: its file name, without directory, case or
 * the extension a program is free to leave off.
 *
 * A library is asked for by bare name in an import descriptor and by full
 * path from a loader that found the file itself, and both must find the one
 * module -- a second copy at a second address has globals its first copy's
 * callers do not share.
 *
 * @param {string} name
 */
export function moduleKeyOf(name){
    const known = keysOf.get(name);
    if (known !== undefined)
    {
        return known;
    }
    const file = name.slice(Math.max(name.lastIndexOf('\\'), name.lastIndexOf('/')) + 1);
    const bare = file.toLowerCase().replace(/\.dll$/, '');
    const key = setOf(bare) ?? bare;
    if (keysOf.size >= KEYS_MOST)
    {
        keysOf.clear();
    }
    keysOf.set(name, key);
    return key;
}

/** The library an API set's name stands for. @param {string} bare */
const setOf = bare=>API_SETS.find(([set])=>set.test(bare))?.[1];

/** The keys of the names asked for, of a run's few libraries over and over: each made four
 * strings a time, and the C runtime's image alone is asked for at every localtime.
 * @type {Map<string, string>} */
const keysOf = new Map();
const KEYS_MOST = 512;

/**
 * Where a program starts: its own directory.
 *
 * That is where the shell puts a process it starts from an icon or a disc's
 * autorun, and a program that opens its files by bare name -- a companion
 * library, a configuration beside it -- is written against it. The root of
 * the drive keeps its backslash, since `C:` alone names a drive's current
 * directory rather than its root.
 *
 * @param {string} imagePath
 */
export function startDirectoryOf(imagePath){
    const cut = Math.max(imagePath.lastIndexOf('\\'), imagePath.lastIndexOf('/'));
    const directory = imagePath.slice(0, cut + 1);
    return /^[A-Za-z]:[\\/]$/.test(directory) ? directory : directory.replace(/[\\/]$/, '');
}

/**
 * The one place a library name fixes, or null when the name is searched for.
 *
 * A name that already says where it is, is where it is: a full path, a path
 * from the root of the current drive, one from the current directory of a
 * drive (`C:plugins\x.dll`) and one that starts at the current directory
 * (`.\x.dll`, `..\x.dll`). Prefixing one again asks for C:\App\C:\App\...,
 * which is not there, and the library is reported missing while sitting
 * exactly where it was asked for. Any other name - a bare one, or a relative
 * one with a directory in it (`plugins\x.dll`) - is searched for, each place
 * of the search taking the name after it, as LoadLibrary's documentation
 * says of a relative path.
 *
 * @param {string} name
 * @param {string} [currentDirectory]  The process's, which a drive-relative or
 *     dot-relative name starts from.
 * @returns {string | null}
 */
export function fixedLibraryPath(name, currentDirectory){
    if (/^[A-Za-z]:[\\/]/.test(name) || /^[\\/]/.test(name))
    {
        return name;
    }
    const here = currentDirectory?.replace(/[\\/]+$/, '');
    const drive = /^([A-Za-z]):(.*)$/.exec(name);
    if (drive)
    {
        const onDrive = here && here[0].toLowerCase() === drive[1].toLowerCase();
        return `${onDrive ? here : `${drive[1]}:`}\\${drive[2]}`;
    }
    if (/^\.\.?[\\/]/.test(name) && here)
    {
        return `${here}\\${name}`;
    }
    return null;
}

/**
 * The file LoadLibrary looks for under a name: one whose last component has no
 * extension gets `.dll`, and a trailing dot says "no extension" and is dropped.
 * A program that asks for `rglsw` means `rglsw.dll`.
 *
 * @param {string} name
 * @returns {string}
 */
export function withLibraryExtension(name){
    if (name.endsWith('.'))
    {
        return name.slice(0, -1);
    }
    const file = name.slice(Math.max(name.lastIndexOf('\\'), name.lastIndexOf('/')) + 1);
    return file.includes('.') ? name : `${name}.dll`;
}

/**
 * An image's exports as its module hands them out: by name and by ordinal,
 * the address of one the image defines, or the forwarder string ("LIB.Name",
 * "LIB.#7") of one that names another library's export (PE/COFF 6.3.2), which
 * `exportOf` follows.
 *
 * @param {{ name: string | number | null, ordinal: number, rva: number,
 *     forwards: string | null }[]} exports
 * @param {number} base
 */
export function exportTables(exports, base){
    /** @type {Map<string, number | string>} */
    const byName = new Map();
    /** @type {Map<number, number | string>} */
    const byOrdinal = new Map();
    for (const entry of exports)
    {
        const value = entry.forwards ?? base + entry.rva;
        if (entry.name !== null)
        {
            byName.set(String(entry.name), value);
        }
        byOrdinal.set(entry.ordinal, value);
    }
    /** @param {number | string | undefined} value */
    const address = value=>(typeof value === 'number' ? value : null);
    /** @param {number | string | undefined} value */
    const forward = value=>(typeof value === 'string' ? value : null);
    return {
        /** @param {string} exported */
        addressOf: exported=>address(byName.get(exported)),
        /** @param {number} ordinal */
        addressOfOrdinal: ordinal=>address(byOrdinal.get(ordinal)),
        /** @param {string | null} exported @param {number | null} ordinal */
        forwardOf: (exported, ordinal)=>forward(exported !== null ? byName.get(exported)
            : byOrdinal.get(ordinal ?? -1)),
    };
}

/** RT_MANIFEST: an image's manifests, 1 a program's own and 2 a library's. */
export const RT_MANIFEST = 24;

export const ISOLATIONAWARE_MANIFEST = 2;

/** Where Windows looks for a bare library name after the program's own directory. */
export const SYSTEM_LIBRARY_DIRECTORIES = ['C:\\WINDOWS\\system32\\', 'C:\\WINDOWS\\'];

/** A directory as another spelling of it compares. @param {string} directory */
const plain = directory=>pathKey(directory).replace(/\\$/, '');
/** The system's directories, a 32-bit process's on a 64-bit Windows among them. */
const SYSTEM_DIRECTORIES = new Set([...SYSTEM_LIBRARY_DIRECTORIES, 'C:\\WINDOWS\\SysWOW64']
    .map(plain));

/**
 * Every place a LoadLibrary at run time looks, in order: beside the
 * executable first, then the system directories -- which is where an
 * installer puts a library it brought and then loads by bare name -- then the
 * current directory, where XP's safe search mode puts it: a setup that changes
 * to a folder of its disc and loads a helper there by bare name finds it. A
 * name that fixes its place (`fixedLibraryPath`) is looked for nowhere else; a
 * relative one with a directory in it is searched for as a bare one is.
 *
 * `ours` drops the system directories, whichever road names them - PATH, the current
 * directory, a flag: for a name the engine's own table
 * already answers, the system's copy is the engine's, and a runtime an
 * installer put there is not loaded beside it. Two of one library in a process
 * -- the installed D3DX compiling an effect our D3DX is then asked to read --
 * is a format neither side shares.
 *
 * `from` replaces the program's directory with a library's own, as
 * LOAD_WITH_ALTERED_SEARCH_PATH has Windows search for that library's imports;
 * `path` is the directories of the process's PATH, searched last. `only` is
 * the whole search instead, the directories LoadLibraryEx's
 * LOAD_LIBRARY_SEARCH_* flags allow (`searchedDirectories`).
 *
 * @param {string} name
 * @param {string} imagePath
 * @param {string} [currentDirectory]
 * @param {{ ours?: boolean, from?: string, path?: string[], only?: string[] }} [how]
 * @returns {string[]}
 */
export function libraryCandidates(name, imagePath, currentDirectory, how = {}){
    const fixed = fixedLibraryPath(name, currentDirectory);
    if (fixed !== null)
    {
        return [fixed];
    }
    /** @param {string} directory */
    const inside = directory=>`${directory.replace(/[\\/]+$/, '')}\\${name}`;
    const own = imagePath.slice(0, imagePath.lastIndexOf('\\') + 1);
    /** @param {string} directory */
    const allowed = directory=>!how.ours || plain(directory) === plain(own)
        || !SYSTEM_DIRECTORIES.has(plain(directory));
    if (how.only)
    {
        return how.only.filter(allowed).map(inside);
    }
    /** @type {string[]} */
    const places = [];
    for (const directory of [how.from ?? own, ...SYSTEM_LIBRARY_DIRECTORIES, currentDirectory,
        ...how.path ?? []])
    {
        const place = directory && allowed(directory) ? inside(directory) : null;
        if (place && !places.some(known=>known.toLowerCase() === place.toLowerCase()))
        {
            places.push(place);
        }
    }
    return places;
}

/**
 * Whose each pair of runtimes is, asked once as a process starts: the bottle's where it has the
 * C runtime's file, the engine's where not. A C++ library throws and allocates through the C
 * runtime under it, so a process has one C runtime of a pair, never two. A file a setup puts in
 * place while a process runs counts from the next process on.
 *
 * @param {readonly import('../layers/win32/module.js').RuntimePair[]} pairs
 * @param {(name: string) => boolean} carried  Whether the bottle has a file of the name.
 * @returns {{ files: string[], passed: string[] }}  `passed`: a file there is, not used.
 */
export function runtimesOf(pairs, carried){
    /** @type {{ files: string[], passed: string[] }} */
    const whose = { files: [], passed: [] };
    for (const { c, cxx, kept = false, apart = false } of pairs)
    {
        if (!kept && carried(c))
        {
            whose.files.push(c, cxx);
        }
        else if (carried(cxx))
        {
            whose[apart ? 'files' : 'passed'].push(cxx);
        }
    }
    return whose;
}

/**
 * Where LoadLibraryEx looks under its LOAD_LIBRARY_SEARCH_* flags, in the
 * order its documentation gives: the loading library's own directory
 * (LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, for that library's imports), the
 * program's, the ones AddDllDirectory and SetDllDirectory named, and the
 * system directory. Nothing else is looked in - not the current directory,
 * not PATH. Undefined for the standard search.
 *
 * @param {import('../layers/win32/kernel32/modules.js').LibrarySearch | null | undefined} search
 * @param {string} imagePath
 * @returns {string[] | undefined}
 */
export function searchedDirectories(search, imagePath){
    if (!search)
    {
        return undefined;
    }
    return [
        ...search.from ? [search.from] : [],
        ...search.application ? [startDirectoryOf(imagePath)] : [],
        ...search.user,
        ...search.system ? [SYSTEM_LIBRARY_DIRECTORIES[0]] : [],
    ];
}

/**
 * The directories of a PATH value: separated by semicolons, quotes taken off,
 * the empty ones and those not on a drive (a relative entry) left out.
 *
 * @param {string | undefined} value
 * @returns {string[]}
 */
export function pathDirectories(value){
    return (value ?? '').split(';').map(entry=>entry.trim().replace(/^"(.*)"$/, '$1'))
        .filter(entry=>/^[a-z]:[\\/]/i.test(entry));
}

/**
 * What a mapped library's base is rounded up to.
 *
 * Where they start is not a constant: it is wherever the system modules end,
 * because a fixed address chosen in advance is a guess about how much memory
 * the machine was given, and a wrong guess maps a library outside guest RAM.
 */
export const LIBRARY_ALIGN = 0x10000;

export const LDR_DLL_NOTIFICATION_REASON_LOADED = 1;

export const LDR_DLL_NOTIFICATION_REASON_UNLOADED = 2;

/** LoadLibraryEx's flags: mapped with nothing resolved or run, or loaded as data. */
export const DONT_RESOLVE_DLL_REFERENCES = 0x1;

const LOAD_LIBRARY_AS_DATAFILE = 0x2;

export const LOAD_LIBRARY_AS_IMAGE_RESOURCE = 0x20;

export const LOAD_LIBRARY_AS_DATAFILE_EXCLUSIVE = 0x40;

/** A library named by its path has its imports looked for in its own directory first. */
export const LOAD_WITH_ALTERED_SEARCH_PATH = 0x8;

export const LOAD_AS_DATA = LOAD_LIBRARY_AS_DATAFILE | LOAD_LIBRARY_AS_IMAGE_RESOURCE
    | LOAD_LIBRARY_AS_DATAFILE_EXCLUSIVE;

/** LoadLibrary's error for a file that is no image for the process. */
export const ERROR_BAD_EXE_FORMAT = 193;

export const ERROR_NOT_ENOUGH_MEMORY = 8;

/** What an export forwarded to a library found nowhere, or to a name it lacks, answers. */
export const ERROR_MOD_NOT_FOUND = 126;

export const ERROR_PROC_NOT_FOUND = 127;

/**
 * How many forwarders an export is followed through: one more is the image's
 * fault, ERROR_BAD_EXE_FORMAT, as a forwarder to itself is (Wine's loader
 * test, test_export_forwarder_loop: 32 are followed, the 33rd refused).
 */
export const FORWARD_HOPS = 32;

/** LoadLibrary's error for a library whose initialisation failed or raised. */
export const ERROR_DLL_INIT_FAILED = 1114;

/** A data file named by a path that is not there, as CreateFile answers it. */
export const ERROR_FILE_NOT_FOUND = 2;

/** A file another holds open without sharing reading. */
export const ERROR_SHARING_VIOLATION = 32;

/** An empty file, which no view can be made of. */
export const ERROR_FILE_INVALID = 1006;

/** A page: a view of a file is mapped in whole ones. */
export const PAGE_SIZE = 0x1000;

/**
 * The most a host-side whole-file read asks of the volume at once: a quarter of
 * the blocks a start reads before its first frame (64 MiB of the run's cache),
 * so one piece's blocks and the read-ahead beside them are all still held when
 * the read looks again.
 */
export const WHOLE_READ_BYTES = 16 * 1024 * 1024;

/**
 * Reads a whole file off the volume, waiting for whatever is not here yet.
 *
 * A read of a block that has not been fetched reports which blocks it needs
 * rather than waiting -- that is what lets a guest read look synchronous -- so
 * a host-side reader has to do what the guest's would: fetch, and look again.
 * This runs before the first guest instruction, so it may simply wait.
 *
 * A piece at a time (`WHOLE_READ_BYTES`), not the whole file in one read: where
 * the fetched blocks are held in the heap (no store, or one that refused them),
 * the cache keeps a bounded pool, and a file larger than it -- a program image
 * of a hundred megabytes -- was fetched, let go down to the pool and missed
 * again, for ever.
 *
 * Opened as the loader opens an image: for reading, sharing reading and
 * deletion, so a file a program holds open to delete on close - a library it
 * wrote out to load - is read, and one it holds open for writing is refused.
 *
 * @param {any} filesystem
 * @param {any} blocks
 * @param {string | { handle: any }} path  or an open handle borrowed from the loader
 * @param {number} [piece]  the most one read asks for
 * @param {(code: string | undefined) => void} [refused]  Told why a file was
 *     not opened (the volume's error code: SHARING_VIOLATION for one held open
 *     for writing), for a caller that answers each reason apart.
 * @returns {Promise<Uint8Array | null>}
 */
export async function readWholeFile(filesystem, blocks, path, piece = WHOLE_READ_BYTES,
    refused = undefined)
{
    /** @type {Uint8Array | null} */
    let bytes = null;
    const read = await walkFile(filesystem, blocks, path, piece, (chunk, at, size)=>{
        bytes ??= new Uint8Array(size);
        bytes.set(chunk, at);
    }, refused);
    return read === null ? null : (bytes ?? new Uint8Array(0)).subarray(0, read);
}

/**
 * Pass each borrowed piece to `put` at its file offset, fetching missing
 * blocks. Return the length read or null if opening the file failed.
 *
 * @param {any} filesystem @param {any} blocks @param {string | { handle: any }} path
 * @param {number} piece
 * @param {(chunk: Uint8Array, at: number, size: number) => void} put
 * @param {(code: string | undefined) => void} [refused]
 * @returns {Promise<number | null>}
 */
export async function walkFile(filesystem, blocks, path, piece, put, refused){
    let handle;
    try
    {
        handle = typeof path === 'string' ? filesystem.open(path, { shareDelete: true })
            : path.handle;
    }
    catch (e){
        refused?.(/** @type {any} */ (e)?.code);
        return null;
    }

    try
    {
        const size = filesystem.size(handle);
        let at = 0;
        // A read can span several blocks. Consume each while the volume
        // lends it, using its offset within this read, even after a retry.
        /** @param {Uint8Array} chunk @param {number} offset */
        const receive = (chunk, offset)=>put(chunk, at + offset, size);
        while (at < size)
        {
            let read;
            try
            {
                // A handle moves by what a read answers, and a miss answers nothing.
                read = filesystem.readInto(handle, Math.min(size - at, piece), receive);
            }
            catch (e){
                const miss = /** @type {any} */ (e);
                if (miss?.code !== 'BLOCK_MISS' || !blocks)
                {
                    throw miss;
                }
                await blocks.fetch(miss.blocks);
                continue;
            }
            if (read === 0)
            {
                break;
            }
            at += read;
        }
        return at;
    }
    finally
    {
        if (typeof path === 'string')
        {
            filesystem.close(handle);
        }
    }
}

/**
 * The most an image's file is read at once to make it here (`openImageFile`): under a
 * read a volume in another thread answers in bytes of its own (`volume-link.js`).
 */
const PRESENT_PIECE = 512 * 1024;

/**
 * A short positive read may be followed by more data. Only a zero read
 * ends the range. Offsets within each volume read start again at zero.
 *
 * @param {any} filesystem @param {any} handle @param {Uint8Array} into
 */
export function fillFileRange(filesystem, handle, into){
    let at = 0;
    /** @param {Uint8Array} part @param {number} offset */
    const put = (part, offset)=>into.set(part, at + offset);
    while (at < into.length)
    {
        const count = filesystem.readInto(handle, into.length - at, put);
        if (count === 0)
        {
            break;
        }
        at += count;
    }
    return at;
}

/**
 * An image's file read by offset where it lies (`FileBytes`, a block missed fetched as
 * it reads where the bundle's fetch runs on another thread, `fetchNow`), and where it
 * lies in the run's cache (`imageLies`). Null where it is not opened (`refused` why).
 *
 * @param {any} filesystem @param {any} blocks  the bundle's fetcher, or null
 * @param {string} path @param {(code: string | undefined) => void} [refused]
 * @returns {Promise<{ bytes: import('../layers/loader/internal/pe.js').FileBytes,
 *     lies: import('../system/laid-image.js').BodiesPlace | null } | null>}
 */
export async function openImageFile(filesystem, blocks, path, refused){
    let handle;
    try
    {
        handle = filesystem.open(path, { shareDelete: true });
    }
    catch (e){
        refused?.(/** @type {any} */ (e)?.code);
        return null;
    }
    /** @type {number} */
    let size;
    try
    {
        size = filesystem.size(handle);
    }
    finally
    {
        filesystem.close(handle);
    }
    const lies = await imageLies(filesystem, blocks, path);
    // Only a bundle fetched on this thread needs its blocks present before
    // synchronous reads. Local images and fetchNow can start with the header.
    if (lies === null && blocks && typeof blocks.fetchNow !== 'function'
        && await walkFile(filesystem, blocks, path, PRESENT_PIECE, ()=>{}) === null)
    {
        return null;
    }
    /** @param {number} offset @param {Uint8Array} out */
    const readAt = (offset, out)=>{
        const opened = filesystem.open(path, { shareDelete: true });
        try
        {
            filesystem.seek(opened, offset);
            const read = fillFileRange(filesystem, opened, out);
            if (read < out.length)
            {
                out.fill(0, read);
            }
        }
        finally
        {
            filesystem.close(opened);
        }
    };
    /** @param {number} offset @param {Uint8Array} out */
    const readInto = (offset, out)=>readPresent(blocks, ()=>readAt(offset, out));
    // A table may contain thousands of two- and four-byte fields. Share one
    // lazy file handle until the scan returns, including on malformed input.
    // Drop it before fetching a missing block. No reader outlives the scan.
    /** @template T
     * @param {(table: import('../layers/loader/internal/pe.js').FileBytes) => T} read
     * @returns {T}
     */
    function withTable(read){
        /** @type {Uint8Array[]} */
        const scratch = [];
        /** @type {any} */
        let opened;
        let active = false;
        function close(){
            if (active)
            {
                active = false;
                filesystem.close(opened);
            }
        }
        let position = 0;
        /** @type {Uint8Array} */
        let destination;
        let done = 0;
        /** @type {import('../system/put.js').Put} */
        const put = (bytes, at)=>destination.set(bytes, done + at);
        put.part = (bytes, from, length, at)=>{
            // Most fields are two or four bytes. A view per field costs more
            // than copying the bytes into the table's reusable scratch space.
            if (length <= 64)
            {
                const start = done + at;
                for (let i = 0; i < length; i++)
                {
                    destination[start + i] = bytes[from + i];
                }
            }
            else
            {
                put(bytes.subarray(from, from + length), at); // cold: a long name's
            }
        };
        function fill(){
            try
            {
                if (!active)
                {
                    opened = filesystem.open(path, { shareDelete: true });
                    active = true;
                }
                filesystem.seek(opened, position);
                for (done = 0; done < destination.length;)
                {
                    const count = filesystem.readInto(opened, destination.length - done, put);
                    if (count === 0)
                    {
                        destination.fill(0, done);
                        break;
                    }
                    done += count;
                }
            }
            catch (e){
                close();
                throw e;
            }
        }
        try
        {
            return read({ length: size, at(offset, length){
                const n = Math.max(0, Math.min(length, size - offset));
                destination = n <= 64 ? (scratch[n] ??= new Uint8Array(n)) : new Uint8Array(n);
                position = offset;
                readPresent(blocks, fill);
                return destination;
            } });
        }
        finally
        {
            close();
        }
    }
    return { lies, bytes: { length: size, readInto, withTable, at(offset, length){
        const out = new Uint8Array(Math.max(0, Math.min(length, size - offset)));
        readInto(offset, out);
        return out;
    } } };
}

/** How many times an image's blocks are fetched before it is mapped by writing it instead. */
const PRESENT_TRIES = 4;

/**
 * `read`, the blocks it lacks fetched as it stands where the bundle's fetch runs on
 * another thread (`fetchNow`); else its miss is thrown.
 *
 * @template T
 * @param {any} blocks @param {() => T} read @returns {T}
 */
function readPresent(blocks, read){
    for (let tries = 0; ; tries++)
    {
        try
        {
            return read();
        }
        catch (e){
            const miss = /** @type {any} */ (e);
            if (miss?.code !== 'BLOCK_MISS' || typeof blocks?.fetchNow !== 'function'
                || tries === PRESENT_TRIES)
            {
                throw miss;
            }
            blocks.fetchNow(miss.blocks);
        }
    }
}

/**
 * A film's file for the decoder, held open while its clip is, as a filter graph holds
 * it. Null for a name that opens nothing.
 *
 * @param {any} filesystem @param {any} blocks  the bundle's fetcher, or null
 * @param {string} path @param {(error: unknown) => void} lost
 * @returns {import('../layers/media/internal/film-reading.js').FilmFile | null}
 */
export function openFilm(filesystem, blocks, path, lost){
    let handle;
    try
    {
        handle = filesystem.open(path, { shareDelete: true });
    }
    catch {
        return null;
    }
    let size;
    try
    {
        size = filesystem.size(handle);
    }
    catch (e){
        filesystem.close(handle);
        throw e;
    }
    const waits = blocks && typeof blocks.fetchNow !== 'function';
    return {
        size,
        read: (offset, into)=>readPresent(blocks, ()=>{
            filesystem.seek(handle, offset);
            return fillFileRange(filesystem, handle, into);
        }),
        ...(waits ? {
            missing(offset, length){
                try
                {
                    filesystem.seek(handle, offset);
                    filesystem.readInto(handle, length, ()=>{});
                    return null;
                }
                catch (e){
                    return /** @type {any} */ (e)?.code === 'BLOCK_MISS'
                        ? /** @type {any} */ (e).blocks : null;
                }
            },
            fetch: needed=>blocks.fetch(needed),
        } : {}),
        lost,
        close: ()=>filesystem.close(handle),
    };
}

/**
 * Where an image's file lies in the run's cache, its frames read from there as they
 * are touched; a block missing is fetched as it is touched where the bundle's fetch
 * runs on another thread (`fetchNow`), else first (decisions.md A297). Null where it
 * does not lie there (a file the program wrote) or its blocks did not stay.
 *
 * @param {any} filesystem @param {any} blocks  the bundle's fetcher, or null
 * @param {string} path
 * @returns {Promise<import('../system/laid-image.js').BodiesPlace | null>}
 */
export async function imageLies(filesystem, blocks, path){
    const waits = typeof blocks?.fetchNow === 'function';
    let scan = !waits && !blocks?.imageReader;
    for (let tries = 0; tries < PRESENT_TRIES; tries++)
    {
        /** @type {import('../layers/filesystem/internal/memory-store.js').FilePlace | null} */
        let place;
        try
        {
            place = filesystem.placeOf?.(path, scan) ?? null;
        }
        catch {
            return null;
        }
        if (place === null || (place.missing.length > 0 && !blocks))
        {
            return null;
        }
        if (!scan || place.missing.length === 0)
        {
            const { space, prefix, firstBlock, blockSize, size } = place;
            const location = { space, prefix, firstBlock, blockSize, size };
            if (!scan && !waits)
            {
                const bodies = cacheSpace(blocks.imageReader, space);
                if (!await localProgramFile(bodies, location, blocks))
                {
                    // Unknown layout or too little room to retain these
                    // ranges. Preserve the volume's ordinary retry path.
                    scan = true;
                    continue;
                }
            }
            return location;
        }
        // Fetched ahead (decisions.md A297): a host call on this thread that touches the
        // image cannot park, nor wait for a fetch its own event loop runs.
        await blocks.fetch(place.missing);
    }
    return null;
}

/**
 * A bundled executable read by offset. Only the worker waits on a miss.
 *
 * @param {import('../system/laid-image.js').BodiesReader} space
 * @param {import('../system/laid-image.js').BodiesPlace} place
 * @param {(name: string) => void} bring
 * @returns {import('../layers/loader/internal/pe.js').FileBytes
 *     & { place: import('../system/laid-image.js').BodiesPlace }}
 */
export function programFile(space, place, bring){
    const reader = bodiesFile(space, place, undefined, false, name=>{
        bring(name);
        return true;
    });
    const { size, blockSize } = place;
    /** @param {number} offset @param {Uint8Array} out */
    const readInto = (offset, out)=>{
        // A read spanning blocks can be larger than the pool. Finish
        // each slice before the next fetch can evict the previous one.
        for (let done = 0; done < out.length;)
        {
            const at = offset + done;
            const end = Math.min(out.length, done + blockSize - at % blockSize);
            const into = done === 0 && end === out.length ? out : out.subarray(done, end);
            for (let tries = 0; !reader.read(at, into); tries++)
            {
                if (tries === PRESENT_TRIES || reader.wait?.() !== true)
                {
                    throw new Error(`the image block at ${at} did not arrive`);
                }
            }
            done = end;
        }
    };
    return {
        place,
        length: size,
        readInto,
        at(offset, length){
            const out = new Uint8Array(Math.max(0, Math.min(length, size - offset)));
            readInto(offset, out);
            return out;
        },
    };
}

/**
 * On the thread running the bundle fetch, synchronous PE reads cannot wait
 * for that same event loop. Bring the loader's file ranges before starting
 * the child. Keep using the captured location if the path has since gone.
 * A worker can ask the run as it goes, including after eviction.
 *
 * @param {import('../system/laid-image.js').BodiesReader} space
 * @param {import('../system/laid-image.js').BodiesPlace} place
 * @param {any} blocks
 */
export async function localProgramFile(space, place, blocks){
    if (typeof blocks.bringNow === 'function')
    {
        return programFile(space, place, name=>blocks.bringNow(place.space, name));
    }
    const { prefix, firstBlock, blockSize } = place;
    const file = programFile(space, place, name=>{
        throw Object.assign(new Error(`image block ${name} unavailable`), { missing: name });
    });
    const present = ()=>true;
    /** @param {string} name */
    const here = name=>space.with(name, present, { wait: true }) === true;
    // Usually one block. The DOS stub and the section table can span more.
    let layout;
    for (let tries = 0; ; tries++)
    {
        try
        {
            const image = parsePe(file, { wide: true });
            layout = imageLayout(image, image.imageBase, file.length);
            break;
        }
        catch (e){
            const name = /** @type {any} */ (e)?.missing;
            if (!name || tries >= Math.ceil(HEADERS_MOST / blockSize) + PRESENT_TRIES)
            {
                return null;
            }
            await blocks.bring(place.space, name);
            if (!here(name))
            {
                return null;
            }
        }
    }
    // A previous block can leave as the next arrives. Verify all runs in
    // one synchronous pass before handing the reader to the loader.
    const head = prefix + firstBlock;
    for (let pass = 0; pass < 2; pass++)
    {
        let ready = true;
        for (const [, offset, length] of layout.runs)
        {
            for (let at = offset; at < offset + length; at += blockSize - at % blockSize)
            {
                const name = prefix + (firstBlock + Math.floor(at / blockSize));
                if (!here(name))
                {
                    if (pass > 0)
                    {
                        return null;
                    }
                    await blocks.bring(place.space, name);
                    if (!here(name) || !here(head))
                    {
                        return null;
                    }
                    ready = false;
                }
            }
        }
        if (ready)
        {
            return file;
        }
    }
    return null;
}

/**
 * Where a library goes.
 *
 * One that carries relocations takes the first base at or after `next` that
 * nothing holds. One that does not can run only at its preferred base -- every
 * absolute address in it assumes that base -- and takes it when it lies in the
 * modules' space and nothing holds it, or when `claim` can give up that span
 * from elsewhere: a base such a library names is free memory of a new process
 * on Windows, whatever this layout has put there. Otherwise, with its
 * relocations marked stripped (IMAGE_FILE_RELOCS_STRIPPED), it is refused, as
 * the PE format says a loader refuses such an image; without that mark it is
 * placed as a movable one is, nothing fixed up, as Windows' loader moves an
 * image whose relocation directory is merely absent. A library that can move and finds
 * the modules' space full is put wherever `claim` finds room, as Windows puts
 * one in any free span. With no span anywhere - the space full, or the machine's
 * memory too full for the heap to give one up - the load fails with
 * ERROR_NOT_ENOUGH_MEMORY, as Windows fails an image view it cannot place or commit.
 *
 * @param {{ relocatable: boolean, imageBase: number, sizeOfImage: number,
 *     relocsStripped?: boolean }} image
 * @param {{ next: number, floor: number, limit: number,
 *     holder: (base: number, size: number) => { base: number, size: number } | null,
 *     claim?: (base: number | null, size: number) => number }} space
 *        `floor` and `limit` bound the modules' space: below is the program and
 *        the engine's own, above the thread stacks and the heap. `holder`
 *        answers what already holds part of a span, if anything; `claim` takes
 *        a span outside the space -- at a base, or anywhere for null -- and
 *        answers where, or zero when there is none.
 * @returns {{ base: number } | { refused: string, error: number }}  `error` is
 *     LoadLibrary's.
 */
export function placeLibrary(image, { next, floor, limit, holder, claim }){
    if (!image.relocatable)
    {
        const base = image.imageBase;
        if ((base >= floor && base + image.sizeOfImage <= limit
            && !holder(base, image.sizeOfImage)) || claim?.(base, image.sizeOfImage) === base)
        {
            return { base };
        }
        if (image.relocsStripped !== false)
        {
            return { refused: `no relocations, and 0x${base.toString(16)} is not free`,
                error: ERROR_MOD_NOT_FOUND };
        }
    }
    // On a 64 KiB granule, as Windows maps every image: the CLR refuses a
    // native image that lies elsewhere.
    let base = Math.ceil(next / LIBRARY_ALIGN) * LIBRARY_ALIGN;
    // Past the limit there is nothing more to search, and a holder that spans
    // to the end of the space answers there for ever.
    for (let held = holder(base, image.sizeOfImage); held && base + image.sizeOfImage <= limit;
        held = holder(base, image.sizeOfImage))
    {
        base = Math.ceil((held.base + held.size) / LIBRARY_ALIGN) * LIBRARY_ALIGN;
    }
    if (base + image.sizeOfImage > limit)
    {
        const anywhere = claim?.(null, image.sizeOfImage) ?? 0;
        return anywhere === 0 ? { refused: 'no room', error: ERROR_NOT_ENOUGH_MEMORY }
            : { base: anywhere };
    }
    return { base };
}

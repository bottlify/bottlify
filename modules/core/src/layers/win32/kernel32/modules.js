/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Finding a module, and finding a function inside one.
 *
 * A program that only calls through its own import table never comes here. Real
 * programs do more: they ask for an address by name, keep it, and call it much
 * later -- and some ask before anything obliges us to have decided what the
 * answer is. The address must be the same either way (§13.3), because a program
 * that caches yesterday's answer calls yesterday's address.
 *
 * That is why nothing here creates anything. Every system module we implement is
 * synthesised into guest memory once, when the process is assembled, with its
 * exports already at fixed addresses. LoadLibrary then reports what is already
 * there rather than bringing it into being, and an address taken at the first
 * instruction is the address that works at the last.
 */

import { afterWait } from '../after-wait.js';
import { wholeAddress } from '../common/pointers.js';
import { struct } from '../../../system/layout.js';
import { LIST_MODULES, askChild, entryOf } from './cross-process.js';
import { PROCESS_QUERY_INFORMATION, PROCESS_VM_READ } from './process-target.js';

/**
 * How far a name a program hands these is read: whole, as Windows reads it, up to
 * the 32 767 characters a path may have. A name cut shorter names another file.
 */
const WHOLE_NAME = 32767;

/** A module name is at most this long; longer is a pointer that is not a string. */
const MAX_NAME = 260;

/** The path separator, named so it is not confused with an escape. */
const SEPARATOR = String.fromCharCode(92);

/** ERROR_MOD_NOT_FOUND, ERROR_PROC_NOT_FOUND. */
const ERROR_MOD_NOT_FOUND = 126;
const ERROR_PROC_NOT_FOUND = 127;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_INVALID_PARAMETER = 87;

/** LoadLibraryEx's LOAD_LIBRARY_SEARCH_* flags: where a library is looked for instead. */
const SEARCH_DLL_LOAD_DIR = 0x100;
const SEARCH_APPLICATION_DIR = 0x200;
const SEARCH_USER_DIRS = 0x400;
const SEARCH_SYSTEM32 = 0x800;
const SEARCH_DEFAULT_DIRS = 0x1000;
const SEARCH_FLAGS = SEARCH_DLL_LOAD_DIR | SEARCH_APPLICATION_DIR | SEARCH_USER_DIRS
    | SEARCH_SYSTEM32 | SEARCH_DEFAULT_DIRS;
/** Which a LOAD_LIBRARY_SEARCH_* search cannot be combined with. */
const LOAD_WITH_ALTERED_SEARCH_PATH = 0x8;
/**
 * LoadLibraryEx's loads of a file for its data (AS_DATAFILE, AS_IMAGE_RESOURCE,
 * AS_DATAFILE_EXCLUSIVE): a file of that name, never a module that is loaded.
 */
const LOAD_AS_DATA = 0x2 | 0x20 | 0x40;

/** The flags SetDefaultDllDirectories takes: all of them but DLL_LOAD_DIR. */
const DEFAULT_DLL_DIRECTORIES = SEARCH_APPLICATION_DIR | SEARCH_USER_DIRS | SEARCH_SYSTEM32
    | SEARCH_DEFAULT_DIRS;

/**
 * The key under which the table answers the directories a library is looked
 * for in, as ntdll's LdrGetDllPath hands them out: `(module, flags)` with
 * LoadLibraryEx's flags and the library whose search it is, answering the
 * directories in order.
 */
export const DLL_SEARCH_PATH = Symbol('dllSearchPath');

/** The system's directories, as GetSystemDirectory and GetWindowsDirectory name them. */
const SYSTEM32_DIRECTORY = 'C:\\WINDOWS\\system32';
const SYSTEM16_DIRECTORY = 'C:\\WINDOWS\\system';
const WINDOWS_DIRECTORY = 'C:\\WINDOWS';

/** Where AddDllDirectory's cookies start: above the null page, four apart. */
const DLL_DIRECTORY_COOKIE_BASE = 0x10000;

/** What FreeLibrary says of a data-file handle that names no mapping. */
const ERROR_BAD_EXE_FORMAT = 193;
const ERROR_INVALID_HANDLE = 6;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_NOACCESS = 998;
const ERROR_ACCESS_DENIED = 5;
/** K32EnumProcessModulesEx's filters. */
const LIST_MODULES_32BIT = 1;
const LIST_MODULES_ALL = 3;
/** What GetMappedFileName answers for an address no file is mapped at. */
const ERROR_UNEXP_NET_ERR = 59;
/** psapi's MODULEINFO: the base, the image's size and its entry point. */
const MODULEINFO = struct([['lpBaseOfDll', 'ptr'], ['SizeOfImage', 'u32'], ['EntryPoint', 'ptr']]);

/**
 * A pointer whose high word is zero is an ordinal, not a string. It is the rule
 * GetProcAddress has always used, and the reason no string may live in the first
 * 64 KiB of the address space.
 *
 * @param {number} value
 */
const isOrdinal = value=>(value >>> 16) === 0;

/**
 * Whether a run-time load has to look beside the program before it answers
 * from the engine's own table.
 *
 * Windows maps a KnownDLL out of the system directory and never searches the
 * application's own directory for it, so for one of those the table entry is
 * the only answer and a file of the same name beside the program is ignored.
 * For every other name the application's directory is searched first: a file
 * the program brought is what loads, and our table is the fallback for when
 * there is none. A library already mapped out of a file is that file's answer
 * already -- a second LoadLibrary gets the handle it already has.
 *
 * @param {boolean} knownDll       The name is one Windows keeps under KnownDLLs.
 * @param {boolean} mappedFromFile It is already mapped out of a volume file.
 */
export function searchesBesideProgram(knownDll, mappedFromFile){
    return !knownDll && !mappedFromFile;
}

/**
 * @typedef {Object} ModuleRecord
 * @property {string} name
 * @property {number} base
 * @property {(name: string) => number | null} addressOf
 * @property {(ordinal: number) => number | null} addressOfOrdinal
 * @property {string} [path]  Where it was loaded from, when it came from a file.
 * @property {() => number | Promise<number>} [release]
 *           Gives back one reference a LoadLibrary took; the last one unloads
 *           the module, its DllMain told first. A module without one -- the
 *           program, and every library it imports -- is never unloaded.
 */

/**
 * A search LoadLibraryEx's LOAD_LIBRARY_SEARCH_* flags asked for, or the
 * default SetDefaultDllDirectories set: which of the places are looked in.
 *
 * @typedef {Object} LibrarySearch
 * @property {boolean} application  The program's directory.
 * @property {string[]} user        What AddDllDirectory and SetDllDirectory named.
 * @property {boolean} system       The system directory: the engine's own libraries.
 * @property {boolean} [loadDirectory]  A library's imports are looked for in its own
 *           directory first (LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR).
 * @property {string} [from]        That directory, for one library's imports.
 */

/**
 * An export's address, or the error GetProcAddress leaves for it.
 *
 * @typedef {{ address: number, module?: any } | { error: number }} ExportFound
 */

/**
 * @typedef {Object} ModulesHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(name: string | null) => ModuleRecord | null} find
 *           A module by name; null asks for the running program's own image.
 * @property {(base: number) => ModuleRecord | null} byBase
 * @property {(path: string) => string | null} [pathThere]  A path in full, null
 *           for one that names nothing on the volume.
 * @property {(code: number) => void} setLastError
 * @property {() => string} imagePath  The path the running program was loaded from.
 * @property {(name: string) => string | null} [libraryHome]  The folder a library this
 *           build synthesises is installed in when it is not the system folder.
 * @property {(name: string, flags?: number,
 *           search?: LibrarySearch | null) => number | Promise<number>} [load]
 *           Brings a library in if it is not here yet, answering with its base
 *           or zero. Answers synchronously whenever it can -- see LoadLibraryA.
 *           `flags` are LoadLibraryEx's, which say how it is to be loaded;
 *           `search` the places a LOAD_LIBRARY_SEARCH_* search looks in
 *           instead of the standard ones.
 * @property {(name: string) => string | undefined} [environmentVariable]  A variable
 *           of the process's environment as it is now: PATH, the standard search's end.
 * @property {(thread: any, code: number) => void} [setLastErrorOn]  A waited call's thread's.
 * @property {(name: string, thread: any) => number | null} [loadError]
 *           Why the thread's `load` answered zero for that name, when it was not that nothing
 *           was found: ERROR_BAD_EXE_FORMAT for a file that is no image for the
 *           process. Null: ERROR_MOD_NOT_FOUND.
 * @property {4 | 8} [pointerSize]  8 in a 64-bit process, whose HMODULE is a quadword
 * @property {(handle: number) => ModuleRecord | null} [dataFile]
 *           A library LoadLibraryEx mapped as data, by the handle it gave out:
 *           no module, so not among the ones `byBase` knows.
 * @property {(code: number) => any} [exitThread]
 *           Ends the calling thread as ExitThread does, parking it: for a call
 *           still in flight.
 * @property {() => any} [currentThread]
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {(thread: any, code: number) => Promise<number> | null} [endThread]
 *           Ends a thread that ended itself, without parking it: for a call
 *           that has already been suspended, whose thread is no longer the one
 *           on the processor. Null once it has ended, or the promise of
 *           telling the libraries of its detach on it first and then ending it.
 * @property {(base: number) => void} [disableThreadCalls]
 *           Stops telling a library of the threads that start and end. A
 *           library with static thread-local storage goes on being told: its
 *           TLS callbacks build each thread's thread-local objects.
 * @property {(process: number, right: number) => import('./process-target.js').ProcessTarget}
 *           [processTarget]  The process a handle names; absent, every one is this.
 * @property {import('./cross-process.js').AskHost['askChild']} [askChild]
 * @property {() => { base: number, name: string, path?: string }[]} [list]
 *           Every module of the process, the image first: what psapi's
 *           EnumProcessModules hands out.
 * @property {(path: string) => string | null} [nativePath]  A path as the object
 *           manager names it (`\Device\HarddiskVolumeN\...`), null where it has none.
 * @property {(module: ModuleRecord, name: string | null, ordinal: number | null)
 *           => ExportFound | Promise<ExportFound>} [exportOf]
 *           An export followed through its forwarders, a forwarder's target
 *           loaded first; absent, a module answers only what it defines.
 * @property {(asked: { module: string, name: string, found: number }) => void} [resolved]
 *           Told what a program looked up at runtime and what it was given. A
 *           name we answer zero to is one the program then decides about, and
 *           what it decides is usually invisible from anywhere else.
 */

/**
 * An export a module defines itself, with no forwarder followed.
 *
 * @param {ModuleRecord} module @param {string | null} name @param {number | null} ordinal
 * @returns {ExportFound}
 */
function definedExport(module, name, ordinal){
    const address = name !== null ? module.addressOf(name) : module.addressOfOrdinal(ordinal ?? -1);
    return address === null ? { error: ERROR_PROC_NOT_FOUND } : { address };
}

/**
 * @param {ModulesHost} host
 */
export function createModuleFunctions(host){
    const { guest } = host;
    const andThen = afterWait(host);
    /**
     * Where a module's file is, as a program asking about it expects.
     *
     * This matters more than it looks. A library is asked where it lives and
     * then looks for its own data beside itself, so a wrong directory does not
     * fail here: it fails much later, as data that is not where the program is
     * certain it put it.
     *
     * A library read off the volume knows its own path, and a library a game
     * ships does not live in a system directory. A module we synthesised is
     * where Windows would have had it -- the system directory, or the folder it
     * is installed in, as the Steam client is in Steam's -- and its image stands
     * there as a file (`withSystemLibraries`): a program comparing that path
     * against the system directory is right to find them equal.
     *
     * @param {{ name: string, path?: string }} module
     */
    const fileNameOf = module=>module.path ?? `${host.libraryHome?.(module.name)
            ?? `C:${SEPARATOR}Windows${SEPARATOR}System32`}${SEPARATOR}${module.name}`;

    /**
     * What both LoadLibrary entry points do.
     *
     * The answer is a number when it can be, and a promise only when a library
     * has to be read off the volume. That distinction is the whole of it: the
     * dispatcher decides a call is asynchronous by whether a promise came back,
     * so an implementation that always returned one would park and unpark the
     * guest thread on every call -- including a library that is already here
     * and one that is known not to exist, which titles ask about once a frame
     * while probing for hardware that may have been plugged in.
     *
     * Which is also why there is no separate "is it loaded" predicate beside
     * this. A second decision function drifts from the first, and then the
     * answer about whether waiting is needed stops matching the waiting.
     *
     * @param {string} asked
     * @param {number} [flags]  LoadLibraryEx's.
     * @returns {number | Promise<number>}
     */
    const load = (asked, flags = 0)=>{
        // A path's trailing spaces are not part of it: Windows drops them
        // from a name as it makes it a path ("kernel32   " is kernel32.dll).
        const name = asked.replace(/ +$/, '');
        // Named before anything waits: by then another thread is the running one.
        const thread = host.currentThread?.();
        /** @param {number} base @param {string} [tried] */
        const settle = (base, tried = name)=>{
            if (base === 0)
            {
                const code = host.loadError?.(tried, thread) ?? ERROR_MOD_NOT_FOUND;
                if (thread && host.setLastErrorOn)
                {
                    host.setLastErrorOn(thread, code);
                }
                else
                {
                    host.setLastError(code);
                }
            }
            return base;
        };
        // An empty name names no file; the search would find the program's
        // own directory and answer with whatever it holds.
        if (name.trim() === '')
        {
            return settle(0);
        }
        // The library's own folder is known only of a path from the root:
        // LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR with a name relative to anything
        // is refused, as Windows refuses it.
        if (((flags & SEARCH_FLAGS) !== 0 && (flags & LOAD_WITH_ALTERED_SEARCH_PATH) !== 0)
            || ((flags & SEARCH_DLL_LOAD_DIR) !== 0 && !/^([A-Za-z]:)?[\\/]/.test(name)))
        {
            host.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        const search = searchOf(flags);
        if (search !== 0)
        {
            const found = loadOnce(name, flags & ~SEARCH_FLAGS, {
                application: (search & SEARCH_APPLICATION_DIR) !== 0,
                user: (search & SEARCH_USER_DIRS) !== 0 ? userSearched() : [],
                system: (search & SEARCH_SYSTEM32) !== 0,
                loadDirectory: (search & SEARCH_DLL_LOAD_DIR) !== 0,
            });
            return andThen(found, base=>settle(base));
        }
        const answer = loadOnce(name, flags);
        // The directory SetDllDirectory named, for a bare name nothing else
        // found. Windows looks there before the system directories rather
        // than after them; the loader's own search is one step that cannot
        // be split, so a name the system also answers for comes from the
        // system here.
        // Then each directory AddDllDirectory named, in the order added.
        const bare = !/[\\/:]/.test(name);
        const besides = (bare ? [dllDirectory, ...userDirectories.values()] : [])
            .filter(directory=>directory !== null && directory !== '')
            .map(directory=>`${/** @type {string} */ (directory).replace(/\\+$/, '')}\\${name}`);
        /**
         * @param {number} base @param {number} next
         * @returns {number | Promise<number>}
         */
        const retry = (base, next)=>{
            if (base !== 0 || next >= besides.length)
            {
                return settle(base, next === 0 ? name : besides[next - 1]);
            }
            const again = loadOnce(besides[next], flags);
            return andThen(again, found=>retry(found, next + 1));
        };
        return andThen(answer, found=>retry(found, 0));
    };

    /**
     * The places a load with these LoadLibraryEx flags looks in instead of the
     * standard search, as LOAD_LIBRARY_SEARCH_* bits with DEFAULT_DIRS spelled
     * out: the flags' own, or the default SetDefaultDllDirectories set for a
     * load that names none. Zero is the standard search, which
     * LOAD_WITH_ALTERED_SEARCH_PATH also keeps.
     *
     * @param {number} flags
     */
    const searchOf = flags=>{
        const search = (flags & SEARCH_FLAGS) !== 0 ? flags & SEARCH_FLAGS
            : (flags & LOAD_WITH_ALTERED_SEARCH_PATH) !== 0 ? 0 : defaultDirectories;
        return (search & SEARCH_DEFAULT_DIRS) !== 0
            ? search | SEARCH_APPLICATION_DIR | SEARCH_USER_DIRS | SEARCH_SYSTEM32 : search;
    };

    /**
     * The directories LOAD_LIBRARY_SEARCH_USER_DIRS looks in: AddDllDirectory's, the one
     * added last first, then SetDllDirectory's (Wine's kernel32:module, test_LoadLibraryEx).
     */
    const userSearched = ()=>/** @type {string[]} */ ([...userDirectories.values()].reverse()
        .concat(dllDirectory ?? '').filter(directory=>directory !== ''));

    /**
     * One look for a library by the name given.
     *
     * @param {string} name @param {number} flags
     * @param {LibrarySearch} [search]  Where a
     *     LOAD_LIBRARY_SEARCH_* search looks instead.
     * @returns {number | Promise<number>}
     */
    const loadOnce = (name, flags, search = undefined)=>{
        // Through the loader even for a module already here: only it knows
        // whether this is the load that has to run the module's entry point.
        if (host.load)
        {
            const answer = search ? host.load(name, flags, search) : host.load(name, flags);
            return typeof answer === 'number' && answer === 0 && !search
                && (flags & LOAD_AS_DATA) === 0 ? host.find(name)?.base ?? 0 : answer;
        }
        return host.find(name)?.base ?? 0;
    };

    /**
     * The places SetDefaultDllDirectories set for a load that names none
     * (LOAD_LIBRARY_SEARCH_* flags), zero for the standard search.
     */
    let defaultDirectories = 0;

    /**
     * What SetDllDirectory last named: null for the default search, an empty
     * string for the default without the current directory.
     *
     * @type {string | null}
     */
    let dllDirectory = null;
    /**
     * The directories AddDllDirectory added, by the cookie it handed back.
     *
     * @type {Map<number, string>}
     */
    const userDirectories = new Map();
    /** The next cookie: a nonzero value no other handle is, counting up. */
    let nextCookie = DLL_DIRECTORY_COOKIE_BASE;

    /**
     * GetModuleFileName, either width: the path and its terminator where they
     * fit, the length without it answered and the last error cleared; where
     * they do not, as many
     * characters as fit with the terminator last, nSize answered and
     * ERROR_INSUFFICIENT_BUFFER left - the one way a caller tells a cut path
     * from a whole one. No room at all is the same error and nothing written.
     *
     * @param {number} handle @param {number} buffer @param {number} size
     * @param {boolean} wide
     */
    const moduleFileName = (handle, buffer, size, wide)=>{
        const module = handle === 0 ? host.find(null) : host.byBase(wholeAddress(handle));
        if (!module)
        {
            host.setLastError(ERROR_MOD_NOT_FOUND);
            return 0;
        }
        const path = handle === 0 ? host.imagePath() : fileNameOf(module);
        const room = size >>> 0;
        if (room === 0)
        {
            host.setLastError(ERROR_INSUFFICIENT_BUFFER);
            return 0;
        }
        const fits = path.length < room;
        guest.setText(wholeAddress(buffer), fits ? path : path.slice(0, room - 1), wide);
        // A whole path clears the last error, as Windows' does.
        host.setLastError(fits ? 0 : ERROR_INSUFFICIENT_BUFFER);
        return fits ? path.length : room;
    };

    const refused = (/** @type {number} */ code)=>{
        host.setLastError(code);
        return /** @type {0} */ (0);
    };
    /** This process's modules as a snapshot has them, the image first. */
    const ownModules = ()=>{
        /** @type {import('./cross-process.js').LoadedModule[]} */
        const modules = [];
        for (const module of host.list?.() ?? [])
        {
            const { base } = module;
            modules.push({ base, size: guest.u32(base + guest.u32(base + 0x3c) + 80),
                path: fileNameOf(module), entry: entryOf(guest, base) });
        }
        return modules;
    };
    /**
     * A child's, asked of it where it runs.
     *
     * @param {any} child @param {Parameters<typeof ofProcess>[1]} answer
     */
    const ofChild = (child, answer)=>{
        const thread = host.callerThread?.();
        const failed = (/** @type {number} */ code)=>{
            host.setLastErrorOn?.(thread, code);
            return /** @type {0} */ (0);
        };
        return askChild({ askChild: host.askChild, guest, currentThread: ()=>thread,
            // cold: a process looked into by another
            setLastErrorFor: (on, code)=>void host.setLastErrorOn?.(on, code) }, child,
        // cold: a process looked into by another
        { call: LIST_MODULES, args: [] }, [], ({ modules })=>(modules
            ? answer(modules, failed) : 0)) ?? refused(ERROR_ACCESS_DENIED);
    };
    /**
     * The module a handle names, the program's for NULL.
     *
     * @param {import('./cross-process.js').LoadedModule[]} modules @param {number} handle
     */
    const moduleOf = (modules, handle)=>{
        for (const module of modules)
        {
            if (handle === 0 || module.base === handle)
            {
                return module;
            }
        }
        return null;
    };
    /**
     * A psapi query answered over the modules of the process it names: this one's, or a
     * child's, asked of it where it runs. A process handle needs both rights Windows asks for.
     *
     * @param {number} process
     * @param {(modules: import('./cross-process.js').LoadedModule[],
     *     fail: (code: number) => 0) => number} answer
     * @returns {number | Promise<number>}
     */
    const ofProcess = (process, answer)=>{
        const target = host.processTarget?.(process, PROCESS_QUERY_INFORMATION | PROCESS_VM_READ);
        if (!target || 'here' in target)
        {
            return answer(ownModules(), refused);
        }
        return 'error' in target ? refused(target.error) : ofChild(target.child, answer);
    };

    /**
     * psapi's two name queries: a module's path, or the file's name alone; a NULL handle is
     * the program's.
     *
     * @param {boolean} wide @param {boolean} baseName
     */
    const moduleText = (wide, baseName)=>(/** @type {number[]} */
        // cold: a process looked into
        [process, handle, buffer, size])=>ofProcess(process, (modules, fail)=>{
        const module = moduleOf(modules, handle);
        if (!module)
        {
            return fail(ERROR_INVALID_HANDLE);
        }
        const { path } = module;
        return cutText(baseName ? path.slice(path.lastIndexOf(SEPARATOR) + 1) : path,
            buffer, size, wide, fail);
    });

    /**
     * Text cut to `size` characters with the terminator inside them, ANSI or
     * wide, as psapi's name queries write it; the characters written.
     *
     * @param {string} text @param {number} buffer @param {number} size @param {boolean} wide
     * @param {(code: number) => 0} [fail]
     */
    const cutText = (text, buffer, size, wide, fail = refused)=>{
        if ((size >>> 0) === 0)
        {
            return fail(ERROR_INSUFFICIENT_BUFFER);
        }
        return guest.setText(wholeAddress(buffer), text, wide, size >>> 0);
    };

    /**
     * The file mapped at an address, in the object manager's terms: here an
     * image of the process, whose span its headers give (SizeOfImage), named
     * as GetModuleFileName names it - one of the system's libraries under the
     * folder it is found in. An
     * address no image covers has no file: ERROR_UNEXP_NET_ERR, as Windows
     * answers memory of its own (Wine's psapi test).
     * ponytail: images only; a view of a file a program mapped itself is
     * answered the same way once a program asks for one.
     *
     * @param {boolean} wide
     */
    const mappedFileName = wide=>({
        sig: 'DWORD K32GetMappedFileName(HANDLE hProcess, LPVOID lpv, LPSTR/LPWSTR lpFilename, '
            + 'DWORD nSize)',
        /** @param {number[]} args */
        handler: ([process, address, buffer, size])=>{
            // Another process's memory is not this one's to read.
            if ((process >>> 0) !== 0xffffffff)
            {
                host.setLastError(ERROR_INVALID_HANDLE);
                return 0;
            }
            const at = wholeAddress(address);
            const read = (/** @type {number} */ where)=>guest.u32(where);
            const image = (host.list?.() ?? []).find(module=>at >= module.base
                && at < module.base + read(module.base + read(module.base + 0x3c) + 24 + 56));
            const path = image ? host.nativePath?.(fileNameOf(image)) ?? null : null;
            if (path === null)
            {
                host.setLastError(ERROR_UNEXP_NET_ERR);
                return 0;
            }
            return cutText(path, buffer, size, wide);
        },
    });

    /**
     * @param {number} size @param {number} buffer @param {boolean} wide
     */
    const getDllDirectory = (size, buffer, wide)=>{
        const text = dllDirectory ?? '';
        if (text.length + 1 > size || buffer === 0)
        {
            // A buffer with room for anything is left an empty string, as
            // Windows leaves it; one of no size is not touched.
            if (size > 0 && buffer !== 0)
            {
                guest.fill(buffer, 0, wide ? 2 : 1);
            }
            return text.length + 1;
        }
        guest.setText(buffer, text, wide);
        return text.length;
    };

    /** A NULL name, or the reserved file handle given: no library, and nothing read. */
    const noName = ()=>{
        host.setLastError(ERROR_INVALID_PARAMETER);
        return 0;
    };

    /** @param {number} handle */
    const freeLibrary = handle=>{
        const base = wholeAddress(handle);
        const module = host.byBase(base) ?? host.dataFile?.(base) ?? null;
        if (!module)
        {
            // A handle with the low bits set is a data file's, and one
            // that names no mapping is not an image at all.
            host.setLastError(
                (handle & 3) !== 0 ? ERROR_BAD_EXE_FORMAT : ERROR_MOD_NOT_FOUND);
            return 0;
        }
        return module.release ? module.release() : 1;
    };

    /** A module handle's bytes: a quadword in a 64-bit process. */
    const handleSize = host.pointerSize ?? 4;
    /**
     * As many module handles as fit in `size` bytes, the image first, and the bytes
     * all of them take: what EnumProcessModules writes, the handles before the count.
     *
     * @param {number} process @param {number} handles @param {number} size
     * @param {number} needed @param {boolean} [none]  the filter keeps none
     */
    const enumModules = (process, handles, size, needed, none = false)=>ofProcess(process,
        (all, fail)=>{
            const modules = none ? [] : all;
            const fits = Math.min(modules.length, Math.floor((size >>> 0) / handleSize));
            if (fits > 0 && handles === 0)
            {
                return fail(ERROR_NOACCESS);
            }
            for (let at = 0; at < fits; at++)
            {
                guest.setPtr(handles + at * handleSize, modules[at].base);
            }
            if (needed === 0)
            {
                return fail(ERROR_NOACCESS);
            }
            guest.set32(needed, modules.length * handleSize);
            return 1;
        });

    /**
     * The directories a library is looked for in (`DLL_SEARCH_PATH`): under
     * LOAD_LIBRARY_SEARCH_* flags, or the default SetDefaultDllDirectories
     * set, the library's own directory (DLL_LOAD_DIR), the program's, the
     * user's and the system directory; otherwise the standard search, the
     * program's directory - or the library's, for LOAD_WITH_ALTERED_SEARCH_PATH
     * - SetDllDirectory's, the system's three, the current one (`.`, unless
     * SetDllDirectory took it out) and PATH's.
     *
     * @param {string} module @param {number} flags
     * @returns {string[]}
     */
    const searchPath = (module, flags)=>{
        const image = host.imagePath();
        const program = image.slice(0, Math.max(image.lastIndexOf(SEPARATOR), 0));
        const own = /[\\/]/.test(module)
            ? module.slice(0, Math.max(module.lastIndexOf(SEPARATOR), module.lastIndexOf('/')))
            : null;
        const search = searchOf(flags);
        if (search !== 0)
        {
            return [
                ...(search & SEARCH_DLL_LOAD_DIR) !== 0 && own !== null ? [own] : [],
                ...(search & SEARCH_APPLICATION_DIR) !== 0 ? [program] : [],
                ...(search & SEARCH_USER_DIRS) !== 0 ? userSearched() : [],
                ...(search & SEARCH_SYSTEM32) !== 0 ? [SYSTEM32_DIRECTORY] : [],
            ];
        }
        return [
            (flags & LOAD_WITH_ALTERED_SEARCH_PATH) !== 0 && own !== null ? own : program,
            ...dllDirectory ? [dllDirectory] : [],
            SYSTEM32_DIRECTORY, SYSTEM16_DIRECTORY, WINDOWS_DIRECTORY,
            ...dllDirectory === null ? ['.'] : [],
            ...(host.environmentVariable?.('PATH') ?? '').split(';')
                .filter(directory=>directory !== ''),
        ];
    };

    return {
        [DLL_SEARCH_PATH]: searchPath,
        /**
         * An HMODULE is the base address the module is mapped at, which is why
         * a program can pass one straight to GetProcAddress and why some pass
         * it to code that reads the PE header there.
         */
        LoadLibraryA: {
            sig: 'HMODULE LoadLibraryA(LPCSTR lpLibFileName)',
            /** @param {number[]} args */
            handler: ([name])=>(wholeAddress(name) === 0 ? noName()
                : load(guest.cstr(wholeAddress(name), WHOLE_NAME))),
        },

        /**
         * The flags say how the library is loaded -- as data for its resources,
         * or mapped without its imports resolved or its entry point run -- and
         * the loader acts on them. hFile is reserved and must be NULL.
         */
        LoadLibraryExA: {
            sig: 'HMODULE LoadLibraryExA(LPCSTR lpLibFileName, HANDLE hFile, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([name, file, flags])=>{
                if ((file >>> 0) !== 0 || wholeAddress(name) === 0)
                {
                    return noName();
                }
                return load(guest.cstr(wholeAddress(name), WHOLE_NAME), flags >>> 0);
            },
        },
        LoadLibraryExW: {
            sig: 'HMODULE LoadLibraryExW(LPCWSTR lpLibFileName, HANDLE hFile, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([name, file, flags])=>{
                if ((file >>> 0) !== 0 || wholeAddress(name) === 0)
                {
                    return noName();
                }
                return load(guest.wstr(wholeAddress(name), WHOLE_NAME * 2), flags >>> 0);
            },
        },

        /**
         * The directory LoadLibrary looks in for a bare name (`load`); NULL
         * puts the default search back. Getting it answers as the path calls
         * do: the length without the terminator when it fits, the size
         * needed with it when it does not, and an empty string when none is
         * set.
         */
        SetDllDirectoryA: {
            sig: 'BOOL SetDllDirectoryA(LPCSTR lpPathName)',
            /** @param {number[]} args */
            handler: ([path])=>{
                dllDirectory = (path >>> 0) === 0 ? null : guest.cstr(wholeAddress(path),
                    WHOLE_NAME);
                return 1;
            },
        },
        /**
         * Narrows where LoadLibrary looks to the flags' directories, which a
         * program sets once at its start to keep its own directory and the
         * current one out of the search: every load that names no
         * LOAD_LIBRARY_SEARCH_* flags of its own searches as if it had named
         * these. A flag outside the documented set is ERROR_INVALID_PARAMETER.
         */
        SetDefaultDllDirectories: {
            sig: 'BOOL SetDefaultDllDirectories(DWORD DirectoryFlags)',
            /** @param {number[]} args */
            handler: ([flags])=>{
                if ((flags >>> 0) === 0 || ((flags >>> 0) & ~DEFAULT_DLL_DIRECTORIES) !== 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                defaultDirectories = flags >>> 0;
                return 1;
            },
        },
        /**
         * A directory searched for a bare name after the default search (and
         * after SetDllDirectory's), until RemoveDllDirectory takes it out; a
         * path that is not absolute is ERROR_INVALID_PARAMETER and no cookie.
         */
        AddDllDirectory: {
            sig: 'DLL_DIRECTORY_COOKIE AddDllDirectory(PCWSTR NewDirectory)',
            /** @param {number[]} args */
            handler: ([path])=>{
                const directory = wholeAddress(path) === 0 ? ''
                    : guest.wstr(wholeAddress(path), MAX_NAME * 2);
                if (!/^([a-z]:)?\\/i.test(directory))
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const found = host.pathThere ? host.pathThere(directory) : directory;
                if (found === null)
                {
                    host.setLastError(ERROR_FILE_NOT_FOUND);
                    return 0;
                }
                const cookie = nextCookie;
                nextCookie += 4;
                userDirectories.set(cookie, found);
                return cookie;
            },
        },

        /** A cookie never handed out refused. */
        RemoveDllDirectory: {
            sig: 'BOOL RemoveDllDirectory(DLL_DIRECTORY_COOKIE Cookie)',
            /** @param {number[]} args */
            handler: ([cookie])=>{
                if (!userDirectories.delete(cookie >>> 0))
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                return 1;
            },
        },

        SetDllDirectoryW: {
            sig: 'BOOL SetDllDirectoryW(LPCSTR lpPathName)',
            /** @param {number[]} args */
            handler: ([path])=>{
                dllDirectory = (path >>> 0) === 0 ? null
                    : guest.wstr(wholeAddress(path), MAX_NAME * 2);
                return 1;
            },
        },
        GetDllDirectoryA: {
            sig: 'DWORD GetDllDirectoryA(DWORD nBufferLength, LPSTR lpBuffer)',
            /** @param {number[]} args */
            handler: ([size, buffer])=>getDllDirectory(size >>> 0, wholeAddress(buffer), false),
        },
        GetDllDirectoryW: {
            sig: 'DWORD GetDllDirectoryW(DWORD nBufferLength, LPSTR lpBuffer)',
            /** @param {number[]} args */
            handler: ([size, buffer])=>getDllDirectory(size >>> 0, wholeAddress(buffer), true),
        },

        FreeLibrary: {
            sig: 'BOOL FreeLibrary(HMODULE hLibModule)',
            /** @param {number[]} args */
            handler: ([handle])=>freeLibrary(handle),
        },

        /**
         * -
         * does not return
         *
         * What a thread running a library's code calls to unload that library
         * and end itself, which it could not do in two calls.
         */
        FreeLibraryAndExitThread: {
            sig: 'VOID FreeLibraryAndExitThread(HMODULE hLibModule, DWORD dwExitCode)',
            /** @param {number[]} args */
            handler: ([handle, code])=>{
                // Held before anything can wait: once the library's DllMain
                // has to hear the detach, this call is suspended and the loop
                // turns, and whichever thread is on the processor by the time
                // it is done -- if any, and on this executor at all -- is not
                // the one to end.
                const thread = host.currentThread?.();
                const freed = freeLibrary(handle);
                if (!(freed instanceof Promise))
                {
                    return host.exitThread?.(code >>> 0) ?? 0;
                }
                // Its call is no longer in flight to be parked; the answer it
                // is suspended on only has to arrive, and a thread that has
                // ended never returns to read it. Not before the libraries
                // still loaded are told of its end on it, as ExitThread tells
                // them: answered sooner, the call would resume the thread
                // under its own detach.
                return freed.then(()=>host.endThread?.(thread, code >>> 0) ?? 0);
            },
        },

        /**
         * A library saying it does not want DLL_THREAD_ATTACH and
         * DLL_THREAD_DETACH for every thread that comes and goes: from now on
         * neither its entry point nor its TLS callbacks hear of a thread. Asked
         * from inside its own attach, as the documentation advises, and a
         * library that checks the answer is told yes -- also when it has static
         * thread-local storage, which goes on being told, the call making "no
         * optimisation" for it (decisions.md).
         */
        DisableThreadLibraryCalls: {
            sig: 'BOOL DisableThreadLibraryCalls(HMODULE hLibModule)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const module = host.byBase(wholeAddress(handle));
                if (!module)
                {
                    host.setLastError(ERROR_MOD_NOT_FOUND);
                    return 0;
                }
                host.disableThreadCalls?.(wholeAddress(handle));
                return 1;
            },
        },

        /**
         * The failure hook a library's delay-load helper may call when a
         * delay-loaded library or function is not there. NULL offers no
         * stand-in, and the helper raises its delay-load exception as it would
         * with no hook.
         */
        DelayLoadFailureHook: {
            sig: 'FARPROC DelayLoadFailureHook(LPCSTR pszDllName, '
                + 'LPCSTR pszProcName)',
            handler: ()=>0,
        },

        /**
         * The address is the export's own trampoline inside the module, the
         * same one its import table entry was bound to -- so a program that
         * compares the two finds them equal, as it does on Windows.
         */
        GetProcAddress: {
            sig: 'FARPROC GetProcAddress(HMODULE hModule, LPCSTR lpProcName)',
            /** @param {number[]} args */
            handler: ([handle, name])=>{
                // No module is the program's own, as GetModuleHandle(NULL)
                // answers it: what it does not export is a procedure not found.
                const module = wholeAddress(handle) === 0 ? host.find(null)
                    : host.byBase(wholeAddress(handle));
                if (!module)
                {
                    host.setLastError(wholeAddress(handle) === 0 ? ERROR_PROC_NOT_FOUND
                        : ERROR_MOD_NOT_FOUND);
                    return 0;
                }

                const ordinal = isOrdinal(wholeAddress(name)) ? wholeAddress(name) : null;
                const wanted = ordinal !== null ? `#${ordinal}`
                    : guest.cstr(wholeAddress(name), WHOLE_NAME);
                /** @param {{ address: number } | { error: number }} found */
                const answer = found=>{
                    const address = 'address' in found ? found.address : 0;
                    host.resolved?.({ module: module.name, name: wanted, found: address });
                    if ('error' in found)
                    {
                        host.setLastError(found.error);
                        return 0;
                    }
                    return address;
                };
                // Followed through the module's forwarders, a forwarder's
                // target loaded first when it is not yet (`exportOf`).
                const found = host.exportOf
                    ? host.exportOf(module, ordinal === null ? wanted : null, ordinal)
                    : definedExport(module, ordinal === null ? wanted : null, ordinal);
                return andThen(found, answer);
            },
        },

        LoadLibraryW: {
            sig: 'HMODULE LoadLibraryW(LPCWSTR lpLibFileName)',
            /** @param {number[]} args */
            handler: ([name])=>(wholeAddress(name) === 0 ? noName()
                : load(guest.wstr(wholeAddress(name), MAX_NAME * 2))),
        },

        /**
         * The same path as the ANSI form, written wide. A C runtime asks for its
         * own module path early and compares it with what it finds elsewhere, so
         * the two spellings must name one file.
         */
        GetModuleFileNameW: {
            sig: 'DWORD GetModuleFileNameW(HMODULE hModule, LPWSTR lpFilename, DWORD nSize)',
            /** @param {number[]} args */
            handler: ([handle, buffer, size])=>moduleFileName(handle, buffer, size, true),
        },

        /**
         * psapi's GetModuleInformation as kernel32 exports it: where a module
         * of the process is mapped, the size of its image and where it starts,
         * read from its own headers -- a NULL handle is the program's.
         */
        K32GetModuleInformation: {
            sig: 'BOOL K32GetModuleInformation(HANDLE hProcess, HMODULE hModule, '
                + 'LPMODULEINFO lpmodinfo, DWORD cb)',
            /** @param {number[]} args */
            // cold: a process looked into
            handler: ([process, handle, info, size])=>ofProcess(process, (modules, fail)=>{
                const module = moduleOf(modules, handle);
                const fields = MODULEINFO.at(host.pointerSize);
                if (!module || (size >>> 0) < fields.SIZE)
                {
                    return fail(module ? ERROR_INSUFFICIENT_BUFFER : ERROR_INVALID_HANDLE);
                }
                const at = wholeAddress(info);
                guest.setPtr(at + fields.lpBaseOfDll, module.base);
                guest.set32(at + fields.SizeOfImage, module.size);
                guest.setPtr(at + fields.EntryPoint, module.entry);
                return 1;
            }),
        },

        /**
         * psapi's EnumProcessModules: as many module handles as fit in `cb`
         * bytes, the image first, and in `lpcbNeeded` the bytes all of them
         * take -- a caller sizes its array from a first call that fits none.
         */
        K32EnumProcessModules: {
            sig: 'BOOL K32EnumProcessModules(HANDLE hProcess, HMODULE *lphModule, DWORD cb, '
                + 'LPDWORD lpcbNeeded)',
            /** @param {number[]} args */
            handler: ([process, handles, size, needed])=>
                enumModules(process, handles, size, needed),
        },

        /**
         * The same, filtered to the 32- or 64-bit modules (LIST_MODULES_32BIT, _64BIT; 0 is the
         * process's own). Every module of a process is of its own width here, so a 64-bit one
         * has none of the 32-bit, and a filter that names neither is refused.
         */
        K32EnumProcessModulesEx: {
            sig: 'BOOL K32EnumProcessModulesEx(HANDLE hProcess, HMODULE *lphModule, DWORD cb, '
                + 'LPDWORD lpcbNeeded, DWORD dwFilterFlag)',
            /** @param {number[]} args */
            handler: ([process, handles, size, needed, filter])=>{
                const kinds = filter & LIST_MODULES_ALL;
                if (filter !== 0 && kinds === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                return enumModules(process, handles, size, needed,
                    handleSize === 8 && kinds === LIST_MODULES_32BIT);
            },
        },

        /**
         * DWORD K32GetModuleFileNameExA(HANDLE hProcess, HMODULE hModule,
         *     LPSTR lpFilename, DWORD nSize) and the wide form: GetModuleFileName
         *     asked about a process, by a handle to it.
         */
        K32GetModuleFileNameExA: {
            sig: 'DWORD K32GetModuleFileNameExA(HANDLE hProcess, HMODULE hModule, '
                + 'LPSTR lpFilename, DWORD nSize)',
            handler: moduleText(false, false),
        },
        K32GetModuleFileNameExW: {
            sig: 'DWORD K32GetModuleFileNameExW(HANDLE hProcess, HMODULE hModule, '
                + 'LPSTR lpFilename, DWORD nSize)',
            handler: moduleText(true, false),
        },

        /**
         * DWORD K32GetModuleBaseNameA(HANDLE hProcess, HMODULE hModule,
         *     LPSTR lpBaseName, DWORD nSize) and the wide form: the file name
         *     of a module's path, without its directory.
         */
        K32GetModuleBaseNameA: {
            sig: 'DWORD K32GetModuleBaseNameA(HANDLE hProcess, HMODULE hModule, '
                + 'LPSTR lpBaseName, DWORD nSize)',
            handler: moduleText(false, true),
        },
        K32GetModuleBaseNameW: {
            sig: 'DWORD K32GetModuleBaseNameW(HANDLE hProcess, HMODULE hModule, '
                + 'LPSTR lpBaseName, DWORD nSize)',
            handler: moduleText(true, true),
        },

        K32GetMappedFileNameA: mappedFileName(false),
        K32GetMappedFileNameW: mappedFileName(true),

        GetModuleFileNameA: {
            sig: 'DWORD GetModuleFileNameA(HMODULE hModule, LPSTR lpFilename, DWORD nSize)',
            /** @param {number[]} args */
            handler: ([handle, buffer, size])=>moduleFileName(handle, buffer, size, false),
        },
    };
}

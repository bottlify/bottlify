/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Starting another program: CreateProcess, its older spelling WinExec, and the
 * pair a launcher uses to patch a child before letting it run.
 *
 * There is one address space and one machine here, so nothing below starts a
 * second machine. A call records what was asked for -- the image, the command
 * line, the bytes to write into the child -- and the caller that assembled the
 * process replaces this one with the child once the parent has nothing left to
 * do. From the guest's side the call simply succeeds and hands back handles,
 * which is what a launcher needs to get past the point where it currently
 * cannot start at all.
 *
 * Two details in here are not decoration and are the reason this is its own
 * file rather than three entries somewhere else:
 *
 * - **argv[0] is quoted** whenever we are the one composing the child's command
 *   line, and when the caller named the image with a space in it and no
 *   quotes, as CreateProcess quotes it. A child is handed a single string
 *   and its argv[0] ends at the first space, so an unquoted path with a
 *   space in it hands the tail of its own path to the program as an argument
 *   -- and a launcher that strips argv[0] to build its next command line then
 *   keeps that tail and re-appends it every time round, growing the line on
 *   each pass.
 * - **The image is found the way Windows finds it.** An unquoted command line
 *   is genuinely ambiguous, so each space-separated prefix is tried in turn;
 *   case is folded by the volume, which is what lets a launcher naming
 *   `game.exe` find an entry stored as `Game.exe`.
 */

import { SYSTEM_DIRECTORY, systemProgramAt } from '../programs/table.js';
import { STARTF_USESTDHANDLES, processInformationLayout, readStartupInfo,
    startupInfoExLayout } from './startup-info.js';
import { struct } from '../../../system/layout.js';
import { childThread } from './cross-process.js';
import { createProcessMemory } from './process-memory.js';
import { debuggeeFor } from './debug-events.js';
import { grantedAccess } from './access.js';
import { createProcessTarget, PROCESS_CREATE_PROCESS, PROCESS_QUERY_LIMITED_INFORMATION }
    from './process-target.js';
import { INTERACTIVE_SESSION } from './teb.js';
import { dropUnclaimed } from './pipes.js';
import { HANDLE_STDERR, HANDLE_STDIN, HANDLE_STDOUT } from './console.js';
import { wholeAddress } from '../common/pointers.js';

/** Codes this surface reports. */
const ERROR_SUCCESS = 0;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;
const ERROR_INVALID_HANDLE = 6;
const ERROR_ACCESS_DENIED = 5;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_DIRECTORY = 267;
/** A handle a child started with bInheritHandles takes. */
const HANDLE_FLAG_INHERIT = 0x1;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_BAD_LENGTH = 24;
const ERROR_NOT_SUPPORTED = 50;
const ERROR_GEN_FAILURE = 31;
const ERROR_OBJECT_NAME_EXISTS = 698;
/** QueryFullProcessImageName's one flag: the path in the object manager's terms. */
const PROCESS_NAME_NATIVE = 1;
/** CreateProcess's flag saying the environment block is UTF-16. */
const CREATE_UNICODE_ENVIRONMENT = 0x400;
/** The most of an environment block read: a block runs to two NULs well before. */
const ENVIRONMENT_LIMIT = 0x10000;

/**
 * Writes into this process's memory as WriteProcessMemory writes into its
 * own: through the protection of the pages, which it lifts for the write and
 * puts back -- a heap library patching the C runtime's malloc writes a jump
 * over code that is only executable. Only what lies in one mapped region is
 * written; anything else answers false and nothing.
 *
 * @param {{ find: (address: number) => { name: string, base: number, size: number,
 *     access: string } | undefined | null, protect: (name: string, access: string) => void,
 *     writeBytes: (address: number, bytes: Uint8Array) => void }} memory
 * @param {number} address
 * @param {Uint8Array | number} source  Host bytes or a source in the same process.
 * @param {number} [length] @param {import('../common/guest.js').Guest['copy']} [move]
 */
export function writeThroughProtection(memory, address, source, length = 0, move){
    const region = memory.find(address);
    const count = typeof source === 'number' ? length : source.length;
    if (!region || address + count > region.base + region.size
        || (typeof source === 'number' && !move))
    {
        return false;
    }
    const access = region.access;
    const lifted = access.includes('w') ? null : access.includes('x') ? 'rwx' : 'rw';
    if (lifted)
    {
        memory.protect(region.name, lifted);
    }
    try
    {
        if (typeof source === 'number')
        {
            move?.(address, source, count, true);
        }
        else
        {
            memory.writeBytes(address, source);
        }
    }
    finally
    {
        if (lifted)
        {
            memory.protect(region.name, access);
        }
    }
    return true;
}

/** A PROC_THREAD_ATTRIBUTE_LIST's header, and each attribute after it. */
const attributeListLayout = struct([['MASK', 'u32'], ['ROOM', 'u32'], ['COUNT', 'u32'],
    [null, 'u32'], ['UNKNOWN', 'ptr']]);
const attributeLayout = struct([['ATTRIBUTE', 'ptr'], ['LENGTH', 'ptr'], ['VALUE', 'ptr']]);

/**
 * Where the value of an attribute of the PROC_THREAD_ATTRIBUTE_LIST at `list` lies and its
 * bytes; null for no list, or one without it.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} list
 * @param {number} attribute @returns {{ at: number, length: number } | null}
 */
export function attributeValue(guest, list, attribute){
    const LIST = attributeListLayout.at(guest.pointerSize);
    const ENTRY = attributeLayout.at(guest.pointerSize);
    const used = list === 0 ? 0 : guest.u32(list + LIST.COUNT);
    for (let index = 0; index < used; index++)
    {
        const entry = list + LIST.SIZE + index * ENTRY.SIZE;
        if (guest.u32(entry + ENTRY.ATTRIBUTE) === attribute)
        {
            return { at: guest.ptr(entry + ENTRY.VALUE), length: guest.u32(entry + ENTRY.LENGTH) };
        }
    }
    return null;
}
/** The processors a thread is made on, a GROUP_AFFINITY. */
export const PROC_THREAD_ATTRIBUTE_GROUP_AFFINITY = 0x30003;
/** The attribute that names the process a child is made as a child of. */
const PROC_THREAD_ATTRIBUTE_PARENT_PROCESS = 0x20000;
/** The attribute that names the handles a child inherits, and none else. */
const PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x20002;
/** The jobs a child is made in besides those it inherits (Windows 10 on). */
const PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x2000d;
/** CreateProcess's flag: the STARTUPINFO is a STARTUPINFOEX, its attribute list behind it. */
const EXTENDED_STARTUPINFO_PRESENT = 0x80000;
/**
 * The attributes a list takes, each with whether its value may have a size: the
 * parent process and a pseudo-console are a handle, a handle or job list
 * whole handles, the ideal processor a PROCESSOR_NUMBER, group affinity a
 * GROUP_AFFINITY (its mask as wide as a pointer), a mitigation policy a DWORD
 * or a DWORD64, the machine type a USHORT.
 *
 * @type {Map<number, (size: number, width: number) => boolean>}
 */
const ATTRIBUTE_SIZES = new Map([
    [0x00020000, (size, width)=>size === width],
    [PROC_THREAD_ATTRIBUTE_HANDLE_LIST, (size, width)=>size % width === 0],
    [0x00030005, size=>size === 4],
    [PROC_THREAD_ATTRIBUTE_GROUP_AFFINITY, (size, width)=>size === width + 8],
    [0x00020007, size=>size === 4 || size === 8],
    [PROC_THREAD_ATTRIBUTE_JOB_LIST, (size, width)=>size % width === 0],
    [0x00020016, (size, width)=>size === width],
    [0x00020019, size=>size === 2],
]);

/** dwCreationFlags: a child that starts suspended. */
const CREATE_SUSPENDED = 0x00000004;
/** A child that asks to leave the jobs its parent is in, where they allow it. */
const CREATE_BREAKAWAY_FROM_JOB = 0x01000000;

/**
 * WinExec answers above 31 on success, and with an error code below it on
 * failure. 33 is what Windows returns and carries no other meaning.
 */
const WINEXEC_SUCCESS = 33;

/** A path argument is at most this long; longer is a pointer that is not one. */
/**
 * A path is read to its terminator, as Windows reads it: one cut at MAX_PATH
 * names another program or directory.
 */
const WHOLE_NAME = 32767;
/** And a command line, which Windows caps at the same place. */
const MAX_COMMAND_LINE = 32768;

/** @param {string} path */
const isQualified = path=>/^[A-Za-z]:[\\/]/.test(path) || /^[\\/]/.test(path);

/**
 * Where CreateProcess looks for a bare name after the program's own directory
 * and the current one, in its documented order: the system directory, the
 * 16-bit system directory, the Windows directory.
 */
const SYSTEM_SEARCH = [SYSTEM_DIRECTORY, 'C:\\WINDOWS\\system', 'C:\\WINDOWS'];

/** @param {string} path The directory part, separator included. */
const directoryOf = path=>path.slice(0, Math.max(
    path.lastIndexOf('\\'), path.lastIndexOf('/')) + 1);

/**
 * @typedef {Object} SpawnerHost
 * @property {any} kernel                        The kernel layer's API.
 * @property {() => any} [debugObject]  The calling thread's debug object, made if it has
 *           none: what a child started with DEBUG_PROCESS reports through.
 * @property {(path: string) => ({ exists: boolean, isDirectory: boolean } | null)} stat
 *           Whether a path names a file on the volume. Case is folded there.
 * @property {() => string} imagePath
 *           The running program, whose directory a bare name is looked for in.
 * @property {(path: string) => string} [resolve]
 *           Qualifies a path against the process's current directory, which is
 *           what makes the image a child is recorded with a full path. Without
 *           it the name the caller spelled travels on, and anything that reads a
 *           location off it -- the directory a child starts in, first of all --
 *           reads it against whoever happens to be running.
 * @property {(record: any) => void} [spawned]
 *           Told about every request as it is recorded, while the caller's
 *           stack is still standing. A replacement erases the logs of the run
 *           that asked for it, so this is where the evidence has to be taken.
 * @property {() => string} [currentDirectory]
 *           The process's current directory, which a system program it starts
 *           begins in.
 */

/**
 * @typedef {Object} Spawner
 * @property {(named: string, line: string, flags: number, directory?: string,
 *     handed?: Record<string, any>) => any} launch
 *           Records a child and opens the handles on it, or answers null when
 *           the image is not there. `named` is the image when the caller
 *           already knows it and '' when only the command line is there to find
 *           it in. `directory` is the one the caller asked the child to start
 *           in, '' for none.
 * @property {(name: string) => string | null} imageOf
 *           The image a name -- or a command line whose first token is one --
 *           points at, or null.
 */

/**
 * The error CreateProcess answers before it looks for any file, or 0 when the
 * names are well formed. An application name given as an empty string names
 * no path; with none given, the image is the command line's first token, and
 * a line that is empty or starts with a blank, or whose quoted name is empty
 * once its trailing spaces go, names none (Wine's kernel32 test_CommandLine
 * records what Windows answers to each).
 *
 * @param {string | null} named  lpApplicationName, null for NULL.
 * @param {string} line
 */
function createRefusal(named, line){
    if (named !== null)
    {
        return named === '' ? ERROR_PATH_NOT_FOUND : 0;
    }
    if (line === '' || line[0] === ' ' || line[0] === '\t')
    {
        return ERROR_INVALID_PARAMETER;
    }
    if (line[0] === '"')
    {
        const end = line.indexOf('"', 1);
        const name = line.slice(1, end < 0 ? line.length : end);
        return name.replace(/ +$/, '') === '' ? ERROR_INVALID_PARAMETER : 0;
    }
    return 0;
}

/**
 * Finding an image and recording a child for it, apart from the calls that
 * spell the request.
 *
 * kernel32's CreateProcess and WinExec are two spellings of one thing, and the
 * shell's launch is a third: all three resolve the image the same way and all
 * three hand the same record to whoever replaces this process. Which is why
 * this is here rather than inside the table below -- a shell that resolved a
 * file differently would start a different program than the one it named.
 *
 * @param {SpawnerHost} host
 * @returns {Spawner}
 */
export function createSpawner(host){
    const { kernel } = host;

    /** @param {string} path @returns {boolean} */
    const isFile = path=>{
        try
        {
            const entry = host.stat(path);
            return Boolean(entry?.exists) && !entry?.isDirectory;
        }
        catch (e){
            void e;
            return false;
        }
    };

    /**
     * The same path as a full one, or itself when there is nothing to qualify
     * it with -- no resolver, or a name the resolver refuses. A full one is
     * resolved too: the resolver answers where the process reaches it, a
     * 32-bit process's system folder SysWOW64 on a 64-bit Windows
     * (`wow64-files.js`), and the child is that image.
     *
     * @param {string} path
     * @returns {string}
     */
    const qualify = path=>{
        if (!host.resolve)
        {
            return path;
        }
        try
        {
            return host.resolve(path);
        }
        catch (e){
            void e;
            return path;
        }
    };

    /**
     * Whether a path is an image: a file on the volume, or one of the system
     * programs the engine provides (`programs/table.js`) where the volume has
     * none.
     *
     * @param {string} path
     */
    const isImage = path=>isFile(path) || systemProgramAt(path) !== null;

    /**
     * Where an image a program named actually lives, or null.
     *
     * A bare name is looked for beside the running program first, which is
     * where a launcher's companion executable lives and where Windows looks
     * before anything else; then in the current directory, and then in the
     * system directories and the Windows directory, as CreateProcess
     * documents. `.exe` is appended when the name carries no extension,
     * because CreateProcess does that too and a program that omits it is not
     * naming a different file.
     *
     * The PATH is not consulted: a program that relies on it is rare, and
     * what it holds is the machine's, not the program's.
     *
     * The answer is a full path. A bare name is found through the current
     * directory, and a child recorded as `setup.exe` is a child whose location
     * depends on whatever directory the next program happens to start in -- its
     * own, since that is read off the image path -- which is not where the file
     * is.
     *
     * @param {string} name
     * @returns {string | null}
     */
    const resolveImage = name=>{
        // Trailing spaces only: a name that begins with blanks names no file,
        // and CreateProcess looks for it as spelled (`createRefusal`).
        const wanted = name.replace(/ +$/, '');
        if (wanted === '')
        {
            return null;
        }
        const bare = !/[\\/]/.test(wanted);
        const bases = isQualified(wanted)
            ? [wanted]
            : [`${directoryOf(host.imagePath())}${wanted}`, wanted,
                ...bare ? SYSTEM_SEARCH.map(directory=>`${directory}\\${wanted}`) : []];
        const extensionless = !wanted.slice(directoryOf(wanted).length).includes('.');
        for (const base of bases)
        {
            for (const candidate of extensionless ? [base, `${base}.exe`] : [base])
            {
                if (isImage(candidate))
                {
                    return qualify(candidate);
                }
            }
        }
        return null;
    };

    /**
     * The image a command line names, when no application name was given.
     *
     * A quoted first token is the whole answer and needs no guessing. An
     * unquoted one is ambiguous -- `C:\Program Files\Setup.exe /S` could be
     * `C:\Program` with three arguments -- so each space-separated prefix is
     * tried in turn and the first that exists wins, which is the only reason an
     * unquoted path containing a space works at all.
     *
     * When the name that won has a space in it, the child's line is the
     * caller's with that name put in quotes, as CreateProcess itself does: the
     * child's C runtime ends argv[0] -- and starts WinMain's lpCmdLine -- at the
     * first unquoted space, so the caller's own spelling would hand the child
     * the tail of its own path as an argument.
     *
     * @param {string} line
     * @returns {{ path: string, line: string } | null}
     */
    const imageFromCommandLine = line=>{
        const trimmed = line.trim();
        if (trimmed.startsWith('"'))
        {
            const end = trimmed.indexOf('"', 1);
            const path = end < 0 ? null : resolveImage(trimmed.slice(1, end));
            return path === null ? null : { path, line };
        }
        const words = trimmed.split(' ');
        for (let count = 1; count <= words.length; count++)
        {
            if (words[count - 1].length === 0)
            {
                continue;
            }
            const name = words.slice(0, count).join(' ');
            const path = resolveImage(name);
            if (path)
            {
                return {
                    path,
                    line: name.includes(' ') ? `"${name}"${trimmed.slice(name.length)}` : line,
                };
            }
        }
        return null;
    };

    return {
        launch(named, line, flags, directory = '', handed = {}){
            const found = named === ''
                ? imageFromCommandLine(line)
                : { path: resolveImage(named), line };
            if (found === null || found.path === null)
            {
                return null;
            }
            const path = found.path;
            const childLine = found.line;
            const made = kernel.processes.create({
                imagePath: path,
                // The caller's own line when it gave one, because that is what the
                // child is entitled to see; ours only when it did not -- and then
                // quoted, for the reason in this file's header.
                commandLine: childLine.trim() === '' ? `"${path}"` : childLine,
                suspended: (flags & CREATE_SUSPENDED) !== 0,
            });
            // Every spelling of "start a program" hands both out: a parent
            // waits on the process and resumes, suspends or reads the thread,
            // which is the child's first, reached where the child runs.
            made.handle = kernel.handles.open('process', made);
            made.threadHandle = kernel.handles.open('process-thread',
                childThread(made, made.threadId));
            // A child its parent debugs reports to it (`debug-events.js`).
            made.debugged = debuggeeFor(flags, host.debugObject);
            // DEBUG_ONLY_THIS_PROCESS sets its NoDebugInherit, which only
            // ProcessDebugFlags tells, and which a detach leaves set.
            made.noDebugInherit = made.debugged?.onlyThis === true;
            // Whether it asked to break away from its parent's jobs.
            made.breakaway = (flags & CREATE_BREAKAWAY_FROM_JOB) !== 0;
            // A child starts where Windows starts it: in the directory asked
            // for, else in its parent's current one -- which is where the
            // paths on its command line, and the libraries it loads by bare
            // name, are found.
            made.startDirectory = directory.trim() !== '' ? qualify(directory.trim())
                : host.currentDirectory?.();
            // What the caller hands the child -- its STARTUPINFO, environment
            // and parent -- is on the record before anyone is told of it: the
            // child is built from it the moment it is.
            Object.assign(made, handed);
            host.spawned?.(made);
            return made;
        },

        imageOf: name=>resolveImage(name) ?? imageFromCommandLine(name)?.path ?? null,
    };
}

/**
 * @typedef {Object} SpawnHost
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {any} kernel                        The kernel layer's API.
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError
 * @property {(path: string) => ({ exists: boolean, isDirectory: boolean } | null)} stat
 *           Whether a path names a file on the volume. Case is folded there.
 * @property {(path: string) => string} [resolve]
 *           Qualifies a path against the process's current directory, for the
 *           spawner this builds when it was not handed one.
 * @property {() => string} imagePath
 *           The running program, whose directory a bare name is looked for in.
 * @property {(record: any) => void} [spawned]
 *           Told about every request as it is recorded, while the caller's
 *           stack is still standing. A replacement erases the logs of the run
 *           that asked for it, so this is where the evidence has to be taken.
 * @property {() => string} [currentDirectory]
 *           The process's current directory, for the spawner this builds.
 * @property {() => boolean} [breakawayRefused]  Whether a job this process is in
 *           keeps its children: CREATE_BREAKAWAY_FROM_JOB is then refused.
 * @property {(handles: number[]) => any[] | null} [jobsListed]  The jobs a
 *           PROC_THREAD_ATTRIBUTE_JOB_LIST names, null when one names none.
 * @property {Spawner} [spawner]
 *           The one every library in this process launches through, when the
 *           caller assembled it. Built here otherwise, from the same fields.
 * @property {number} [processId]  The running program's own identifier.
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {(path: string) => string | null} [nativePath]  A path as the object
 *           manager names it, `\\Device\\HarddiskVolume1\\...`; null where it has no
 *           drive.
 * @property {() => import('./startup-info.js').StartupRecord | null} [startup]
 *           This process's own, whose desktop a child named none of inherits.
 * @property {import('./cross-process.js').AskHost['askChild']} [askChild]
 *           A call made in a child where it runs; absent, no child is reached.
 * @property {() => any} [currentThread]
 * @property {(thread: any, code: number) => void} [setLastErrorFor]
 * @property {(only: number[] | null) => { handle: number, type: string, object: any }[]}
 *     [inheritedHandles]  The handles a child started with bInheritHandles takes:
 *     every inheritable one, or of those the ones a handle list names.
 * @property {(which: number) => number} [standardHandle]  What this process's
 *     GetStdHandle answers for STD_INPUT_HANDLE, STD_OUTPUT_HANDLE or STD_ERROR_HANDLE.
 * @property {(handles: number[]) => { handle: number, type: string, object: any,
 *     consoleOnly?: boolean }[]}
 *     [duplicates]  Of these handles, the open files and pipe ends a child is handed
 *     duplicates of whether inheritable or not, each with the flags it has here.
 * @property {() => Record<string, string>} [environment]
 *           This process's variables as they are now, which a child given no
 *           block inherits.
 * @property {(address: number, source: number, length: number) => boolean} [patchMemory]
 *           Writes into this process through the pages' protection
 *           (`writeThroughProtection`); false when not all of it is mapped.
 * @property {import('./process-memory.js').PageState} [pageState]  VirtualQuery's
 *           answer for a page, which a copy between processes goes through.
 */

/**
 * @param {SpawnHost} host
 */
export function createSpawnFunctions(host){
    const { guest } = host;
    const { kernel } = host;
    const record = (host.spawner ?? createSpawner(host)).launch;
    const width = guest.pointerSize;
    const STARTUP = startupInfoExLayout.at(width);
    const INFORMATION = processInformationLayout.at(width);
    const LIST = attributeListLayout.at(width);
    const ENTRY = attributeLayout.at(width);

    /** The process a handle names, if it carries the right asked. */
    const processTarget = createProcessTarget({ kernel,
        processId: ()=>(host.processId ?? 0x1000) >>> 0 });

    /** Reading and writing a process's memory, this one or a child's. */
    const processMemory = createProcessMemory({
        guest,
        pointerSize: width,
        ...host.patchMemory ? { patchMemory: host.patchMemory } : {},
        // Without VirtualQuery's answers every mapped page is taken as
        // writable: a read of one that is not there still finds that out.
        pageState: host.pageState ?? ((address, until, into)=>{
            into.set([0x1000, 0x04, until]);
        }),
        processTarget,
        setLastError: host.setLastError,
        callerThread: host.callerThread,
        answering: host.answering,
        ...host.askChild ? { askChild: host.askChild } : {},
        ...host.currentThread ? { currentThread: host.currentThread } : {},
        ...host.setLastErrorFor ? { setLastErrorFor: host.setLastErrorFor } : {},
    });

    /**
     * An environment block as variables: NAME=VALUE entries, each ended by a
     * NUL and the block by another, ANSI unless CREATE_UNICODE_ENVIRONMENT
     * says UTF-16 -- whichever CreateProcess was called. A name may begin
     * with '=', as the per-drive directories' do; the value starts at the
     * first '=' after it.
     *
     * @param {number} address @param {boolean} wide
     * @returns {Record<string, string>}
     */
    const environmentBlock = (address, wide)=>{
        const unit = wide ? 2 : 1;
        /** @type {Record<string, string>} */
        const variables = {};
        const end = address + ENVIRONMENT_LIMIT;
        for (let at = address; at < end;)
        {
            const entry = guest.text(at, wide, end - at);
            at += (entry.length + 1) * unit;
            if (entry === '' || at > end)
            {
                break;
            }
            const cut = entry.indexOf('=', 1);
            if (cut > 0)
            {
                variables[entry.slice(0, cut)] = entry.slice(cut + 1);
            }
        }
        return variables;
    };

    /**
     * The image a process handle names, this process's or a child's, for either
     * query right; null with the last error set.
     *
     * @param {number} handle @returns {string | null}
     */
    const imagePathOf = handle=>{
        const target = processTarget(handle, PROCESS_QUERY_LIMITED_INFORMATION);
        if ('error' in target)
        {
            host.setLastError(target.error);
            return null;
        }
        return 'here' in target ? host.imagePath() : target.child.imagePath;
    };

    /**
     * GetProcessImageFileName in either width.
     *
     * @param {boolean} wide
     */
    const imageFileName = wide=>({
        sig: 'DWORD K32GetProcessImageFileName(HANDLE hProcess, LPSTR/LPWSTR lpImageFileName, '
            + 'DWORD nSize)',
        /** @param {number[]} args */
        handler: ([handle, buffer, size])=>{
            const named = imagePathOf(handle);
            if (named === null)
            {
                return 0;
            }
            const path = host.nativePath?.(named) ?? null;
            if (path === null)
            {
                host.divergence?.('GetProcessImageFileName', 'the native path is not answered');
                host.setLastError(ERROR_NOT_SUPPORTED);
                return 0;
            }
            if ((size >>> 0) < path.length + 1)
            {
                host.setLastError(ERROR_INSUFFICIENT_BUFFER);
                return 0;
            }
            guest.setText(wholeAddress(buffer), path, wide);
            return path.length;
        },
    });

    /**
     * QueryFullProcessImageName in either width. The size is the room in
     * characters going in and the length without its terminator coming out;
     * a buffer too small for the path and its terminator leaves both the
     * buffer and the size as they were (Wine's test_QueryFullProcessImageName).
     * The native form names the volume as the object manager does, as the
     * drives say; without them it is refused, and said so.
     *
     * @param {boolean} wide
     */
    const queryImageName = wide=>({
        sig: 'BOOL QueryFullProcessImageName(HANDLE hProcess, DWORD dwFlags, '
            + 'LPSTR/LPWSTR lpExeName, PDWORD lpdwSize)',
        /** @param {number[]} args */
        handler: ([handle, flags, buffer, size])=>{
            const named = imagePathOf(handle);
            if (named === null)
            {
                return 0;
            }
            if ((flags >>> 0) & ~PROCESS_NAME_NATIVE)
            {
                host.setLastError(ERROR_INVALID_PARAMETER);
                return 0;
            }
            const native = (flags >>> 0) === PROCESS_NAME_NATIVE;
            const path = native ? host.nativePath?.(named) ?? null : named;
            if (path === null)
            {
                host.divergence?.('QueryFullProcessImageName', 'the native path is not answered');
                host.setLastError(ERROR_NOT_SUPPORTED);
                return 0;
            }
            const room = guest.u32(wholeAddress(size));
            if (room < path.length + 1)
            {
                host.setLastError(ERROR_INSUFFICIENT_BUFFER);
                return 0;
            }
            if ((buffer >>> 0) === 0)
            {
                host.setLastError(ERROR_INVALID_PARAMETER);
                return 0;
            }
            guest.setText(wholeAddress(buffer), path, wide);
            guest.set32(wholeAddress(size), path.length);
            return 1;
        },
    });

    /** GetStdHandle's numbers for the three standard handles. */
    const STANDARD_HANDLES = { input: -10, output: -11, error: -12 };
    /** A child handed no standard handles: NULL in each. */
    const NO_STANDARD = { input: 0, output: 0, error: 0 };
    /** CreateProcess's flag for a console child that has no console. */
    const DETACHED_PROCESS = 0x00000008;
    /** The console's own standard handles, which a child with no console has none of. */
    /** @param {number} handle */
    const isConsole = handle=>handle === HANDLE_STDIN || handle === HANDLE_STDOUT
        || handle === HANDLE_STDERR;
    /**
     * The standard handles a child starts with, as Windows hands them. With
     * STARTF_USESTDHANDLES, the values the STARTUPINFO names, copied as they
     * are when the child inherits handles (one it does not hold names
     * nothing there) and NULL when it inherits none. Without it, this
     * process's own (GetStdHandle) copied for a child that inherits; for one
     * that inherits nothing, duplicates of them made for it (`consoleOnly`),
     * which it takes as its own only if it is a console program
     * (`consoleHandles`, decided by its image's subsystem where it starts).
     *
     * A child started DETACHED_PROCESS has no console, so none of the
     * console's handles: NULL in their place.
     *
     * @param {number} startup @param {boolean} inherit @param {number} flags
     * @returns {{ standardHandles?: { input?: number, output?: number, error?: number },
     *     consoleHandles?: { input?: number, output?: number, error?: number },
     *     duplicates: { handle: number, type: string, object: any }[] }}
     */
    const standardOf = (startup, inherit, flags)=>{
        const chosen = standardChosen(startup, inherit);
        if ((flags & DETACHED_PROCESS) === 0)
        {
            return chosen;
        }
        /** @param {Record<string, number> | undefined} named */
        const consoleless = named=>named && Object.fromEntries(Object.entries(named)
            .map(([which, handle])=>[which, isConsole(handle) ? 0 : handle]));
        return { ...chosen, standardHandles: consoleless(chosen.standardHandles),
            consoleHandles: consoleless(chosen.consoleHandles) };
    };
    /**
     * @param {number} startup @param {boolean} inherit
     * @returns {{ standardHandles?: { input?: number, output?: number, error?: number },
     *     consoleHandles?: { input?: number, output?: number, error?: number },
     *     duplicates: { handle: number, type: string, object: any }[] }}
     */
    const standardChosen = (startup, inherit)=>{
        const info = startup === 0 ? null : readStartupInfo(guest, startup, ()=>'', null);
        if (info !== null && (info.flags & STARTF_USESTDHANDLES) !== 0)
        {
            if (!inherit)
            {
                return { standardHandles: NO_STANDARD, duplicates: [] };
            }
            return { duplicates: [], standardHandles: { input: info.stdInput,
                output: info.stdOutput, error: info.stdError } };
        }
        if (!host.standardHandle)
        {
            return { duplicates: [] };
        }
        const own = /** @type {(which: number) => number} */ (host.standardHandle);
        const values = { input: own(STANDARD_HANDLES.input) >>> 0,
            output: own(STANDARD_HANDLES.output) >>> 0, error: own(STANDARD_HANDLES.error) >>> 0 };
        if (inherit)
        {
            return { standardHandles: values, duplicates: [] };
        }
        const asked = [values.input];
        if (values.output !== values.input)
        {
            asked.push(values.output);
        }
        if (!asked.includes(values.error))
        {
            asked.push(values.error);
        }
        const duplicates = host.duplicates?.(asked) ?? [];
        for (const one of duplicates)
        {
            one.consoleOnly = true;
        }
        // A console handle or one actually duplicated. Others are NULL.
        /** @param {number} handle */
        const kept = handle=>{
            if (isConsole(handle))
            {
                return handle;
            }
            for (const one of duplicates)
            {
                if (one.handle === handle)
                {
                    return handle;
                }
            }
            return 0;
        };
        const consoleHandles = { input: kept(values.input), output: kept(values.output),
            error: kept(values.error) };
        return { consoleHandles, duplicates };
    };

    /**
     * The handles a STARTUPINFOEX's PROC_THREAD_ATTRIBUTE_HANDLE_LIST names,
     * or null where none does: then every inheritable handle is inherited.
     *
     * @param {number} startup @param {number} flags
     * @returns {number[] | null}
     */
    const handleList = (startup, flags)=>attributeHandles(startup, flags,
        PROC_THREAD_ATTRIBUTE_HANDLE_LIST);

    /**
     * The handles a STARTUPINFOEX's attribute list gives an attribute of
     * handles (a parent, a handle list, a job list), null where it names none.
     *
     * @param {number} startup @param {number} flags @param {number} attribute
     * @returns {number[] | null}
     */
    const attributeHandles = (startup, flags, attribute)=>{
        if (startup === 0 || (flags & EXTENDED_STARTUPINFO_PRESENT) === 0)
        {
            return null;
        }
        const value = attributeValue(guest, guest.ptr(startup + STARTUP.ATTRIBUTES), attribute);
        if (value === null)
        {
            return null;
        }
        const handles = [];
        for (let at = 0; at + width <= value.length; at += width)
        {
            handles.push(guest.u32(value.at + at));
        }
        return handles;
    };

    /**
     * Whether a path names a directory: a relative one from the current
     * directory, as CreateProcess's lpCurrentDirectory is read.
     *
     * @param {string} path
     */
    const isDirectory = path=>{
        const full = /^[a-z]:\\|^\\\\/i.test(path) ? path
            : `${(host.currentDirectory?.() ?? 'C:\\').replace(/\\$/, '')}\\${path}`;
        try
        {
            return host.stat?.(full)?.isDirectory === true;
        }
        catch (e){
            void e;
            return false;
        }
    };

    /**
     * @param {string | null} named  null where no application name was given.
     * @param {string} line
     * @param {number} flags @param {number} information @param {number} [startup]
     * @param {string} [directory]
     * @param {boolean} [wide]  CreateProcessW's, whose STARTUPINFO's strings are wide.
     * @param {number} [environment]  lpEnvironment.
     * @param {boolean} [inherit]  bInheritHandles.
     */
    const create = (named, line, flags, information, startup = 0, directory = '', wide = false,
        environment = 0, inherit = false)=>
    {
        // Cleared first: a call that fails leaves no handle or id in it.
        if ((information >>> 0) !== 0)
        {
            guest.fill(wholeAddress(information), 0, INFORMATION.SIZE);
        }
        const refused = createRefusal(named, line);
        if (refused !== 0)
        {
            host.setLastError(refused);
            return 0;
        }
        // A directory to start in that is not one is refused before anything
        // is made, as Windows refuses it.
        if (directory.trim() !== '' && !isDirectory(directory.trim()))
        {
            host.setLastError(ERROR_DIRECTORY);
            return 0;
        }
        // A child may break away only from jobs that let it.
        if ((flags & CREATE_BREAKAWAY_FROM_JOB) !== 0 && host.breakawayRefused?.())
        {
            host.setLastError(ERROR_ACCESS_DENIED);
            return 0;
        }
        // The jobs it is to be made in: each must be a job (ERROR_INVALID_HANDLE).
        const listedHandles = attributeHandles(wholeAddress(startup), flags,
            PROC_THREAD_ATTRIBUTE_JOB_LIST);
        const jobList = listedHandles ? host.jobsListed?.(listedHandles) ?? null : [];
        if (jobList === null)
        {
            host.setLastError(ERROR_INVALID_HANDLE);
            return 0;
        }
        // The parent its list names in this process's place: a process handle
        // with PROCESS_CREATE_PROCESS.
        const parentNamed = attributeHandles(wholeAddress(startup), flags,
            PROC_THREAD_ATTRIBUTE_PARENT_PROCESS);
        const parent = parentNamed ? processTarget(parentNamed[0] ?? 0, PROCESS_CREATE_PROCESS)
            : null;
        if (parent && 'error' in parent)
        {
            host.setLastError(parent.error);
            return 0;
        }
        const otherParent = parent && 'child' in parent ? parent.child : null;
        if (otherParent && inherit)
        {
            host.divergence?.('CreateProcess',
                'a child of another process than its creator inherits none of its handles');
        }
        const standard = standardOf(wholeAddress(startup), inherit, flags >>> 0);
        // Console duplicates are only handed on when inheritance is off.
        const inheritedHandles = otherParent && inherit ? [] : inherit && host.inheritedHandles
            ? host.inheritedHandles(handleList(wholeAddress(startup), flags)) : standard.duplicates;
        const made = record(named ?? '', line, flags, directory, {
            ...standard.standardHandles ? { standardHandles: standard.standardHandles } : {},
            ...standard.consoleHandles ? { consoleHandles: standard.consoleHandles } : {},
            // What the child's GetStartupInfo answers: values, since the child
            // may be built on another thread from what crosses to it.
            startup: wholeAddress(startup) === 0 ? null : readStartupInfo(
                guest, wholeAddress(startup),
                address=>(wide ? guest.wstr(address, WHOLE_NAME * 2)
                    : guest.cstr(address, WHOLE_NAME)),
                host.startup?.()?.desktop ?? null),
            // Its parent, which its own snapshot names.
            parentId: (otherParent ? otherParent.id : host.processId ?? 0) >>> 0,
            // The block asked for, or this process's variables as they are now.
            environment: (environment >>> 0) === 0 ? host.environment?.() ?? null
                : environmentBlock(environment >>> 0, (flags & CREATE_UNICODE_ENVIRONMENT) !== 0),
            // The handles it inherits, under the numbers this process has
            // them by, and the duplicates of its standard handles a console
            // child takes; a child in a worker of its own takes its open
            // files of them as values (system/inherited-files.js).
            inheritedHandles,
            jobList,
        });
        if (!made || made.completed)
        {
            // A child that never runs takes nothing it was handed.
            dropUnclaimed(inheritedHandles);
        }
        if (!made)
        {
            host.setLastError(ERROR_FILE_NOT_FOUND);
            return 0;
        }
        // A job of its list in another hierarchy refused it: it never was.
        if (made.refused)
        {
            kernel.handles.close(made.handle);
            kernel.handles.close(made.threadHandle);
            kernel.processes.finish(made, 0);
            host.setLastError(made.refused);
            return 0;
        }
        if ((information >>> 0) !== 0)
        {
            guest.setPtr(wholeAddress(information) + INFORMATION.PROCESS, made.handle);
            guest.setPtr(wholeAddress(information) + INFORMATION.THREAD, made.threadHandle);
            guest.set32(wholeAddress(information) + INFORMATION.PROCESS_ID, made.id);
            guest.set32(wholeAddress(information) + INFORMATION.THREAD_ID, made.threadId);
        }
        host.setLastError(ERROR_SUCCESS);
        return 1;
    };

    return {
        /**
         * The handles are real and the ids are the child's; what does not exist
         * yet is the child itself. A STARTUPINFO's output and error files are the
         * child's own; other inherited handles and a chosen environment are
         * accepted and not acted on -- the child runs in this machine's own
         * volume and environment, which is the same one the parent had. A
         * chosen current directory is where a system program starts
         * (`createSpawner`); any other child starts in its own directory.
         */
        CreateProcessA: {
            sig: 'BOOL CreateProcessA(LPCSTR lpApplicationName, LPSTR lpCommandLine, '
                + 'LPSECURITY_ATTRIBUTES, LPSECURITY_ATTRIBUTES, BOOL bInheritHandles, '
                + 'DWORD dwCreationFlags, LPVOID lpEnvironment, LPCSTR lpCurrentDirectory, '
                + 'LPSTARTUPINFOA lpStartupInfo, LPPROCESS_INFORMATION lpProcessInformation)',
            /** @param {number[]} args */
            handler: ([application, commandLine, , , inherit, flags, environment, directory,
                startup, information])=>create(
                wholeAddress(application) === 0 ? null : guest.cstr(wholeAddress(application),
                    WHOLE_NAME),
                wholeAddress(commandLine) === 0
                    ? ''
                    : guest.cstr(wholeAddress(commandLine), MAX_COMMAND_LINE),
                flags >>> 0, information, startup,
                wholeAddress(directory) === 0 ? '' : guest.cstr(wholeAddress(directory),
                    WHOLE_NAME),
                false, environment, inherit !== 0),
        },

        /** The same call, read as wide strings. */
        CreateProcessW: {
            sig: 'BOOL CreateProcessW(LPCSTR lpApplicationName, LPSTR lpCommandLine, '
                + 'LPSECURITY_ATTRIBUTES, LPSECURITY_ATTRIBUTES, BOOL bInheritHandles, '
                + 'DWORD dwCreationFlags, LPVOID lpEnvironment, LPCSTR lpCurrentDirectory, '
                + 'LPSTARTUPINFOA lpStartupInfo, LPPROCESS_INFORMATION lpProcessInformation)',
            /** @param {number[]} args */
            handler: ([application, commandLine, , , inherit, flags, environment, directory,
                startup, information])=>create(
                (application >>> 0) === 0 ? null
                    : guest.wstr(wholeAddress(application), WHOLE_NAME * 2),
                (commandLine >>> 0) === 0
                    ? ''
                    : guest.wstr(wholeAddress(commandLine), MAX_COMMAND_LINE * 2),
                flags >>> 0, information, startup,
                (directory >>> 0) === 0 ? '' : guest.wstr(wholeAddress(directory),
                    WHOLE_NAME * 2),
                true, environment, inherit !== 0),
        },

        /**
         * The processes there are: the running program, and the children it
         * asked for. The handle is granted the rights asked for -- there is one
         * user, so nothing asked for is refused -- and an identifier that names
         * nothing is the documented invalid parameter.
         * The program's own process comes back as the pseudo-handle every
         * other call here already understands as "this process".
         */
        OpenProcess: {
            sig: 'HANDLE OpenProcess(DWORD dwDesiredAccess, BOOL bInheritHandle, '
                + 'DWORD dwProcessId)',
            /** @param {number[]} args */
            handler: ([desired, inherit, id])=>{
                const wanted = id >>> 0;
                // The handle carries the rights asked for, which the memory and
                // thread calls through it check (`process-target.js`).
                const access = grantedAccess('process', desired);
                if ('error' in access)
                {
                    host.setLastError(access.error);
                    return 0;
                }
                /** A handle onto it, inheritable where bInheritHandle asked. @param {any} process */
                const kept = process=>kernel.handles.open('process', process, access.granted,
                    inherit !== 0 ? HANDLE_FLAG_INHERIT : 0);
                // The same default GetCurrentProcessId falls back to.
                if (wanted === ((host.processId ?? 0x1000) >>> 0))
                {
                    // A real handle, never the pseudo-handle: a browser opens
                    // itself to hand the handle to a child it starts, and in
                    // the child (HANDLE)-1 would be the child. The record its
                    // parent holds is the one every process waits on; a
                    // process nobody started has none, and its own handle is
                    // the pseudo-handle's object.
                    const self = kernel.processes.find(wanted)
                        ?? { kind: 'process', current: true, imagePath: host.imagePath?.() ?? '' };
                    return kept(self);
                }
                // A child, or any process of the run on this thread: a crash
                // reporter opens the client that asked it for a dump.
                const child = kernel.processes.find(wanted);
                if (!child)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                return kept(child);
            },
        },

        /**
         * The list's header -- mask, room, count, a word of padding never
         * written, a word kept zero -- then twelve bytes an attribute: its
         * number, its size and where its value is. With too little room, or
         * no list, the size it needs.
         */
        InitializeProcThreadAttributeList: {
            sig: 'BOOL InitializeProcThreadAttributeList(LPPROC_THREAD_ATTRIBUTE_LIST, '
                + 'DWORD dwAttributeCount, DWORD dwFlags, PSIZE_T lpSize)',
            /** @param {number[]} args */
            handler: ([list, count, flags, size])=>{
                if ((flags >>> 0) !== 0 || wholeAddress(size) === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const needed = LIST.SIZE + (count >>> 0) * ENTRY.SIZE;
                const room = guest.ptr(wholeAddress(size));
                guest.setPtr(wholeAddress(size), needed);
                if (wholeAddress(list) === 0 || room < needed)
                {
                    host.setLastError(ERROR_INSUFFICIENT_BUFFER);
                    return 0;
                }
                guest.set32(wholeAddress(list) + LIST.MASK, 0);
                guest.set32(wholeAddress(list) + LIST.ROOM, count >>> 0);
                guest.set32(wholeAddress(list) + LIST.COUNT, 0);
                guest.setPtr(wholeAddress(list) + LIST.UNKNOWN, 0);
                return 1;
            },
        },

        /**
         * An attribute of a kind Windows takes, of the size that kind has,
         * added once to a list with room left; CreateProcess reads none of
         * them here.
         */
        UpdateProcThreadAttribute: {
            sig: 'BOOL UpdateProcThreadAttribute(LPPROC_THREAD_ATTRIBUTE_LIST, DWORD dwFlags, '
                + 'DWORD_PTR Attribute, PVOID lpValue, SIZE_T cbSize, PVOID, PSIZE_T)',
            /** @param {number[]} args */
            handler: ([list, , attribute, value, size])=>{
                const wanted = wholeAddress(attribute);
                const length = size >>> 0;
                const fits = ATTRIBUTE_SIZES.get(wanted);
                if (!fits)
                {
                    host.setLastError(ERROR_NOT_SUPPORTED);
                    return 0;
                }
                if (!fits(length, width))
                {
                    host.setLastError(ERROR_BAD_LENGTH);
                    return 0;
                }
                const at = wholeAddress(list);
                const mask = guest.u32(at + LIST.MASK);
                const bit = (1 << (wanted & 0xffff)) >>> 0;
                if ((mask & bit) !== 0)
                {
                    host.setLastError(ERROR_OBJECT_NAME_EXISTS);
                    return 0;
                }
                const count = guest.u32(at + LIST.COUNT);
                if (count >= guest.u32(at + LIST.ROOM))
                {
                    host.setLastError(ERROR_GEN_FAILURE);
                    return 0;
                }
                const entry = at + LIST.SIZE + count * ENTRY.SIZE;
                guest.setPtr(entry + ENTRY.ATTRIBUTE, wanted);
                guest.setPtr(entry + ENTRY.LENGTH, length);
                guest.setPtr(entry + ENTRY.VALUE, wholeAddress(value));
                guest.set32(at + LIST.COUNT, count + 1);
                guest.set32(at + LIST.MASK, (mask | bit) >>> 0);
                return 1;
            },
        },

        /** Nothing is held. */
        DeleteProcThreadAttributeList: {
            sig: 'VOID DeleteProcThreadAttributeList(LPPROC_THREAD_ATTRIBUTE_LIST)',
            handler: ()=>0,
        },

        /**
         * Every process here is the interactive user's, in session one -- the
         * one WTSGetActiveConsoleSessionId names -- and an id that is no
         * process is refused.
         */
        ProcessIdToSessionId: {
            sig: 'BOOL ProcessIdToSessionId(DWORD dwProcessId, DWORD *pSessionId)',
            /** @param {number[]} args */
            handler: ([id, out])=>{
                const wanted = id >>> 0;
                const known = wanted === ((host.processId ?? 0x1000) >>> 0)
                    || hasChildProcess(kernel, wanted);
                if (!known || wholeAddress(out) === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                guest.set32(wholeAddress(out), INTERACTIVE_SESSION);
                return 1;
            },
        },

        /** The interactive session. */
        WTSGetActiveConsoleSessionId: {
            sig: 'DWORD WTSGetActiveConsoleSessionId(void)',
            handler: ()=>INTERACTIVE_SESSION,
        },

        /**
         * The 16-bit spelling, and still what a self-extracting installer stub
         * uses to start the installer it just unpacked. It hands back no handle
         * and does not wait, so there is nothing for the caller to do afterwards
         * but exit -- which is exactly the sequence a replacement serves.
         *
         * uCmdShow is ignored: how a window is first shown is the child's own
         * business once it creates one.
         */
        WinExec: {
            sig: 'UINT WinExec(LPCSTR lpCmdLine, UINT uCmdShow)',
            /** @param {number[]} args */
            handler: ([commandLine])=>{
                const line = wholeAddress(commandLine) === 0
                    ? ''
                    : guest.cstr(wholeAddress(commandLine), MAX_COMMAND_LINE);
                if (!record('', line, 0))
                {
                    host.setLastError(ERROR_FILE_NOT_FOUND);
                    return ERROR_FILE_NOT_FOUND;
                }
                host.setLastError(ERROR_SUCCESS);
                return WINEXEC_SUCCESS;
            },
        },

        ...processMemory,

        QueryFullProcessImageNameA: queryImageName(false),
        QueryFullProcessImageNameW: queryImageName(true),

        /**
         * psapi's: the image's path in the object manager's terms
         * (`\Device\HarddiskVolumeN\...`), the characters written without the
         * terminator; a buffer too small for both is refused with
         * ERROR_INSUFFICIENT_BUFFER (Wine's psapi test_GetProcessImageFileName).
         */
        K32GetProcessImageFileNameA: imageFileName(false),
        K32GetProcessImageFileNameW: imageFileName(true),
    };
}

/**
 * These queries see the local children only. processes.find also opens
 * records from the directory of other machines.
 *
 * @param {any} kernel @param {number} id
 */
export function hasChildProcess(kernel, id){
    for (const child of kernel.processes.all('walk'))
    {
        if (child.id === id)
        {
            return true;
        }
    }
    return false;
}

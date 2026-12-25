/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The native calls over processes, threads and a module's messages: what
 * kernel32's OpenProcess, ResumeThread, FindResource and CreateProcess do,
 * answered as statuses.
 *
 * Each is the kernel32 call it underlies on Windows, made the other way
 * round: one handle table and one set of processes, so a handle opened here
 * is one CloseHandle closes and a child made here is the child CreateProcess
 * would have made. A kernel32 call leaves a last error where a native one
 * leaves none, so the thread's last error is put back as it was.
 *
 * The process parameters are the block a new process starts with: built
 * here as the system builds it, in the process heap, its strings after the
 * fixed part and -- as RtlCreateProcessParameters hands it back -- their
 * pointers as offsets from the block's start.
 */

import { STATUS } from './status.js';
import { SKIP_THREAD_ATTACH, blockLayouts } from '../kernel32/teb.js';
import { countedString } from './strings.js';
import { sectionImage } from '../kernel32/section-information.js';
import { threadBasic } from '../kernel32/thread-info.js';
import { processInformationLayout, startupInfoLayout } from '../kernel32/startup-info.js';
import { struct } from '../../../system/layout.js';
import { bufferPort } from '../../../system/port.js';
import { wholeAddress } from '../common/pointers.js';
import { utf16, utf16z } from '../common/utf16.js';

/** RT_MESSAGETABLE's resource name: a module has one table, and it is number one. */
const MESSAGE_TABLE_NAME = 1;

/** RTL_USER_PROCESS_PARAMETERS as Windows 7 has it, the fields these calls use named. */
const processParameters = struct([['MaximumLength', 'u32'], ['Length', 'u32'],
    ['Flags', 'u32'], ['DebugFlags', 'u32'], ['Console', 'ptr'], ['ConsoleFlags', 'u32'],
    ['Standard', 'ptr', 3], ['CurrentDirectory', countedString], ['DirectoryHandle', 'ptr'],
    ['DllPath', countedString], ['ImagePathName', countedString],
    ['CommandLine', countedString], ['Environment', 'ptr'], ['Window', 'u32', 9],
    ['WindowTitle', countedString], ['DesktopInfo', countedString],
    ['ShellInfo', countedString], ['RuntimeData', countedString],
    // CurrentDirectores: 32 of a flag, a length, a time and a STRING.
    ['Drives', struct([[null, 'u32', 2], [null, countedString]]), 32],
    ['EnvironmentSize', 'ptr'], ['EnvironmentVersion', 'ptr']]);

/** The block's pointers are pointers, not offsets from its start. */
const PROCESS_PARAMS_FLAG_NORMALIZED = 0x1;

/** The most an environment block is read for, in UTF-16 units. */
const ENVIRONMENT_LIMIT = 0x100000;

/** The room a current directory is given, whatever its length: MAX_PATH characters. */
const CURRENT_DIRECTORY_ROOM = 260 * 2;

/** RTL_USER_PROCESS_INFORMATION: its size, the two handles, the client id, the image's. */
const processInformation = struct([['Size', 'u32'], ['ProcessHandle', 'ptr'],
    ['ThreadHandle', 'ptr'], ['UniqueProcess', 'ptr'], ['UniqueThread', 'ptr'],
    ['Image', sectionImage]]);

/**
 * A child made, or the status that refused it.
 *
 * @typedef {{ process: number, thread: number, processId: number, threadId: number }
 *     | { status: number }} Spawned
 */

/** PS_ATTRIBUTE_LIST: TotalLength, a size, then PS_ATTRIBUTEs. */
const psAttribute = struct([['ATTRIBUTE', 'ptr'], ['LENGTH', 'ptr'], ['VALUE', 'ptr'],
    ['RETURNED', 'ptr']]);
/** The attributes read: the image's name, by pointer; where the client id goes. */
const PS_ATTRIBUTE_IMAGE_NAME = 0x20005;
const PS_ATTRIBUTE_CLIENT_ID = 0x10003;
/** PS_CREATE_INFO's State, after a size, that says the process was made. */
const PS_CREATE_SUCCESS = 6;
/** NtCreateUserProcess's flags this reads. */
const PROCESS_CREATE_FLAGS_INHERIT_HANDLES = 0x4;
const THREAD_CREATE_FLAGS_CREATE_SUSPENDED = 0x1;
const THREAD_CREATE_FLAGS_HIDE_FROM_DEBUGGER = 0x4;

/** GetCurrentProcess's and GetCurrentThread's pseudo-handles; OpenThread's rights. */
const CURRENT_PROCESS = 0xffffffff;
const CURRENT_THREAD = 0xfffffffe;
const THREAD_TERMINATE = 0x1;
/** OBJ_INHERIT in a handle's attributes: the handle a child would inherit. */
const OBJ_INHERIT = 0x2;
const THREAD_SUSPEND_RESUME = 0x2;

/** NtCreateThreadEx's flags this honours, and the ones it does not. */
const THREAD_CREATE_FLAGS_SKIP_THREAD_ATTACH = 0x2;
const THREAD_CREATE_FLAGS_SKIP_LOADER_INIT = 0x20;
const THREAD_CREATE_FLAGS_BYPASS_PROCESS_FREEZE = 0x40;
/** CreateThread's: the size given is the stack's reserve. */
const STACK_SIZE_PARAM_IS_A_RESERVATION = 0x10000;
/** THREADINFOCLASS ThreadHideFromDebugger. */
const THREAD_HIDE_FROM_DEBUGGER = 17;
/** ThreadBasicInformation. */
const THREAD_BASIC_INFORMATION = 0;
/** The pseudo-handle for the calling process. */
const OWN_PROCESS = 0xffffffff;

/** CreateProcess's flags: the first thread waits, the environment is wide. */
const CREATE_SUSPENDED = 0x4;
const CREATE_UNICODE_ENVIRONMENT = 0x400;

/**
 * The kernel32 failures CreateProcess, FindResource and the thread calls
 * leave, and the statuses they are made from.
 */
const ERROR_TO_STATUS = new Map([
    [2, STATUS.OBJECT_NAME_NOT_FOUND],
    [5, STATUS.ACCESS_DENIED],
    [6, STATUS.INVALID_HANDLE],
    [3, STATUS.OBJECT_PATH_NOT_FOUND],
    [193, STATUS.INVALID_IMAGE_NOT_MZ],
    [1812, STATUS.RESOURCE_DATA_NOT_FOUND],
    [1813, STATUS.RESOURCE_TYPE_NOT_FOUND],
    [1814, STATUS.RESOURCE_NAME_NOT_FOUND],
    [1815, STATUS.RESOURCE_LANG_NOT_FOUND],
]);

/** The object-name prefix a DOS path carries in the native calls. */
const DOS_DEVICES = '\\??\\';

/**
 * @typedef {Object} ProcessHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {Record<string, { handler: Function } | undefined>} kernel32
 * @property {() => number} teb
 * @property {(bytes: number) => number} allocate  The process heap.
 * @property {(address: number) => boolean} free
 * @property {() => { id: number, threads: number[] }[]} [processes]
 *           This process first, its threads by id: the ones NtTerminateProcess
 *           with no handle ends and NtSuspendProcess stops.
 * @property {(name: string) => ({ handler: Function } | undefined)} [native]
 *           Another native call by name, made over kernel32's state
 *           (NtSetInformationThread, which marks a thread hidden;
 *           NtQueryInformationThread, which names its block).
 * @property {number} [pointerSize]  8 in a 64-bit process; absent, 4.
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {() => void} [terminate]  Marks the process as ending, which
 *           NtTerminateProcess with no handle begins: no thread is made in it
 *           from then on.
 */

/**
 * @param {ProcessHost} host
 */
export function createProcessFunctions(host){
    const { guest } = host;
    const { kernel32 } = host;
    const width = guest.pointerSize;
    const { teb: TEB, peb: PEB } = blockLayouts(width);
    const PARAMETERS = processParameters.at(width);
    const STRING = countedString.at(width);
    const PROCESS_INFORMATION = processInformation.at(width);
    const ATTRIBUTE = psAttribute.at(width);
    const BASIC = threadBasic.at(width);
    const STARTUP = startupInfoLayout.at(width);
    const CREATED = processInformationLayout.at(width);
    /**
     * A CLIENT_ID written.
     *
     * @param {number} at @param {number} process @param {number} thread
     */
    const writeClient = (at, process, thread)=>{
        guest.setPtr(at, process);
        guest.setPtr(at + width, thread);
    };
    /** The exit code an earlier NtTerminateProcess with no handle kept, or null. */
    /** @type {number | null} */
    let ending = null;
    /** Threads made with THREAD_CREATE_FLAGS_BYPASS_PROCESS_FREEZE, by id. */
    /** @type {Set<number>} */
    const unfrozen = new Set();
    /** The flags NtCreateThreadEx was handed and does not honour, each said once. */
    /** @type {Set<number>} */
    const unhonoured = new Set();

    /**
     * A kernel32 call made for a native one: its answer, with the thread's
     * last error put back as it was -- and the error it left, for the status.
     *
     * @param {string} name @param {number[]} args
     * @returns {{ result: any, error: number }}
     */
    const quietly = (name, args)=>{
        const before = kernel32.GetLastError?.handler([]) ?? 0;
        const result = /** @type {{ handler: Function }} */ (kernel32[name]).handler(args);
        const error = kernel32.GetLastError?.handler([]) ?? 0;
        kernel32.SetLastError?.handler([before]);
        return { result, error };
    };

    /**
     * NtGetNextProcess and NtGetNextThread: the id after the one `previous`
     * names in a list (before it, with Flags 1), opened by `open` with the
     * access asked; an id that refuses it is passed over. A handle that names
     * nothing is STATUS_INVALID_HANDLE, past the end STATUS_NO_MORE_ENTRIES,
     * both with a null handle written.
     *
     * @param {() => number[]} ids  the list, read when the call is made
     * @param {number} previous  a handle, or 0 for the start
     * @param {string} idOf  the kernel32 call that reads a handle's id
     * @param {string} open  the kernel32 call that opens an id
     * @param {number} access @param {number} attributes @param {number} flags
     * @param {number} out
     */
    const nextOpened = (ids, previous, idOf, open, access, attributes, flags, out)=>{
        out = wholeAddress(out);
        if (out === 0)
        {
            return STATUS.ACCESS_VIOLATION;
        }
        if ((flags >>> 0) > 1)
        {
            return STATUS.INVALID_PARAMETER;
        }
        const listed = flags === 1 ? ids().reverse() : ids();
        let from = 0;
        if ((previous >>> 0) !== 0)
        {
            const id = quietly(idOf, [previous]).result >>> 0;
            if (id === 0)
            {
                guest.setPtr(out, 0);
                return STATUS.INVALID_HANDLE;
            }
            from = listed.indexOf(id) + 1;
        }
        const inherit = (attributes & OBJ_INHERIT) !== 0 ? 1 : 0;
        for (const id of from === 0 && (previous >>> 0) !== 0 ? [] : listed.slice(from))
        {
            const handle = quietly(open, [access, inherit, id]).result >>> 0;
            if (handle !== 0)
            {
                guest.setPtr(out, handle);
                return STATUS.SUCCESS;
            }
        }
        guest.setPtr(out, 0);
        return STATUS.NO_MORE_ENTRIES;
    };

    /**
     * Get- or SetThreadContext answered as the status its failure is made
     * from: the handle that is no thread, the registers refused, the thread
     * that has ended (ERROR_GEN_FAILURE, which STATUS_UNSUCCESSFUL becomes).
     *
     * @param {string} name @param {number} handle @param {number} context
     */
    const threadContextStatus = (name, handle, context)=>{
        // Of the caller's own thread SetThreadContext answers where it goes on, the status in it.
        const { result, error } = quietly(name, [handle, context, STATUS.SUCCESS]);
        /** @param {any} done */
        const settle = done=>(typeof done === 'object' ? done : done !== 0 ? STATUS.SUCCESS
            : ERROR_TO_STATUS.get(error) ?? STATUS.UNSUCCESSFUL);
        return result instanceof Promise ? result.then(settle) : settle(result);
    };

    /**
     * A UNICODE_STRING's text: at `pointer`, its buffer either an address or,
     * in a block not yet normalised, an offset from `base`.
     *
     * @param {number} pointer @param {number} [base]
     */
    const counted = (pointer, base = 0)=>{
        if ((pointer >>> 0) === 0)
        {
            return null;
        }
        const length = guest.u16(pointer);
        const buffer = guest.ptr(pointer + STRING.BUFFER);
        if (length === 0 || buffer === 0)
        {
            return '';
        }
        return guest.text(base + buffer, true, length, true);
    };

    /** A terminated wide copy in the process heap, or 0. @param {string} text */
    const heapString = text=>{
        const bytes = utf16z(text);
        const at = wholeAddress(host.allocate(bytes.length));
        if (at !== 0)
        {
            guest.setBytes(at, bytes);
        }
        return at;
    };

    /** The running process's own parameters block, or 0. */
    const ownParameters = ()=>{
        const teb = host.teb();
        const peb = teb === 0 ? 0 : guest.ptr(teb + TEB.PEB);
        return peb === 0 ? 0 : guest.ptr(peb + PEB.PROCESS_PARAMETERS);
    };

    /**
     * One of a parameters block's strings, whichever form the block is in.
     *
     * @param {number} block @param {number} field
     */
    const parameter = (block, field)=>{
        const flags = guest.u32(block + PARAMETERS.Flags);
        return counted(block + field,
            (flags & PROCESS_PARAMS_FLAG_NORMALIZED) !== 0 ? 0 : block);
    };

    /**
     * A UNICODE_STRING as a string to copy: its text and the room it was
     * given (MaximumLength), or null for none passed.
     *
     * @param {number} pointer @param {number} [base]
     * @returns {{ text: string, room: number } | null}
     */
    const source = (pointer, base = 0)=>{
        const text = counted(pointer, base);
        return text === null ? null : { text, room: guest.u16(pointer + 2) };
    };

    /**
     * An environment block's bytes, its closing empty entry included: the
     * one at `block`, or where it is NULL the process's own - kernel32's,
     * which holds the variables as they are now, else the block its
     * parameters name.
     *
     * @param {number} block @param {number} own  the process's parameters, or 0
     */
    const environmentBytes = (block, own)=>{
        const current = block === 0 && kernel32.GetEnvironmentStringsW
            ? kernel32.GetEnvironmentStringsW.handler([]) >>> 0 : 0;
        const from = block !== 0 ? block
            : current !== 0 ? current : own !== 0 ? guest.ptr(own + PARAMETERS.Environment) : 0;
        if (from === 0)
        {
            return Uint8Array.of(0, 0, 0, 0);
        }
        let units = 0;
        for (let previous = 1; units < ENVIRONMENT_LIMIT; units++)
        {
            const unit = guest.u16(from + units * 2);
            if (unit === 0 && previous === 0)
            {
                units++;
                break;
            }
            previous = unit;
        }
        // A copy: the block it is read from is freed before it is used.
        const bytes = guest.snapshot(from, Math.max(units, 2) * 2);
        if (current !== 0)
        {
            kernel32.FreeEnvironmentStringsW?.handler([current]);
        }
        return bytes;
    };

    /**
     * RtlCreateProcessParameters' and RtlCreateProcessParametersEx's block: one
     * allocation in the process heap, as Windows lays it out. The fixed part,
     * then each string at the next pointer's boundary in the room its source
     * was given (its MaximumLength, terminated when there is room for it; a
     * string with no room has no buffer); the current directory's room is
     * always MAX_PATH characters. The current directory and the DLL path, not
     * passed, are this process's; the command line the image; the
     * window title, desktop and shell information an empty string with room
     * for its terminator; the runtime data none. Size is where the strings
     * end; the environment, the one passed or this process's, is copied
     * after them in the same allocation, and EnvironmentSize is what the
     * allocation holds from there. Its pointers are offsets from the block -
     * the form the system hands back - unless `normalized` asks for them as
     * addresses.
     *
     * @param {number[]} args @param {boolean} normalized
     */
    const createParameters = (args, normalized)=>{
        const [out, image, dllPath, directory, commandLine, environment, title, desktop, shell,
            runtime] = args;
        if ((out >>> 0) === 0 || (image >>> 0) === 0)
        {
            return STATUS.INVALID_PARAMETER;
        }
        const own = ownParameters();
        const flags = own ? guest.u32(own + PARAMETERS.Flags) : 0;
        const ownBase = (flags & PROCESS_PARAMS_FLAG_NORMALIZED) !== 0 ? 0 : own;
        /** @param {number} field */
        const inherited = field=>(own ? source(own + field, ownBase) : null);
        const imagePath = source(image) ?? { text: '', room: 2 };
        const empty = { text: '', room: 2 };
        const ownDirectory = inherited(PARAMETERS.CurrentDirectory);
        /** @type {[number, { text: string, room: number }][]} */
        const strings = [
            [PARAMETERS.CurrentDirectory, { text: (source(directory) ?? ownDirectory)?.text ?? '',
                room: CURRENT_DIRECTORY_ROOM }],
            [PARAMETERS.DllPath, source(dllPath) ?? inherited(PARAMETERS.DllPath)
                ?? { text: '', room: 0 }],
            [PARAMETERS.ImagePathName, imagePath],
            [PARAMETERS.CommandLine, source(commandLine) ?? imagePath],
            [PARAMETERS.WindowTitle, source(title) ?? empty],
            [PARAMETERS.DesktopInfo, source(desktop) ?? empty],
            [PARAMETERS.ShellInfo, source(shell) ?? empty],
            [PARAMETERS.RuntimeData, source(runtime) ?? { text: '', room: 0 }],
        ];
        /** @type {number[]} */
        const places = [];
        /** @type {number} */
        let cursor = PARAMETERS.SIZE;
        for (const [, { text, room }] of strings)
        {
            const fitted = Math.max(room, text.length * 2);
            cursor = Math.ceil(cursor / width) * width;
            places.push(cursor);
            cursor += fitted;
        }
        const size = Math.ceil(cursor / width) * width;
        const environmentCopy = environmentBytes(environment >>> 0, own);
        const total = (size + environmentCopy.length + 3) & ~3;
        const block = wholeAddress(host.allocate(total));
        if (block === 0)
        {
            return STATUS.NO_MEMORY;
        }
        const bytes = new Uint8Array(total);
        const port = bufferPort(bytes, width);
        port.set32(PARAMETERS.MaximumLength, size);
        port.set32(PARAMETERS.Length, size);
        port.set32(PARAMETERS.Flags, normalized ? PROCESS_PARAMS_FLAG_NORMALIZED : 0);
        strings.forEach(([field, { text, room }], index)=>{
            const fitted = Math.max(room, text.length * 2);
            port.set16(field, text.length * 2);
            port.set16(field + STRING.MAXIMUM_LENGTH, fitted);
            if (fitted === 0)
            {
                return;
            }
            port.setPtr(field + STRING.BUFFER, normalized ? block + places[index] : places[index]);
            bytes.set(utf16(text), places[index]);
        });
        bytes.set(environmentCopy, size);
        port.setPtr(PARAMETERS.Environment, block + size);
        port.setPtr(PARAMETERS.EnvironmentSize, total - size);
        guest.setBytes(block, bytes);
        guest.setPtr(wholeAddress(out), block);
        return STATUS.SUCCESS;
    };

    /**
     * A PS_ATTRIBUTE_LIST's attributes by kind: each one's size and value
     * (an address for the attributes passed by pointer). The list's
     * TotalLength says how many there are.
     *
     * @param {number} list
     * @returns {Map<number, { size: number, value: number }>}
     */
    const attributeList = list=>{
        const total = guest.ptr(list);
        /** @type {Map<number, { size: number, value: number }>} */
        const found = new Map();
        for (let at = width; at + ATTRIBUTE.SIZE <= total; at += ATTRIBUTE.SIZE)
        {
            found.set(guest.ptr(list + at + ATTRIBUTE.ATTRIBUTE), {
                size: guest.ptr(list + at + ATTRIBUTE.LENGTH),
                value: guest.ptr(list + at + ATTRIBUTE.VALUE) });
        }
        return found;
    };

    /**
     * The child CreateProcessW makes of an image and a parameters block -
     * its command line, directory and environment - with its first thread
     * suspended: its handles and client id, or the status its refusal is
     * made from. The image information is left to the child, whose image is
     * not mapped until it takes this process's place.
     *
     * @param {string} named  the image, a DOS path with or without `\??\`
     * @param {number} parameters @param {boolean} inherit
     * @returns {Spawned | Promise<Spawned>}
     */
    const spawn = (named, parameters, inherit)=>{
        const create = kernel32.CreateProcessW;
        if (!create)
        {
            return { status: STATUS.NOT_IMPLEMENTED };
        }
        const path = named.startsWith(DOS_DEVICES) ? named.slice(DOS_DEVICES.length) : named;
        const commandLine = parameter(parameters, PARAMETERS.CommandLine) ?? '';
        const directory = parameter(parameters, PARAMETERS.CurrentDirectory) ?? '';
        const environment = guest.ptr(parameters + PARAMETERS.Environment);

        const application = heapString(path);
        const line = heapString(commandLine);
        const folder = directory === '' ? 0 : heapString(directory);
        const scratch = wholeAddress(host.allocate(STARTUP.SIZE + CREATED.SIZE));
        const held = [application, line, folder, scratch].filter(at=>at !== 0);
        const release = ()=>held.forEach(at=>host.free(at));
        if (application === 0 || line === 0 || scratch === 0)
        {
            release();
            return { status: STATUS.NO_MEMORY };
        }
        const startup = new Uint8Array(STARTUP.SIZE + CREATED.SIZE);
        new DataView(startup.buffer).setUint32(0, STARTUP.SIZE, true);
        guest.setBytes(scratch, startup);
        const before = kernel32.GetLastError?.handler([]) ?? 0;
        const created = create.handler([application, line, 0, 0,
            inherit ? 1 : 0,
            CREATE_SUSPENDED | (environment !== 0 ? CREATE_UNICODE_ENVIRONMENT : 0),
            environment, folder, scratch, scratch + STARTUP.SIZE]);
        /** @param {number} result @returns {Spawned} */
        const settle = result=>{
            const information = scratch + STARTUP.SIZE;
            const error = kernel32.GetLastError?.handler([]) ?? 0;
            kernel32.SetLastError?.handler([before]);
            if ((result >>> 0) === 0)
            {
                release();
                return { status: ERROR_TO_STATUS.get(error) ?? STATUS.UNSUCCESSFUL };
            }
            const child = { process: guest.ptr(information + CREATED.PROCESS),
                thread: guest.ptr(information + CREATED.THREAD),
                processId: guest.u32(information + CREATED.PROCESS_ID),
                threadId: guest.u32(information + CREATED.THREAD_ID) };
            release();
            return child;
        };
        return created instanceof Promise ? created.then(settle) : settle(created);
    };

    /**
     * A thread CreateRemoteThreadEx makes, in this process or a child, its
     * handle and id, or the status its refusal is made from; hidden from a
     * debugger where asked, which the thread then says when asked.
     *
     * @param {{ process: number, start: number, argument: number, suspended: boolean,
     *     commit: number, reserve: number, hidden?: boolean }} asked
     * @returns {any}  `{ handle, id }` or `{ status }`, or a promise of one
     */
    const makeThread = asked=>{
        const scratch = wholeAddress(host.allocate(4));
        if (scratch === 0)
        {
            return { status: STATUS.NO_MEMORY };
        }
        const reserve = asked.reserve >>> 0;
        const flags = (asked.suspended ? CREATE_SUSPENDED : 0)
            | (reserve !== 0 ? STACK_SIZE_PARAM_IS_A_RESERVATION : 0);
        const { result, error } = quietly('CreateRemoteThreadEx', [asked.process, 0,
            reserve !== 0 ? reserve : asked.commit, asked.start, asked.argument, flags, 0,
            scratch]);
        /** @param {number} handle */
        const settle = handle=>{
            const id = guest.u32(scratch);
            host.free(scratch);
            if ((handle >>> 0) === 0)
            {
                return { status: ERROR_TO_STATUS.get(error) ?? STATUS.UNSUCCESSFUL };
            }
            if (asked.hidden)
            {
                host.native?.('NtSetInformationThread')?.handler(
                    [handle, THREAD_HIDE_FROM_DEBUGGER, 0, 0]);
            }
            return { handle: handle >>> 0, id };
        };
        return result instanceof Promise ? result.then(settle) : settle(result);
    };

    /**
     * Marks a stopped thread of this process as made with
     * THREAD_CREATE_FLAGS_SKIP_THREAD_ATTACH, in its block, where Windows
     * keeps it and the loader reads it: SameTebFlags' SkipThreadAttach set,
     * and no thread-local storage array, which only the libraries' attach
     * would have filled. Another process's thread is told of as any thread, and
     * that is said.
     *
     * @param {number} process @param {number} handle
     */
    const markSkipThreadAttach = (process, handle)=>{
        const scratch = (process >>> 0) === OWN_PROCESS
            ? wholeAddress(host.allocate(BASIC.SIZE)) : 0;
        const asked = scratch === 0 ? null : host.native?.('NtQueryInformationThread')
            ?.handler([handle, THREAD_BASIC_INFORMATION, scratch, BASIC.SIZE,
                0]);
        const teb = asked === STATUS.SUCCESS ? guest.ptr(scratch + BASIC.TEB) : 0;
        if (scratch !== 0)
        {
            host.free(scratch);
        }
        if (teb === 0)
        {
            host.divergence?.('NtCreateThreadEx', 'THREAD_CREATE_FLAGS_SKIP_THREAD_ATTACH:'
                + ' the libraries are told of the thread all the same');
            return;
        }
        const word = guest.u16(teb + TEB.SAME_TEB_FLAGS) | SKIP_THREAD_ATTACH;
        guest.set16(teb + TEB.SAME_TEB_FLAGS, word);
        guest.setPtr(teb + TEB.TLS_POINTER, 0);
    };

    /**
     * Every thread of this process but those that bypass a freeze, each
     * handed to SuspendThread or ResumeThread; the caller last, since
     * suspending itself does not return until another resumes it.
     *
     * @param {'SuspendThread' | 'ResumeThread'} call
     */
    const everyThread = call=>{
        const caller = quietly('GetCurrentThreadId', []).result >>> 0;
        for (const id of host.processes?.()[0]?.threads ?? [])
        {
            if ((id >>> 0) === caller || unfrozen.has(id >>> 0))
            {
                continue;
            }
            const thread = quietly('OpenThread', [THREAD_SUSPEND_RESUME, 0, id]).result >>> 0;
            if (thread !== 0)
            {
                quietly(call, [thread]);
                quietly('CloseHandle', [thread]);
            }
        }
        if (call === 'SuspendThread' && !unfrozen.has(caller))
        {
            const parked = quietly(call, [CURRENT_THREAD]).result;
            return typeof parked === 'number' ? STATUS.SUCCESS : parked;
        }
        return STATUS.SUCCESS;
    };

    /**
     * NtSuspendProcess and NtResumeProcess: this process's threads; a child's
     * are not reached from here yet, and saying so is all that is done.
     *
     * @param {string} api @param {number} handle @param {'SuspendThread' | 'ResumeThread'} call
     */
    const wholeProcess = (api, handle, call)=>{
        if ((handle >>> 0) !== CURRENT_PROCESS)
        {
            host.divergence?.(api, 'another process\'s threads are not reached; nothing done');
            return STATUS.NOT_IMPLEMENTED;
        }
        return everyThread(call);
    };

    return {
        /**
         * ResumeThread: the count before, through the pointer when there is
         * one; a handle that is no thread is STATUS_INVALID_HANDLE.
         */
        NtResumeThread: {
            sig: 'NTSTATUS NtResumeThread(HANDLE ThreadHandle, PULONG SuspendCount)',
            /** @param {number[]} args */
            handler: ([handle, count])=>{
                const { result } = quietly('ResumeThread', [handle]);
                const settle = (/** @type {number} */ previous)=>{
                    if ((previous >>> 0) === 0xffffffff)
                    {
                        return STATUS.INVALID_HANDLE;
                    }
                    if (wholeAddress(count) !== 0)
                    {
                        guest.set32(count, previous);
                    }
                    return STATUS.SUCCESS;
                };
                return result instanceof Promise ? result.then(settle) : settle(result);
            },
        },

        /**
         * SuspendThread, as NtResumeThread is ResumeThread: the count before,
         * through the pointer when there is one.
         */
        NtSuspendThread: {
            sig: 'NTSTATUS NtSuspendThread(HANDLE ThreadHandle, PULONG PreviousSuspendCount)',
            /** @param {number[]} args */
            handler: ([handle, count])=>{
                const { result } = quietly('SuspendThread', [handle]);
                const settle = (/** @type {number} */ previous)=>{
                    if ((previous >>> 0) === 0xffffffff)
                    {
                        return STATUS.INVALID_HANDLE;
                    }
                    if (wholeAddress(count) !== 0)
                    {
                        guest.set32(count, previous);
                    }
                    return STATUS.SUCCESS;
                };
                return result instanceof Promise ? result.then(settle) : settle(result);
            },
        },

        /**
         * A process handle is TerminateProcess's, as a status. No handle at
         * all is the first half of a process ending itself, as ExitProcess
         * does before the libraries are told: every thread but the caller
         * ends, and the call returns, the status kept as the process's exit
         * code. Asked again with no handle, the caller is the last thread
         * and the process ends with the status kept the first time; with its
         * own handle, it ends with the status given then.
         */
        NtTerminateProcess: {
            sig: 'NTSTATUS NtTerminateProcess(HANDLE ProcessHandle, NTSTATUS ExitStatus)',
            /** @param {number[]} args */
            handler: ([handle, code])=>{
                if ((handle >>> 0) !== 0)
                {
                    const { result, error } = quietly('TerminateProcess', [handle, code]);
                    if (typeof result !== 'number')
                    {
                        // This process, ended: nothing returns.
                        return result;
                    }
                    return (result >>> 0) !== 0 ? STATUS.SUCCESS
                        : ERROR_TO_STATUS.get(error) ?? STATUS.UNSUCCESSFUL;
                }
                if (ending !== null)
                {
                    return quietly('TerminateProcess', [CURRENT_PROCESS, ending]).result;
                }
                ending = code >>> 0;
                host.terminate?.();
                const caller = quietly('GetCurrentThreadId', []).result >>> 0;
                for (const id of host.processes?.()[0]?.threads ?? [])
                {
                    if ((id >>> 0) === caller)
                    {
                        continue;
                    }
                    const thread = quietly('OpenThread', [THREAD_TERMINATE, 0, id]).result >>> 0;
                    if (thread !== 0)
                    {
                        quietly('TerminateThread', [thread, ending]);
                        quietly('CloseHandle', [thread]);
                    }
                }
                return STATUS.SUCCESS;
            },
        },

        /**
         * CreateRemoteThreadEx's thread: suspended with
         * THREAD_CREATE_FLAGS_CREATE_SUSPENDED, hidden from a debugger with
         * THREAD_CREATE_FLAGS_HIDE_FROM_DEBUGGER, left running by
         * NtSuspendProcess with THREAD_CREATE_FLAGS_BYPASS_PROCESS_FREEZE. A
         * maximum stack size is its reserve, a stack size its commit. With
         * THREAD_CREATE_FLAGS_SKIP_THREAD_ATTACH its block says SkipThreadAttach
         * before it runs, and the loader, which reads that, tells no library
         * of its start or end and it has no thread-local storage array
         * (`markSkipThreadAttach`). _SKIP_LOADER_INIT is not done, and said.
         */
        NtCreateThreadEx: {
            sig: 'NTSTATUS NtCreateThreadEx(PHANDLE ThreadHandle, ACCESS_MASK DesiredAccess, '
                + 'POBJECT_ATTRIBUTES ObjectAttributes, HANDLE ProcessHandle, '
                + 'PUSER_THREAD_START_ROUTINE StartRoutine, PVOID Argument, ULONG CreateFlags, '
                + 'SIZE_T ZeroBits, SIZE_T StackSize, SIZE_T MaximumStackSize, '
                + 'PPS_ATTRIBUTE_LIST AttributeList)',
            /** @param {number[]} args */
            handler: ([out, , , process, start, argument, flags, , commit, reserve])=>{
                if (wholeAddress(out) === 0 || wholeAddress(start) === 0)
                {
                    return STATUS.INVALID_PARAMETER;
                }
                const suspended = ((flags >>> 0) & THREAD_CREATE_FLAGS_CREATE_SUSPENDED) !== 0;
                const skipAttach = ((flags >>> 0) & THREAD_CREATE_FLAGS_SKIP_THREAD_ATTACH) !== 0;
                if (((flags >>> 0) & THREAD_CREATE_FLAGS_SKIP_LOADER_INIT) !== 0
                    && !unhonoured.has(THREAD_CREATE_FLAGS_SKIP_LOADER_INIT))
                {
                    unhonoured.add(THREAD_CREATE_FLAGS_SKIP_LOADER_INIT);
                    host.divergence?.('NtCreateThreadEx', 'THREAD_CREATE_FLAGS_SKIP_LOADER_INIT:'
                        + ' the loader starts the thread all the same');
                }
                // Made stopped, so that its block says so before it runs.
                const made = makeThread({ process, start, argument,
                    suspended: suspended || skipAttach,
                    hidden: ((flags >>> 0) & THREAD_CREATE_FLAGS_HIDE_FROM_DEBUGGER) !== 0,
                    commit, reserve });
                /** @param {any} thread */
                const settle = thread=>{
                    if ('status' in thread)
                    {
                        return thread.status;
                    }
                    if (((flags >>> 0) & THREAD_CREATE_FLAGS_BYPASS_PROCESS_FREEZE) !== 0)
                    {
                        unfrozen.add(thread.id);
                    }
                    if (skipAttach)
                    {
                        markSkipThreadAttach(process, thread.handle);
                        if (!suspended)
                        {
                            quietly('ResumeThread', [thread.handle]);
                        }
                    }
                    guest.setPtr(out, thread.handle);
                    return STATUS.SUCCESS;
                };
                return made instanceof Promise ? made.then(settle) : settle(made);
            },
        },

        /** The same thread, its handle and client id where asked for. */
        RtlCreateUserThread: {
            sig: 'NTSTATUS RtlCreateUserThread(HANDLE Process, PSECURITY_DESCRIPTOR, '
                + 'BOOLEAN CreateSuspended, ULONG StackZeroBits, SIZE_T StackReserve, '
                + 'SIZE_T StackCommit, PUSER_THREAD_START_ROUTINE StartAddress, PVOID Parameter, '
                + 'PHANDLE Thread, PCLIENT_ID ClientId)',
            /** @param {number[]} args */
            handler: ([process, , suspended, , reserve, commit, start, argument, out,
                client])=>{
                if (wholeAddress(start) === 0)
                {
                    return STATUS.INVALID_PARAMETER;
                }
                const made = makeThread({ process, start, argument,
                    suspended: (suspended & 0xff) !== 0, commit, reserve });
                /** @param {any} thread */
                const settle = thread=>{
                    if ('status' in thread)
                    {
                        return thread.status;
                    }
                    if (wholeAddress(out) !== 0)
                    {
                        guest.setPtr(out, thread.handle);
                    }
                    else
                    {
                        quietly('CloseHandle', [thread.handle]);
                    }
                    if (wholeAddress(client) !== 0)
                    {
                        writeClient(wholeAddress(client),
                            quietly('GetProcessIdOfThread', [thread.handle]).result >>> 0,
                            thread.id);
                    }
                    return STATUS.SUCCESS;
                };
                return made instanceof Promise ? made.then(settle) : settle(made);
            },
        },

        /**
         * Every thread of the process suspended, or resumed, once - but
         * those made to bypass a freeze.
         */
        NtSuspendProcess: {
            sig: 'NTSTATUS NtSuspendProcess(HANDLE ProcessHandle)',
            /** @param {number[]} args */
            handler: ([handle])=>wholeProcess('NtSuspendProcess', handle, 'SuspendThread'),
        },
        NtResumeProcess: {
            sig: 'NTSTATUS NtResumeProcess(HANDLE ProcessHandle)',
            /** @param {number[]} args */
            handler: ([handle])=>wholeProcess('NtResumeProcess', handle, 'ResumeThread'),
        },

        /**
         * GetThreadContext as a status, the groups the context's flags ask
         * for filled in place.
         */
        NtGetContextThread: {
            sig: 'NTSTATUS NtGetContextThread(HANDLE ThreadHandle, PCONTEXT Context)',
            /** @param {number[]} args */
            handler: ([handle, context])=>threadContextStatus('GetThreadContext', handle, context),
        },

        /**
         * SetThreadContext as a status: what it refuses is refused here the
         * same way, as the status its last error is made from.
         */
        NtSetContextThread: {
            sig: 'NTSTATUS NtSetContextThread(HANDLE ThreadHandle, PCONTEXT Context)',
            /** @param {number[]} args */
            handler: ([handle, context])=>threadContextStatus('SetThreadContext', handle, context),
        },

        /**
         * OpenProcess by the client id's process: a process has no name to be
         * opened by, so without an id the call names nothing it can take.
         * An id that is no process is STATUS_INVALID_CID.
         */
        NtOpenProcess: {
            sig: 'NTSTATUS NtOpenProcess(PHANDLE ProcessHandle, ACCESS_MASK DesiredAccess, '
                + 'POBJECT_ATTRIBUTES ObjectAttributes, PCLIENT_ID ClientId)',
            /** @param {number[]} args */
            handler: ([out, access, attributes, client])=>{
                void attributes;
                if (wholeAddress(out) === 0)
                {
                    return STATUS.ACCESS_VIOLATION;
                }
                if (wholeAddress(client) === 0)
                {
                    return STATUS.INVALID_PARAMETER_MIX;
                }
                const { result } = quietly('OpenProcess', [access, 0, guest.ptr(client)]);
                if ((result >>> 0) === 0)
                {
                    return STATUS.INVALID_CID;
                }
                guest.setPtr(out, result);
                return STATUS.SUCCESS;
            },
        },

        /**
         * The process after the one a handle names, or the first with none, in
         * the order the system lists them (Flags 1 walks it backwards), opened
         * with the access asked: one that refuses it is passed over. Past the
         * last, STATUS_NO_MORE_ENTRIES and a null handle.
         */
        NtGetNextProcess: {
            sig: 'NTSTATUS NtGetNextProcess(HANDLE Process, ACCESS_MASK DesiredAccess, '
                + 'ULONG HandleAttributes, ULONG Flags, PHANDLE NewProcess)',
            /** @param {number[]} args */
            handler: ([process, access, attributes, flags, out])=>nextOpened(
                ()=>(host.processes?.() ?? []).map(each=>each.id),
                process, 'GetProcessId', 'OpenProcess', access, attributes, flags, out),
        },

        /**
         * The process's thread after the one a handle names, or its first, in
         * the order they were made, as NtGetNextProcess walks processes.
         */
        NtGetNextThread: {
            sig: 'NTSTATUS NtGetNextThread(HANDLE Process, HANDLE Thread, '
                + 'ACCESS_MASK DesiredAccess, ULONG HandleAttributes, ULONG Flags, '
                + 'PHANDLE NewThread)',
            /** @param {number[]} args */
            handler: ([process, thread, access, attributes, flags, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return STATUS.ACCESS_VIOLATION;
                }
                const id = quietly('GetProcessId', [process]).result >>> 0;
                if (id === 0)
                {
                    guest.setPtr(out, 0);
                    return STATUS.INVALID_HANDLE;
                }
                return nextOpened(()=>(host.processes?.() ?? [])
                    .find(each=>each.id === id)?.threads ?? [],
                thread, 'GetThreadId', 'OpenThread', access, attributes, flags, out);
            },
        },

        /**
         * The module's message table -- the resource of that type named one,
         * in that language or any for a neutral one -- read as the system
         * reads it: the block whose range holds the id, then its entries in
         * turn, each as long as its own length says. The answer points at the
         * entry in the module's own image.
         */
        RtlFindMessage: {
            sig: 'NTSTATUS RtlFindMessage(PVOID BaseAddress, ULONG Type, ULONG Language, '
                + 'ULONG MessageId, PMESSAGE_RESOURCE_ENTRY *MessageResourceEntry)',
            /** @param {number[]} args */
            handler: ([base, type, language, id, out])=>{
                const found = quietly('FindResourceExW',
                    [base, type, MESSAGE_TABLE_NAME, language & 0xffff]);
                if ((found.result >>> 0) === 0)
                {
                    return ERROR_TO_STATUS.get(found.error) ?? STATUS.RESOURCE_DATA_NOT_FOUND;
                }
                const table = quietly('LoadResource', [base, found.result]).result;
                const size = quietly('SizeofResource', [base, found.result]).result >>> 0;
                if (table === 0 || size < 4)
                {
                    return STATUS.RESOURCE_DATA_NOT_FOUND;
                }
                const wanted = id >>> 0;
                const blocks = guest.u32(table);
                for (let block = 0; block < blocks && 4 + (block + 1) * 12 <= size; block++)
                {
                    const at = table + 4 + block * 12;
                    const low = guest.u32(at);
                    const high = guest.u32(at + 4);
                    if (wanted < low || wanted > high)
                    {
                        continue;
                    }
                    let entry = table + guest.u32(at + 8);
                    for (let skip = low; skip < wanted; skip++)
                    {
                        const length = guest.u16(entry);
                        if (length === 0 || entry + length > table + size)
                        {
                            return STATUS.MESSAGE_NOT_FOUND;
                        }
                        entry += length;
                    }
                    if (out !== 0)
                    {
                        guest.setPtr(out, entry);
                    }
                    return STATUS.SUCCESS;
                }
                return STATUS.MESSAGE_NOT_FOUND;
            },
        },

        /**
         * One block in the process heap: the fixed part, then each string
         * terminated and pointer-aligned, its pointer an offset from the block
         * -- the form the system hands back, normalised by whoever starts
         * the process with it. The DLL path, the directory and the
         * environment are the running process's when none is given; the
         * command line is the image's path; the rest are empty.
         */
        RtlCreateProcessParameters: {
            sig: 'NTSTATUS RtlCreateProcessParameters(PRTL_USER_PROCESS_PARAMETERS '
                + '*pProcessParameters, PUNICODE_STRING ImagePathName, PUNICODE_STRING DllPath, '
                + 'PUNICODE_STRING CurrentDirectory, PUNICODE_STRING CommandLine, PWSTR '
                + 'Environment, PUNICODE_STRING WindowTitle, PUNICODE_STRING DesktopInfo, '
                + 'PUNICODE_STRING ShellInfo, PUNICODE_STRING RuntimeData)',
            /** @param {number[]} args */
            handler: args=>createParameters(args, false),
        },

        /**
         * RtlCreateProcessParameters' block; with RTL_USER_PROC_PARAMS_NORMALIZED
         * its strings are pointers and its Flags say so, as a running
         * process's are.
         */
        RtlCreateProcessParametersEx: {
            sig: 'NTSTATUS RtlCreateProcessParametersEx('
                + 'PRTL_USER_PROCESS_PARAMETERS *pProcessParameters, '
                + 'PUNICODE_STRING ImagePathName, PUNICODE_STRING DllPath, '
                + 'PUNICODE_STRING CurrentDirectory, PUNICODE_STRING CommandLine, '
                + 'PWSTR Environment, PUNICODE_STRING WindowTitle, PUNICODE_STRING DesktopInfo, '
                + 'PUNICODE_STRING ShellInfo, PUNICODE_STRING RuntimeData, ULONG Flags)',
            /** @param {number[]} args */
            handler: args=>createParameters(args.slice(0, 10),
                ((args[10] >>> 0) & PROCESS_PARAMS_FLAG_NORMALIZED) !== 0),
        },

        /** The block back to the process heap it came from. */
        RtlDestroyProcessParameters: {
            sig: 'NTSTATUS RtlDestroyProcessParameters(PRTL_USER_PROCESS_PARAMETERS)',
            /** @param {number[]} args */
            handler: ([block])=>{
                if (wholeAddress(block) !== 0)
                {
                    host.free(wholeAddress(block));
                }
                return STATUS.SUCCESS;
            },
        },

        /**
         * CreateProcessW over the image the object name points at and the
         * command line, directory and environment of the parameters, with
         * its first thread suspended as this call leaves it: the child is
         * the one CreateProcess makes, and starts when NtResumeThread lets
         * it. The image information is left zero -- the image is not mapped
         * until the child takes this process's place.
         */
        RtlCreateUserProcess: {
            sig: 'NTSTATUS RtlCreateUserProcess(PUNICODE_STRING ImageFileName, ULONG Attributes, '
                + 'PRTL_USER_PROCESS_PARAMETERS ProcessParameters, '
                + 'PSECURITY_DESCRIPTOR ProcessSecurityDescriptor, '
                + 'PSECURITY_DESCRIPTOR ThreadSecurityDescriptor, HANDLE ParentProcess, '
                + 'BOOLEAN InheritHandles, HANDLE DebugPort, HANDLE ExceptionPort, '
                + 'PRTL_USER_PROCESS_INFORMATION ProcessInformation)',
            /** @param {number[]} args */
            handler: ([image, , parameters, , , , inherit, , , information])=>{
                if (wholeAddress(image) === 0 || wholeAddress(parameters) === 0
                    || wholeAddress(information) === 0)
                {
                    return STATUS.INVALID_PARAMETER;
                }
                const made = spawn(counted(image) ?? '', parameters, (inherit & 0xff) !== 0);
                /** @param {Spawned} child */
                const settle = child=>{
                    if ('status' in child)
                    {
                        return child.status;
                    }
                    const answer = new Uint8Array(PROCESS_INFORMATION.SIZE);
                    const port = bufferPort(answer, width);
                    port.set32(PROCESS_INFORMATION.Size, PROCESS_INFORMATION.SIZE);
                    port.setPtr(PROCESS_INFORMATION.ProcessHandle, child.process);
                    port.setPtr(PROCESS_INFORMATION.ThreadHandle, child.thread);
                    port.setPtr(PROCESS_INFORMATION.UniqueProcess, child.processId);
                    port.setPtr(PROCESS_INFORMATION.UniqueThread, child.threadId);
                    guest.setBytes(wholeAddress(information), answer);
                    return STATUS.SUCCESS;
                };
                return made instanceof Promise ? made.then(settle) : settle(made);
            },
        },

        /**
         * The process RtlCreateUserProcess makes, its image named by the
         * attribute list's PS_ATTRIBUTE_IMAGE_NAME, its first thread left
         * suspended only when THREAD_CREATE_FLAGS_CREATE_SUSPENDED asks. A
         * new process's first thread cannot be hidden from a debugger:
         * THREAD_CREATE_FLAGS_HIDE_FROM_DEBUGGER is refused. The client id is
         * written where PS_ATTRIBUTE_CLIENT_ID asks for it, and the create
         * info says the creation succeeded; the other attributes, and the
         * access asked for, are the system's to honour and change nothing
         * here (the handles carry every right).
         */
        NtCreateUserProcess: {
            sig: 'NTSTATUS NtCreateUserProcess(PHANDLE ProcessHandle, PHANDLE ThreadHandle, '
                + 'ACCESS_MASK ProcessDesiredAccess, ACCESS_MASK ThreadDesiredAccess, '
                + 'POBJECT_ATTRIBUTES ProcessObjectAttributes, '
                + 'POBJECT_ATTRIBUTES ThreadObjectAttributes, ULONG ProcessFlags, '
                + 'ULONG ThreadFlags, PRTL_USER_PROCESS_PARAMETERS ProcessParameters, '
                + 'PPS_CREATE_INFO CreateInfo, PPS_ATTRIBUTE_LIST AttributeList)',
            /** @param {number[]} args */
            handler: ([processOut, threadOut, , , , , processFlags, threadFlags, parameters,
                createInfo, attributes])=>{
                if (wholeAddress(processOut) === 0 || wholeAddress(threadOut) === 0
                    || wholeAddress(parameters) === 0 || wholeAddress(attributes) === 0
                    || ((threadFlags >>> 0) & THREAD_CREATE_FLAGS_HIDE_FROM_DEBUGGER) !== 0)
                {
                    return STATUS.INVALID_PARAMETER;
                }
                const list = attributeList(wholeAddress(attributes));
                const imageName = list.get(PS_ATTRIBUTE_IMAGE_NAME);
                if (!imageName)
                {
                    return STATUS.INVALID_PARAMETER;
                }
                const image = guest.text(imageName.value, true, imageName.size, true);
                const made = spawn(image, wholeAddress(parameters),
                    ((processFlags >>> 0) & PROCESS_CREATE_FLAGS_INHERIT_HANDLES) !== 0);
                /** @param {Spawned} child */
                const settle = child=>{
                    if ('status' in child)
                    {
                        return child.status;
                    }
                    guest.setPtr(processOut, child.process);
                    guest.setPtr(threadOut, child.thread);
                    const client = list.get(PS_ATTRIBUTE_CLIENT_ID);
                    if (client && client.size >= 2 * width)
                    {
                        writeClient(client.value, child.processId, child.threadId);
                    }
                    if (wholeAddress(createInfo) !== 0)
                    {
                        guest.set32(wholeAddress(createInfo) + width, PS_CREATE_SUCCESS);
                    }
                    if (((threadFlags >>> 0) & THREAD_CREATE_FLAGS_CREATE_SUSPENDED) === 0)
                    {
                        const resumed = quietly('ResumeThread', [child.thread]).result;
                        if (resumed instanceof Promise)
                        {
                            return resumed.then(()=>STATUS.SUCCESS);
                        }
                    }
                    return STATUS.SUCCESS;
                };
                return made instanceof Promise ? made.then(settle) : settle(made);
            },
        },
    };
}

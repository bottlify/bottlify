/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program can ask the native interface about the machine it is on.
 *
 * Each of these takes an information class, and the classes are an open-ended
 * list of structures the kernel happens to be able to fill in. Only the ones
 * this engine can answer truthfully are answered; every other class is refused
 * with a status. That refusal is the point of the file: a plausible structure
 * full of invented numbers is indistinguishable from a real one to the caller,
 * and it is acted on -- a cache is sized from it, a code path is chosen by it --
 * long before anybody discovers where the numbers came from.
 *
 * Nothing here keeps its own copy of the version or the process identity. Both
 * live in the process block, which is where Windows keeps them and where a
 * program that reads the block itself -- and some do -- will find the same
 * numbers as the ones reported here.
 */

import { sectionImage, writeImageInformation } from '../kernel32/section-information.js';
import { blockLayouts } from '../kernel32/teb.js';
import { STATUS } from './status.js';
import { verifyVersion, windowsVersion } from '../kernel32/versions.js';
import { RTL_THREAD_ERROR_MODES } from '../kernel32/error-mode.js';
import { allows, everyRight } from '../kernel32/access.js';
import { PROCESS_QUERY_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION }
    from '../kernel32/process-target.js';
import { wholeAddress } from '../common/pointers.js';
import { struct as layoutOf } from '../../../system/layout.js';
import { bufferPort } from '../../../system/port.js';

/** RTL_OSVERSIONINFOW, and the extended form that also carries the service pack. */
const OSVERSIONINFOW_SIZE = 276;
const OSVERSIONINFOEXW_SIZE = 284;
const OSVERSIONINFO = Object.freeze({
    SIZE_FIELD: 0x000,
    MAJOR: 0x004,
    MINOR: 0x008,
    BUILD: 0x00c,
    PLATFORM: 0x010,
    CSD_VERSION: 0x014,
    SERVICE_PACK_MAJOR: 0x114,
    SERVICE_PACK_MINOR: 0x116,
    SUITE_MASK: 0x118,
    PRODUCT_TYPE: 0x11a,
});

/** szCSDVersion's room, in characters. */
const CSD_VERSION_CHARACTERS = 128;

/** SYSTEM_BASIC_INFORMATION: 44 bytes in a 32-bit process, 64 in a 64-bit one. */
const systemBasic = layoutOf([['RESERVED', 'u32'], ['TIMER_RESOLUTION', 'u32'],
    ['PAGE_SIZE', 'u32'], ['PHYSICAL_PAGES', 'u32'], ['LOWEST_PHYSICAL_PAGE', 'u32'],
    ['HIGHEST_PHYSICAL_PAGE', 'u32'], ['ALLOCATION_GRANULARITY', 'u32'],
    ['MINIMUM_USER_ADDRESS', 'ptr'], ['MAXIMUM_USER_ADDRESS', 'ptr'],
    ['ACTIVE_PROCESSORS', 'ptr'], ['PROCESSOR_COUNT', 'u8']]);

/** PROCESS_BASIC_INFORMATION: 24 bytes in a 32-bit process, 48 in a 64-bit one. */
const processBasic = layoutOf([['EXIT_STATUS', 'i32'], ['PEB_BASE_ADDRESS', 'ptr'],
    ['AFFINITY_MASK', 'ptr'], ['BASE_PRIORITY', 'i32'], ['PROCESS_ID', 'ptr'],
    ['PARENT_PROCESS_ID', 'ptr']]);

/** The information classes answered here. */
const SYSTEM_BASIC_INFORMATION = 0;
/** SystemBasicInformation, SystemEmulationBasicInformation, SystemNativeBasicInformation. */
const BASIC_CLASSES = new Set([SYSTEM_BASIC_INFORMATION, 62, 114]);
const SYSTEM_PROCESS_INFORMATION = 5;
/**
 * The handles open in the system: SYSTEM_HANDLE_INFORMATION (a ULONG count, then its
 * entries, the handle's value in a USHORT) and SYSTEM_HANDLE_INFORMATION_EX (two
 * pointer-wide words, the count the first, then its entries).
 */
const SYSTEM_HANDLE_INFORMATION = 16;
const SYSTEM_EXTENDED_HANDLE_INFORMATION = 64;
const handleEntry = layoutOf([['OWNER', 'u32'], ['TYPE', 'u8'], ['FLAGS', 'u8'],
    ['HANDLE', 'u16'], ['OBJECT', 'ptr'], ['ACCESS', 'u32']]);
const handleEntryEx = layoutOf([['OBJECT', 'ptr'], ['OWNER', 'ptr'], ['HANDLE', 'ptr'],
    ['ACCESS', 'u32'], ['BACK_TRACE', 'u16'], ['TYPE', 'u16'], ['FLAGS', 'u32'], [null, 'u32']]);
/**
 * Where an object's address is said to be: the system's half of the address
 * space, eight bytes apart, as a kernel pool's are. Nothing in the process can
 * reach one; a program compares them to tell whether two handles name one
 * object.
 */
const OBJECT_ADDRESS_BASE = 0x80800000;
/** The class NtSetSystemInformation takes here, and its structure, SYSTEM_FILECACHE_INFORMATION. */
const SYSTEM_FILECACHE_INFORMATION = 21;
const fileCache = layoutOf([[null, 'ptr', 2], [null, 'u32'], [null, 'ptr', 4], [null, 'u32', 2]]);

/**
 * SYSTEM_PROCESS_INFORMATION, one per process, each followed by a SYSTEM_THREAD_INFORMATION
 * per thread and then its image name; NextEntryOffset chains them and is 0 on the last.
 */
const systemProcess = layoutOf([['NEXT_ENTRY_OFFSET', 'u32'], ['NUMBER_OF_THREADS', 'u32'],
    ['WORKING_SET_PRIVATE', 'i64'], ['HARD_FAULTS', 'u32'], ['MOST_THREADS', 'u32'],
    ['CYCLES', 'u64'], ['TIMES', 'i64', 3], ['IMAGE_NAME_LENGTH', 'u16'],
    ['IMAGE_NAME_MAXIMUM', 'u16'], ['IMAGE_NAME', 'ptr'], ['BASE_PRIORITY', 'i32'],
    ['UNIQUE_PROCESS_ID', 'ptr'], ['INHERITED_FROM_PROCESS_ID', 'ptr'], ['HANDLES', 'u32'],
    ['SESSION', 'u32'], ['KEY', 'ptr'], ['VIRTUAL', 'ptr', 2], ['PAGE_FAULTS', 'u32'],
    ['MEMORY', 'ptr', 9], ['TRANSFERS', 'i64', 6]]);
const systemThread = layoutOf([['TIMES', 'i64', 3], ['WAIT_TIME', 'u32'],
    ['START_ADDRESS', 'ptr'], ['CLIENT_PROCESS', 'ptr'], ['CLIENT_THREAD', 'ptr'],
    ['PRIORITY', 'i32'], ['BASE_PRIORITY', 'i32'], ['SWITCHES', 'u32'], ['THREAD_STATE', 'u32'],
    ['WAIT_REASON', 'u32']]);
/** KTHREAD_STATE: the idle thread runs; every other one waits. */
const THREAD_STATE_RUNNING = 2;
const THREAD_STATE_WAITING = 5;
/**
 * The classes PROCESS_QUERY_LIMITED_INFORMATION reads: basic, quotas, counters, times, hard-error
 * mode, priority class and boost, handle count, WOW64, names, device map, I/O and page priority,
 * image information and cycle time. Every other needs PROCESS_QUERY_INFORMATION.
 */
const LIMITED_PROCESS_CLASSES = new Set([0, 1, 2, 3, 4, 12, 18, 20, 22, 26, 27, 28, 33, 37, 38,
    39, 43]);
const PROCESS_BASIC_INFORMATION = 0;
const PROCESS_DEBUG_PORT = 7;
/** A handle to the debug object that debugs a process; its NoDebugInherit, inverted. */
const PROCESS_DEBUG_OBJECT_HANDLE = 30;
const PROCESS_DEBUG_FLAGS = 31;
/** A process has no debug port: no debugger hears it. */
const STATUS_PORT_NOT_SET = 0xc0000353;
/** The debug classes: answered from the debugger's record. */
const DEBUG_CLASSES = new Set([PROCESS_DEBUG_PORT, PROCESS_DEBUG_OBJECT_HANDLE,
    PROCESS_DEBUG_FLAGS]);
const PROCESS_AFFINITY_MASK = 21;
const PROCESS_EXECUTE_FLAGS = 0x22;
/** The image's path, a UNICODE_STRING and the characters after it: native, Win32. */
const PROCESS_IMAGE_FILE_NAME = 27;
/** SECTION_IMAGE_INFORMATION of the process's own image. */
const PROCESS_IMAGE_INFORMATION = 37;
const PROCESS_IMAGE_FILE_NAME_WIN32 = 43;
const IMAGE_NAME_CLASSES = new Set([PROCESS_IMAGE_FILE_NAME, PROCESS_IMAGE_FILE_NAME_WIN32]);
/** PROCESS_PRIORITY_CLASS: whether it is in the foreground, and its class. */
const PROCESS_PRIORITY_CLASS = 18;
const PRIORITY_CLASS_NORMAL = 2;

/**
 * The process's execute flags: data runs as code, and that cannot be changed.
 * It is what this engine does -- no page refuses to execute -- told the way
 * a system whose DEP is always off tells it.
 */
const EXECUTE_FLAGS = 0x2 | 0x8;
const OBJECT_BASIC_INFORMATION = 0;
/** OBJECT_NAME_INFORMATION: the object's name in the object namespace. */
const OBJECT_NAME_INFORMATION = 1;

/**
 * OBJECT_BASIC_INFORMATION: attributes, granted access, the two counts, pool
 * usage, three reserved words, three lengths and the creation time.
 */
const OBJECT_BASIC = Object.freeze({
    GRANTED_ACCESS: 0x04,
    HANDLE_COUNT: 0x08,
    POINTER_COUNT: 0x0c,
    SIZE: 0x38,
});

const OBJECT_TYPES_INFORMATION = 3;
/** ObjectHandleFlagInformation: two BOOLEANs, Inherit and ProtectFromClose. */
const OBJECT_HANDLE_FLAG_INFORMATION = 4;

/**
 * OBJECT_TYPE_INFORMATION. Each entry's name follows it, and the next entry starts at the
 * name's maximum length rounded up to a pointer.
 */
const objectTypeInformation = layoutOf([['NAME_LENGTH', 'u16'], ['NAME_MAXIMUM', 'u16'],
    ['NAME_BUFFER', 'ptr'], ['COUNTS', 'u32', 12], ['INVALID_ATTRIBUTES', 'u32'],
    ['MAPPING', 'u32', 4], ['VALID_ACCESS', 'u32'], ['SECURED', 'u8'], ['COUNTED', 'u8'],
    ['TYPE_INDEX', 'u8'], [null, 'u8'], ['POOL', 'u32'], ['CHARGES', 'u32', 2]]);

/**
 * The object types the kernel has, in Windows XP's order. The list is the
 * answer to ObjectTypesInformation; nothing keeps per-type counts, and a
 * protection that walks it for DebugObject reads none.
 */
const OBJECT_TYPE_NAMES = Object.freeze([
    'Type', 'Directory', 'SymbolicLink', 'Token', 'Process', 'Thread', 'Job',
    'DebugObject', 'Event', 'EventPair', 'Mutant', 'Callback', 'Semaphore', 'Timer',
    'Profile', 'KeyedEvent', 'WindowStation', 'Desktop', 'Section', 'Key', 'Port',
    'WaitablePort', 'Adapter', 'Controller', 'Device', 'Driver', 'IoCompletion',
    'File', 'WmiGuid',
]);

/**
 * OBJECT_TYPES_INFORMATION at a guest address: the count, then each type.
 *
 * @param {number} at @param {4 | 8} width
 * @returns {Uint8Array}
 */
function objectTypes(at, width){
    const sizes = OBJECT_TYPE_NAMES.map(name=>
        Math.ceil(objectTypeSize(name, width) / width) * width);
    const struct = new Uint8Array(sizes.reduce((total, size)=>total + size, width));
    const port = bufferPort(struct, width);
    port.set32(0, OBJECT_TYPE_NAMES.length);
    let entry = width;
    OBJECT_TYPE_NAMES.forEach((name, index)=>{
        writeObjectType(port, entry, name, at);
        entry += sizes[index];
    });
    return struct;
}

const OBJECT_TYPE_INFORMATION = 2;

/** The handle table's kind of a DXGI shared resource's NT handle. */
export const SHARED_RESOURCE_HANDLE = 'dxgk-shared-resource';

/**
 * The kernel type of each kind of handle the handle table keeps that Windows
 * keeps as a kernel object. A kind not here (a find handle, an icon, a hook)
 * is no kernel object on Windows.
 *
 * @type {Readonly<Record<string, string>>}
 */
const KERNEL_TYPE_OF = Object.freeze({
    event: 'Event', mutex: 'Mutant', semaphore: 'Semaphore', timer: 'Timer',
    keyedevent: 'KeyedEvent', 'debug-object': 'DebugObject',
    file: 'File', pipe: 'File', 'pipe-read': 'File', 'pipe-write': 'File', mailslot: 'File',
    'mailslot-client': 'File', device: 'File', directory: 'File', socket: 'File',
    mapping: 'Section', process: 'Process', thread: 'Thread', 'process-thread': 'Thread',
    token: 'Token', job: 'Job', iocp: 'IoCompletion', key: 'Key',
    winstation: 'WindowStation', desktop: 'Desktop',
    [SHARED_RESOURCE_HANDLE]: 'DxgkSharedResource',
});

/**
 * A type's index, as ObjectTypesInformation numbers it: from two, a type the
 * list does not carry after the last of them.
 *
 * @param {string} name
 */
function typeIndexOf(name){
    const index = OBJECT_TYPE_NAMES.indexOf(name);
    return (index < 0 ? OBJECT_TYPE_NAMES.length : index) + 2;
}

/** An OBJECT_TYPE_INFORMATION's bytes with its name. @param {string} name @param {4 | 8} width */
const objectTypeSize = (name, width)=>objectTypeInformation.sizeOf(width) + (name.length + 1) * 2;

/**
 * One type's OBJECT_TYPE_INFORMATION in an answer, its name after it.
 *
 * @param {import('../../../system/port.js').Port} port  the answer's bytes
 * @param {number} entry  where in them @param {string} name
 * @param {number} at  the guest address the answer goes to
 */
function writeObjectType(port, entry, name, at){
    const TYPE = objectTypeInformation.at(port.pointerSize);
    const text = entry + TYPE.SIZE;
    port.set16(entry + TYPE.NAME_LENGTH, name.length * 2);
    port.set16(entry + TYPE.NAME_MAXIMUM, (name.length + 1) * 2);
    port.setPtr(entry + TYPE.NAME_BUFFER, at + text);
    // Windows numbers the types from two: zero and one are never a type.
    port.set8(entry + TYPE.TYPE_INDEX, typeIndexOf(name));
    for (let i = 0; i < name.length; i++)
    {
        port.set16(text + i * 2, name.charCodeAt(i));
    }
}

/** NtCurrentProcess() and NtCurrentThread(), which name without a table entry. */
const CURRENT_PROCESS = 0xffffffff;
/** The first argument was refused. */
const STATUS_INVALID_PARAMETER_1 = 0xc00000ef;
/** The most modules a walk of the loader's list visits: more than any process loads. */
const MAX_MODULES = 0x10000;

/**
 * The entries of PEB->Ldr's load-order list, first to last: every walk of
 * the loader's list goes through this one, bounded by what a process can
 * hold, so a list a program broke into a loop is not walked for ever.
 *
 * @param {{ u32: (address: number) => number }} guest  the process's memory
 * @param {number} peb  the process block, zero for none yet
 * @param {{ peb: { LDR: number }, ldr: { IN_LOAD_ORDER_MODULE_LIST: number },
 *     entry: { IN_LOAD_ORDER_LINKS: number } }} layout  `blockLayouts`'s
 */
export function* loadOrder(guest, peb, layout){
    if (peb === 0)
    {
        return;
    }
    const head = guest.u32(peb + layout.peb.LDR) + layout.ldr.IN_LOAD_ORDER_MODULE_LIST;
    for (let link = guest.u32(head), seen = 0; link !== head && link !== 0 && seen < MAX_MODULES;
        link = guest.u32(link), seen++)
    {
        yield link - layout.entry.IN_LOAD_ORDER_LINKS;
    }
}
/** The most a child is asked to write back for one query: no class is larger. */
const MAX_ASKED = 0x10000;
const CURRENT_THREAD = 0xfffffffe;

/** Facts about the machine this engine presents, not preferences. */
const PAGE_SIZE = 0x1000;
const ALLOCATION_GRANULARITY = 0x10000;
const MINIMUM_USER_ADDRESS = 0x00010000;
const MAXIMUM_USER_ADDRESS = 0x7ffeffff;

/**
 * The interval the system's clock ticks at, in hundreds of nanoseconds: a 64th
 * of a second, as Windows answers it on a PC (Wine's ntdll time.c). It is also
 * the coarsest timer resolution there is (`time.js`).
 */
export const CLOCK_TICK = 156_250;

/** The priority a process started from the shell runs at. */
const NORMAL_BASE_PRIORITY = 8;

/**
 * @typedef {Object} QueryHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {() => number} teb  The running thread's block, the route to the
 *           process block a program would take itself.
 * @property {() => number} [processBlock]  The process block, where no thread runs:
 *           a call a parent makes in its child (`cross-process.js`) runs between
 *           the child's turns, a suspended child's first thread never having run.
 * @property {{ base: number, size: number }} arena  The memory the process has.
 * @property {import('../kernel32/versions.js').WindowsVersion} [version]
 *           The machine's Windows, for the two fields the process block does
 *           not hold: the suite and the product type, which Windows keeps in
 *           the page the kernel shares with every process. Absent, the default.
 * @property {(handle: number) => string | null | { status: number }} [objectName]  The
 *           name a handle's object has in the object namespace (a file's under
 *           `\Device\HarddiskVolume1`), null for one nothing keeps a name for, or
 *           the status of an object whose name cannot be spelled (a pipe made with
 *           none: STATUS_OBJECT_PATH_INVALID)
 * @property {(handle: number) => string | null} [handleType]  What a handle
 *           names, or null when it names nothing. Without it NtQueryObject
 *           answers every handle as invalid.
 * @property {(handle: number) => number | null} [handleAccess]  The rights a
 *           handle was granted, null for every right (the handle table's
 *           `access`). Without it every handle has every right.
 * @property {(handle: number) => number | null} [handleFlags]  A handle's
 *           HANDLE_FLAG_* flags, null for no handle (the handle table's `flags`).
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {(child?: any) => { win32: string, native: string }} [imagePath]  The program's
 *           path, or a child's from its record, and as the object manager names it
 *           (`\\Device\\HarddiskVolume1\\...`): ProcessImageFileName's answers.
 *           Without it those classes are unknown.
 * @property {() => SystemProcess[]} [processes]  The processes a Toolhelp
 *           snapshot lists, this one first. Without it SystemProcessInformation
 *           is an unknown class.
 * @property {import('../kernel32/processor.js').Processors} processors  The
 *           process's processors and its affinity, kernel32's own.
 * @property {number} [pointerSize]  8 in a 64-bit process, whose thread and
 *           process blocks are the x64 ones; absent, 4.
 * @property {(handle: number) => any} [processOf]  The record a process handle
 *           names, this process's own included; null for a handle that names none.
 * @property {(record: any, call: import('../kernel32/cross-process.js').CrossCall)
 *     => Promise<import('../kernel32/cross-process.js').CrossAnswer | null> | null} [askChild]
 *           A call made in a child, answered there.
 * @property {VisitHandles} [visitHandles]  The handles this process holds,
 *           what SystemHandleInformation lists; without it the class is unknown.
 * @property {number} [processId]  This process's id, the owner of its handles.
 * @property {() => import('../kernel32/section-information.js').ImageSource | null}
 *           [imageInformation]  The mapped program image, null before it is placed.
 * @property {(child: any) => DebugState} [debugState]  Whether a debugger hears
 *           a process, through which debug object, and whether a process it
 *           starts is debugged with it (NoDebugInherit clear): this process's
 *           for null, else a child's, from its debugger's record of it.
 * @property {(object: any) => number} [openDebugObject]  A handle to a debug
 *           object, opened in this process.
 * @property {Record<number, SystemClass>} [systemClasses]  More classes of
 *           NtQuerySystemInformation, answered by the family whose state they
 *           read (the clock's and the zone's in time.js).
 */

/**
 * @typedef {{ debugged: boolean, object: any, inherit: boolean }} DebugState
 */

/**
 * A class of NtQuerySystemInformation another family answers: the bytes it
 * reads now, and whether a buffer of another size is refused outright
 * (`exact`) or given as much as fits (`partial`) - a structure Windows copies
 * a prefix of.
 *
 * @typedef {{ read: () => Uint8Array, exact?: boolean, partial?: boolean, head?: number,
 *     each?: number }}
 *     SystemClass  `head`: the bytes a buffer short of the whole is given, as Windows 7
 *     answers a short one (SYSTEM_CACHE_INFORMATION's three ULONGs); shorter than that,
 *     the head's length is the one told.
 */

/**
 * @typedef {{ id: number, parent: number, path: string, threads: number[] }} SystemProcess
 */

/**
 * @typedef {(each: (handle: number, type: string, object: any,
 *     access: number | null) => void) => void} VisitHandles
 */

/**
 * Write the handle table into the caller's range. The process owns
 * the handle table for this synchronous query, so the two walks see the
 * same entries. A size probe needs only the count.
 *
 * @param {VisitHandles} visit @param {number} owner
 * @param {(object: any) => number} addressOf @param {boolean} extended
 * @param {import('../common/guest.js').Guest} guest
 * @param {number} buffer @param {number} length @param {number} returned
 */
function systemHandleInformation(visit, owner, addressOf, extended, guest, buffer, length,
    returned)
{
    const width = guest.pointerSize;
    const ENTRY = (extended ? handleEntryEx : handleEntry).at(width);
    const { SIZE } = ENTRY;
    const HEADER = extended ? 2 * width : width;
    let count = 0;
    visit((_, type)=>{
        if (KERNEL_TYPE_OF[type] !== undefined)
        {
            count++;
        }
    });
    const needed = HEADER + count * SIZE;
    if (returned !== 0)
    {
        guest.set32(returned, needed);
    }
    if (length < needed)
    {
        return STATUS.INFO_LENGTH_MISMATCH;
    }
    if (buffer === 0)
    {
        return STATUS.ACCESS_VIOLATION;
    }
    guest.fill(buffer, 0, needed);
    guest.set32(buffer, count);
    let at = buffer + HEADER;
    visit((handle, kind, object, access)=>{
        const name = KERNEL_TYPE_OF[kind];
        if (name === undefined)
        {
            return;
        }
        const type = typeIndexOf(name);
        guest.setPtr(at + ENTRY.OBJECT, addressOf(object));
        guest.set32(at + ENTRY.OWNER, owner);
        if (extended)
        {
            guest.setPtr(at + ENTRY.HANDLE, handle);
            guest.set16(at + ENTRY.TYPE, type);
        }
        else
        {
            guest.set16(at + ENTRY.HANDLE, handle);
            guest.set8(at + ENTRY.TYPE, type);
        }
        guest.set32(at + ENTRY.ACCESS, access ?? everyRight(kind));
        at += SIZE;
    });
    return STATUS.SUCCESS;
}

/** The idle process starts every process list. */
const IDLE = { id: 0, parent: 0, path: '', threads: [0] };

/**
 * @param {SystemProcess} entry @param {number} start  first code unit of the file name
 * @param {4 | 8} width
 */
function processSize(entry, start, width){
    const fixed = systemProcess.sizeOf(width) + entry.threads.length * systemThread.sizeOf(width);
    return (fixed + (entry.path.length - start + 1) * 2 + 7) & ~7;
}

/**
 * The caller has already checked the complete length. Keep the image name
 * in the caller's entry behind its thread records, aligned for the next one.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} base
 * @param {SystemProcess[]} processes @param {number} length
 */
function writeProcesses(guest, base, processes, length){
    const SYSTEM_PROCESS = systemProcess.at(guest.pointerSize);
    const SYSTEM_THREAD = systemThread.at(guest.pointerSize);
    guest.fill(base, 0, length);
    let at = base;
    for (let index = -1; index < processes.length; index++)
    {
        const entry = index < 0 ? IDLE : processes[index];
        const start = entry.path.lastIndexOf('\\') + 1;
        const size = processSize(entry, start, guest.pointerSize);
        const priority = entry.id === 0 ? 0 : NORMAL_BASE_PRIORITY;
        const last = index === processes.length - 1;
        guest.set32(at + SYSTEM_PROCESS.NEXT_ENTRY_OFFSET, last ? 0 : size);
        guest.set32(at + SYSTEM_PROCESS.NUMBER_OF_THREADS, entry.threads.length);
        guest.set32(at + SYSTEM_PROCESS.BASE_PRIORITY, priority);
        guest.setPtr(at + SYSTEM_PROCESS.UNIQUE_PROCESS_ID, entry.id);
        guest.setPtr(at + SYSTEM_PROCESS.INHERITED_FROM_PROCESS_ID, entry.parent);
        let cursor = at + SYSTEM_PROCESS.SIZE;
        for (const thread of entry.threads)
        {
            guest.setPtr(cursor + SYSTEM_THREAD.CLIENT_PROCESS, entry.id);
            guest.setPtr(cursor + SYSTEM_THREAD.CLIENT_THREAD, thread);
            guest.set32(cursor + SYSTEM_THREAD.PRIORITY, priority);
            guest.set32(cursor + SYSTEM_THREAD.BASE_PRIORITY, priority);
            guest.set32(cursor + SYSTEM_THREAD.THREAD_STATE,
                entry.id === 0 ? THREAD_STATE_RUNNING : THREAD_STATE_WAITING);
            cursor += SYSTEM_THREAD.SIZE;
        }
        const units = entry.path.length - start;
        if (units > 0)
        {
            guest.set16(at + SYSTEM_PROCESS.IMAGE_NAME_LENGTH, units * 2);
            guest.set16(at + SYSTEM_PROCESS.IMAGE_NAME_MAXIMUM, (units + 1) * 2);
            guest.setPtr(at + SYSTEM_PROCESS.IMAGE_NAME, cursor);
            for (let i = 0; i < units; i++)
            {
                guest.set16(cursor + i * 2, entry.path.charCodeAt(start + i));
            }
        }
        at += size;
    }
}

/**
 * Builds the query half of the table: name -> { sig, handler }.
 *
 * All of these are stdcall, which is the bridge's default, so none of them
 * says so.
 *
 * @param {QueryHost} host
 */
export function createQueryFunctions(host){
    const { guest } = host;
    const imageSize = sectionImage.sizeOf(guest.pointerSize);
    const machine = host.version ?? windowsVersion();
    const processors = host.processors;
    const layout = blockLayouts(host.pointerSize);
    const { pointer: pointerBytes, teb: TEB, peb: PEB, entry: ENTRY } = layout;
    const PROCESS_BASIC = processBasic.at(host.pointerSize);
    const SYSTEM_BASIC = systemBasic.at(pointerBytes);
    const width = guest.pointerSize;

    /**
     * A PROCESS_BASIC_INFORMATION at `at`, the affinity and priority this process's.
     *
     * @param {number} at
     * @param {{ exit: number, peb: number, id: number, parent: number }} answer
     */
    const writeBasic = (at, { exit, peb, id, parent })=>{
        guest.fill(at, 0, PROCESS_BASIC.SIZE);
        guest.set32(at + PROCESS_BASIC.EXIT_STATUS, exit);
        guest.setPtr(at + PROCESS_BASIC.PEB_BASE_ADDRESS, peb);
        guest.setPtr(at + PROCESS_BASIC.AFFINITY_MASK, processors.processMask());
        guest.set32(at + PROCESS_BASIC.BASE_PRIORITY, NORMAL_BASE_PRIORITY);
        guest.setPtr(at + PROCESS_BASIC.PROCESS_ID, id);
        guest.setPtr(at + PROCESS_BASIC.PARENT_PROCESS_ID, parent);
    };

    /** The address each object is said to be at, given as it is first asked. */
    const objectAddresses = new WeakMap();
    let nextObjectAddress = OBJECT_ADDRESS_BASE;
    /** @param {any} object */
    const addressOf = object=>{
        if (object === null || (typeof object !== 'object' && typeof object !== 'function'))
        {
            return 0;
        }
        let address = objectAddresses.get(object);
        if (address === undefined)
        {
            address = nextObjectAddress;
            nextObjectAddress += 8;
            objectAddresses.set(object, address);
        }
        return address;
    };

    /** @param {number} at @param {number} value */
    const writeU32If = (at, value)=>{
        if (at !== 0)
        {
            guest.set32(at, value);
        }
    };

    /**
     * A UNICODE_STRING and its characters after it, terminated, as a name is
     * answered (OBJECT_NAME_INFORMATION, ProcessImageFileName): an empty one
     * has no buffer; a buffer too short for both is refused with the size it
     * needs.
     *
     * @param {string} text @param {number} buffer @param {number} length
     * @param {number} returnLength
     */
    const writeName = (text, buffer, length, returnLength)=>{
        const head = 2 * width;
        const size = head + (text.length > 0 ? (text.length + 1) * 2 : 0);
        writeU32If(returnLength, size);
        if (length < size || buffer === 0)
        {
            return STATUS.INFO_LENGTH_MISMATCH;
        }
        guest.fill(buffer, 0, head);
        if (text.length > 0)
        {
            guest.set16(buffer, text.length * 2);
            guest.set16(buffer + 2, (text.length + 1) * 2);
            guest.setPtr(buffer + width, buffer + head);
            guest.writeWide(buffer + head, text);
        }
        return STATUS.SUCCESS;
    };

    /**
     * OBJECT_NAME_INFORMATION: the object's name, an empty one where nothing
     * keeps it.
     *
     * @param {number} handle @param {number} buffer @param {number} length
     * @param {number} returnLength
     */
    const objectNameOf = (handle, buffer, length, returnLength)=>{
        const name = host.objectName?.(handle) ?? null;
        if (name !== null && typeof name === 'object')
        {
            return name.status;
        }
        if (name === null)
        {
            host.divergence?.('NtQueryObject', `the name of a ${host.handleType?.(handle)}`
                + ' handle is not kept: none answered');
        }
        return writeName(name ?? '', buffer, length, returnLength);
    };

    /** @returns {number} the process block, or zero when there is none yet */
    const peb = ()=>{
        const block = host.processBlock?.() ?? 0;
        if (block !== 0)
        {
            return wholeAddress(block);
        }
        const teb = host.teb() >>> 0;
        return teb === 0 ? 0 : guest.ptr(teb + TEB.PEB);
    };

    /**
     * NtQueryInformationProcess of a child: asked of the child, on its own
     * pseudo-handle, its answer's bytes written here; or, the child gone,
     * its basic information from its record.
     *
     * @param {any} child @param {number} wanted
     * @param {number} buffer @param {number} length @param {number} returned
     * @returns {number | Promise<number>}
     */
    const childInformation = (child, wanted, buffer, length, returned)=>{
        const asked = child.completed || length > MAX_ASKED ? null
            : host.askChild?.(child, { call: 'NtQueryInformationProcess', args: [CURRENT_PROCESS,
                wanted, buffer === 0 ? 0 : { out: length }, length,
                returned === 0 ? 0 : { out: 4 }] }) ?? null;
        if (asked !== null)
        {
            return asked.then(answer=>{
                if (!answer)
                {
                    return recorded(child, wanted, buffer, length, returned);
                }
                if (answer.outs[2] && buffer !== 0)
                {
                    guest.setBytes(buffer, answer.outs[2]);
                }
                if (answer.outs[4] && returned !== 0)
                {
                    guest.setBytes(returned, answer.outs[4]);
                }
                return answer.result >>> 0;
            });
        }
        return recorded(child, wanted, buffer, length, returned);
    };

    /**
     * A debug class of a process (`DEBUG_CLASSES`), answered as the kernel
     * answers it, from the record its debugger keeps (`debugState`) - this
     * process's own for null - and never from what would suit a program that
     * asks: ProcessDebugPort is -1 while a debugger hears the process, else 0;
     * ProcessDebugObjectHandle a new handle to its debug object, else 0 and
     * STATUS_PORT_NOT_SET; ProcessDebugFlags 1 unless the process was started
     * with DEBUG_ONLY_THIS_PROCESS or attached to, which a detach does not
     * undo. The kernel probes before anything (Wine's ntdll info.c
     * test_query_process_debug_port, _object_handle, _flags): a misaligned
     * buffer is STATUS_DATATYPE_MISALIGNMENT, one it cannot reach, or a
     * return length it cannot, STATUS_ACCESS_VIOLATION; then the length: a
     * ULONG's for the flags, a pointer's for the port and the handle.
     *
     * @param {any} child @param {number} wanted
     * @param {number} buffer @param {number} length @param {number} returned
     */
    const debugInformation = (child, wanted, buffer, length, returned)=>{
        if (length > 0 && buffer % 4 !== 0)
        {
            return STATUS.DATATYPE_MISALIGNMENT;
        }
        // A probe changes nothing: what is there is written back.
        if (length > 0)
        {
            guest.copy(buffer, buffer, length);
        }
        if (returned !== 0)
        {
            guest.copy(returned, returned, 4);
        }
        const wide = wanted === PROCESS_DEBUG_FLAGS ? 4 : width;
        if (length !== wide)
        {
            return STATUS.INFO_LENGTH_MISMATCH;
        }
        const state = /** @type {NonNullable<QueryHost['debugState']>} */ (host.debugState)(child);
        writeU32If(returned, wide);
        if (wanted === PROCESS_DEBUG_PORT)
        {
            guest.setIptr(buffer, state.debugged ? -1 : 0);
            return STATUS.SUCCESS;
        }
        if (wanted === PROCESS_DEBUG_FLAGS)
        {
            writeU32If(buffer, state.inherit ? 1 : 0);
            return STATUS.SUCCESS;
        }
        if (!state.debugged || !state.object || !host.openDebugObject)
        {
            guest.setPtr(buffer, 0);
            return STATUS_PORT_NOT_SET;
        }
        guest.setPtr(buffer, host.openDebugObject(state.object));
        return STATUS.SUCCESS;
    };

    /**
     * ProcessImageFileName and its Win32 form, of this process or a child's record.
     *
     * @param {any} child @param {number} wanted
     * @param {number} buffer @param {number} length @param {number} returned
     */
    const imageName = (child, wanted, buffer, length, returned)=>{
        const paths = host.imagePath?.(child);
        return paths ? writeName(wanted === PROCESS_IMAGE_FILE_NAME ? paths.native : paths.win32,
            buffer, length, returned) : STATUS.INVALID_INFO_CLASS;
    };

    /**
     * ProcessPriorityClass: every process here runs at the normal class, as
     * GetPriorityClass answers, and none is told apart as the foreground one.
     *
     * @param {number} buffer @param {number} length @param {number} returned
     */
    const priorityClass = (buffer, length, returned)=>{
        writeU32If(returned, 2);
        if (length !== 2)
        {
            return STATUS.INFO_LENGTH_MISMATCH;
        }
        guest.set8(buffer, 0);
        guest.set8(buffer + 1, PRIORITY_CLASS_NORMAL);
        return STATUS.SUCCESS;
    };

    /**
     * What this process knows of a child it cannot ask. An ended one keeps its
     * name and priority class; its image went with its memory.
     *
     * @param {any} child @param {number} wanted
     * @param {number} buffer @param {number} length @param {number} returned
     */
    const recorded = (child, wanted, buffer, length, returned)=>{
        if (IMAGE_NAME_CLASSES.has(wanted))
        {
            return imageName(child, wanted, buffer, length, returned);
        }
        if (wanted === PROCESS_PRIORITY_CLASS)
        {
            return priorityClass(buffer, length, returned);
        }
        if (wanted === PROCESS_IMAGE_INFORMATION && child.completed)
        {
            return length === imageSize ? STATUS.PROCESS_IS_TERMINATING
                : STATUS.INFO_LENGTH_MISMATCH;
        }
        if (wanted !== PROCESS_BASIC_INFORMATION)
        {
            return STATUS.INVALID_INFO_CLASS;
        }
        writeU32If(returned, PROCESS_BASIC.SIZE);
        if (length < PROCESS_BASIC.SIZE || buffer === 0)
        {
            return STATUS.INFO_LENGTH_MISMATCH;
        }
        // STILL_ACTIVE is STATUS_PENDING, for one that has not ended.
        writeBasic(buffer, { exit: child.exitCode ?? STATUS.PENDING, peb: 0,
            id: (child.id ?? 0) >>> 0, parent: (child.parentId ?? 0) >>> 0 });
        return STATUS.SUCCESS;
    };

    /**
     * The version a process block holds, as the comparison reads one; the
     * suite and product type are the machine's, which the block does not hold.
     *
     * @param {number} block
     * @returns {import('../kernel32/versions.js').ComparedVersion}
     */
    const versionIn = block=>{
        const buildAndPack = guest.u32(block + PEB.OS_BUILD_NUMBER);
        return {
            major: guest.u32(block + PEB.OS_MAJOR_VERSION),
            minor: guest.u32(block + PEB.OS_MINOR_VERSION),
            build: buildAndPack & 0xffff,
            platformId: guest.u32(block + PEB.OS_PLATFORM_ID),
            servicePackMajor: buildAndPack >>> 24,
            servicePackMinor: buildAndPack >>> 16 & 0xff,
            suiteMask: machine.suiteMask,
            productType: machine.productType,
        };
    };

    return {
        /**
         * Whether paths past MAX_PATH are taken without the long-path prefix:
         * Windows 10's default, the LongPathsEnabled value unset, is FALSE.
         */
        RtlAreLongPathsEnabled: { sig: 'BOOLEAN RtlAreLongPathsEnabled(void)', handler: ()=>0 },

        /**
         * The loaded module whose image holds the address, as its entry in
         * PEB->Ldr's load-order list; none, STATUS_NO_MORE_ENTRIES.
         */
        LdrFindEntryForAddress: {
            sig: 'NTSTATUS LdrFindEntryForAddress(PVOID Address, PLDR_DATA_TABLE_ENTRY *Entry)',
            /** @param {number[]} args */
            handler: ([address, out])=>{
                const block = peb();
                if (block === 0 || wholeAddress(out) === 0)
                {
                    return STATUS.INVALID_PARAMETER;
                }
                const wanted = wholeAddress(address);
                for (const entry of loadOrder(guest, block, layout))
                {
                    const base = guest.ptr(entry + ENTRY.DLL_BASE);
                    if (wanted >= base && wanted - base < guest.u32(entry + ENTRY.SIZE_OF_IMAGE))
                    {
                        guest.setPtr(wholeAddress(out), entry);
                        return STATUS.SUCCESS;
                    }
                }
                return STATUS.NO_MORE_ENTRIES;
            },
        },

        /**
         * The size field says which of the two structures the caller allocated,
         * so an unrecognised one means writing past the end of something and
         * nothing is written at all.
         */
        RtlGetVersion: {
            sig: 'NTSTATUS RtlGetVersion(PRTL_OSVERSIONINFOW lpVersionInformation)',
            /** @param {number[]} args */
            handler: ([pointer])=>{
                const at = wholeAddress(pointer);
                const declared = guest.u32(at + OSVERSIONINFO.SIZE_FIELD);
                if (declared !== OSVERSIONINFOW_SIZE && declared !== OSVERSIONINFOEXW_SIZE)
                {
                    return STATUS.INVALID_PARAMETER;
                }
                const block = peb();
                if (block === 0)
                {
                    // Zeros here would read as a version older than any Windows,
                    // and a program that checks a minimum would refuse to run on
                    // the strength of a structure nobody filled in.
                    return STATUS.UNSUCCESSFUL;
                }

                // Built whole and written from the second field on, so the
                // caller's own size field survives untouched.
                const struct = new Uint8Array(declared);
                const view = new DataView(struct.buffer);
                const version = versionIn(block);
                view.setUint32(OSVERSIONINFO.MAJOR, version.major, true);
                view.setUint32(OSVERSIONINFO.MINOR, version.minor, true);
                view.setUint32(OSVERSIONINFO.BUILD, version.build, true);
                view.setUint32(OSVERSIONINFO.PLATFORM, version.platformId, true);
                // The rest of szCSDVersion stays zeroed rather than whatever
                // the caller left there.
                const csdLength = Math.min(guest.u32(block + PEB.CSD_VERSION) & 0xffff,
                    (CSD_VERSION_CHARACTERS - 1) * 2);
                const csdText = guest.ptr(block + PEB.CSD_VERSION + pointerBytes);
                if (declared === OSVERSIONINFOEXW_SIZE)
                {
                    view.setUint16(OSVERSIONINFO.SERVICE_PACK_MAJOR, version.servicePackMajor,
                        true);
                    view.setUint16(OSVERSIONINFO.SERVICE_PACK_MINOR, version.servicePackMinor,
                        true);
                    view.setUint16(OSVERSIONINFO.SUITE_MASK, version.suiteMask, true);
                    view.setUint8(OSVERSIONINFO.PRODUCT_TYPE, version.productType);
                }
                guest.setBytes(at + 4, struct.subarray(4));
                if (csdLength > 0 && csdText !== 0)
                {
                    guest.copy(at + OSVERSIONINFO.CSD_VERSION, csdText, csdLength);
                }
                return STATUS.SUCCESS;
            },
        },

        /**
         * VerifyVersionInfo's comparison against the version RtlGetVersion
         * answers: the machine's own, where kernel32's compares against what
         * the program is told. The request's size field is not read, as
         * VerifyVersionInfo does not read it.
         */
        RtlVerifyVersionInfo: {
            sig: 'NTSTATUS RtlVerifyVersionInfo(PRTL_OSVERSIONINFOEXW VersionInfo, '
                + 'ULONG TypeMask, ULONGLONG ConditionMask)',
            /** @param {number[]} args */
            handler: ([pointer, typeMask, maskLow, maskHigh])=>{
                const block = peb();
                if (block === 0)
                {
                    return STATUS.UNSUCCESSFUL;
                }
                const at = wholeAddress(pointer);
                const extended = at + OSVERSIONINFO.SERVICE_PACK_MAJOR;
                const answer = verifyVersion(versionIn(block), {
                    major: guest.u32(at + OSVERSIONINFO.MAJOR),
                    minor: guest.u32(at + OSVERSIONINFO.MINOR),
                    build: guest.u32(at + OSVERSIONINFO.BUILD),
                    platformId: guest.u32(at + OSVERSIONINFO.PLATFORM),
                    servicePackMajor: guest.u16(extended),
                    servicePackMinor: guest.u16(extended + 2),
                    suiteMask: guest.u16(extended + 4),
                    productType: guest.u8(extended + 6),
                }, typeMask, BigInt(maskLow >>> 0) | BigInt(maskHigh >>> 0) << 32n);
                if (answer === 'met')
                {
                    return STATUS.SUCCESS;
                }
                return answer === 'invalid' ? STATUS.INVALID_PARAMETER : STATUS.REVISION_MISMATCH;
            },
        },

        /**
         * The length a class needs is reported whether or not the buffer was big
         * enough, because that is the two-call protocol every caller of this uses:
         * ask with nothing, allocate, ask again.
         */
        NtQuerySystemInformation: {
            sig: 'NTSTATUS NtQuerySystemInformation(SYSTEM_INFORMATION_CLASS Sys'
                + 'temInformationClass, PVOID SystemInformation, ULONG Sys'
                + 'temInformationLength, PULONG ReturnLength)',
            /** @param {number[]} args */
            handler: ([infoClass, buffer, length, returnLength])=>{
                // The kernel probes the buffer for a ULONG's alignment before it
                // reads the class: a misaligned one is refused, nothing written.
                if ((length >>> 0) !== 0 && (buffer & 3) !== 0)
                {
                    return STATUS.DATATYPE_MISALIGNMENT;
                }
                if ((infoClass >>> 0) === SYSTEM_PROCESS_INFORMATION && host.processes)
                {
                    // What the Toolhelp snapshot is built on. A process walker
                    // told the class is unknown concludes it is being kept from
                    // looking.
                    const processes = host.processes();
                    let needed = processSize(IDLE, 0, width);
                    for (const entry of processes)
                    {
                        needed += processSize(entry, entry.path.lastIndexOf('\\') + 1, width);
                    }
                    writeU32If(wholeAddress(returnLength), needed);
                    if ((length >>> 0) < needed || wholeAddress(buffer) === 0)
                    {
                        return STATUS.INFO_LENGTH_MISMATCH;
                    }
                    writeProcesses(guest, wholeAddress(buffer), processes, needed);
                    return STATUS.SUCCESS;
                }
                const extended = (infoClass >>> 0) === SYSTEM_EXTENDED_HANDLE_INFORMATION;
                if ((extended || (infoClass >>> 0) === SYSTEM_HANDLE_INFORMATION)
                    && host.visitHandles)
                {
                    return systemHandleInformation(host.visitHandles, host.processId ?? 0,
                        addressOf, extended, guest, wholeAddress(buffer), length >>> 0,
                        wholeAddress(returnLength));
                }
                const other = host.systemClasses?.[infoClass >>> 0];
                if (other)
                {
                    const whole = other.read();
                    const given = length >>> 0;
                    const short = other.head !== undefined && given < whole.length;
                    // Records of `each` bytes: as many as there is room for.
                    const room = other.each ? Math.max(1, Math.floor(given / other.each)) : 0;
                    const bytes = short ? whole.subarray(0, other.head)
                        : other.each ? whole.subarray(0, room * other.each) : whole;
                    const fits = other.partial ? given <= bytes.length
                        : other.exact ? given === bytes.length : given >= bytes.length;
                    if (!fits)
                    {
                        writeU32If(wholeAddress(returnLength), other.partial ? 0 : bytes.length);
                        return STATUS.INFO_LENGTH_MISMATCH;
                    }
                    if (wholeAddress(buffer) === 0 && given !== 0)
                    {
                        return STATUS.ACCESS_VIOLATION;
                    }
                    const written = other.partial ? bytes.subarray(0, given) : bytes;
                    if (written.length > 0)
                    {
                        guest.setBytes(wholeAddress(buffer), written);
                    }
                    writeU32If(wholeAddress(returnLength), written.length);
                    return STATUS.SUCCESS;
                }
                // The emulated and the native views of the basic structure are
                // the basic structure itself in a process of the machine's width.
                if (!BASIC_CLASSES.has(infoClass >>> 0))
                {
                    return STATUS.INVALID_INFO_CLASS;
                }
                // The basic structure is asked for at its exact size; one the
                // right size with nowhere to go is the kernel's probe failing.
                if ((length >>> 0) !== SYSTEM_BASIC.SIZE)
                {
                    writeU32If(wholeAddress(returnLength), SYSTEM_BASIC.SIZE);
                    return STATUS.INFO_LENGTH_MISMATCH;
                }
                if (wholeAddress(buffer) === 0)
                {
                    return STATUS.ACCESS_VIOLATION;
                }
                writeU32If(wholeAddress(returnLength), SYSTEM_BASIC.SIZE);

                const struct = new Uint8Array(SYSTEM_BASIC.SIZE);
                const port = bufferPort(struct, width);
                port.set32(SYSTEM_BASIC.TIMER_RESOLUTION, CLOCK_TICK);
                port.set32(SYSTEM_BASIC.PAGE_SIZE, PAGE_SIZE);
                // What the process actually has, not a figure chosen to look
                // generous: a program sizes a cache from this, and one told about
                // memory that is not there allocates until it fails.
                const pages = Math.floor(host.arena.size / PAGE_SIZE);
                port.set32(SYSTEM_BASIC.PHYSICAL_PAGES, pages);
                port.set32(SYSTEM_BASIC.LOWEST_PHYSICAL_PAGE, pages === 0 ? 0 : 1);
                port.set32(SYSTEM_BASIC.HIGHEST_PHYSICAL_PAGE, pages);
                port.set32(SYSTEM_BASIC.ALLOCATION_GRANULARITY,
                    ALLOCATION_GRANULARITY);
                port.setPtr(SYSTEM_BASIC.MINIMUM_USER_ADDRESS,
                    MINIMUM_USER_ADDRESS);
                port.setPtr(SYSTEM_BASIC.MAXIMUM_USER_ADDRESS,
                    MAXIMUM_USER_ADDRESS);
                // The machine's processors, whatever the process is narrowed to.
                port.setPtr(SYSTEM_BASIC.ACTIVE_PROCESSORS, processors.systemMask());
                port.set8(SYSTEM_BASIC.PROCESSOR_COUNT, processors.count());
                guest.setBytes(wholeAddress(buffer), struct);
                return STATUS.SUCCESS;
            },
        },

        /**
         * SystemFileCacheInformation sets the bounds of the system's file cache, which a
         * program of the period asks to lift before it streams its data. The files here
         * are read through the volume, which keeps no cache a program could bound, so a
         * well-formed request is taken and changes nothing; any other class is one this
         * engine has no system setting for.
         */
        NtSetSystemInformation: {
            sig: 'NTSTATUS NtSetSystemInformation(SYSTEM_INFORMATION_CLASS SystemInformationClass, '
                + 'PVOID SystemInformation, ULONG SystemInformationLength)',
            /** @param {number[]} args */
            handler: ([infoClass, buffer, length])=>{
                if ((infoClass >>> 0) !== SYSTEM_FILECACHE_INFORMATION)
                {
                    return STATUS.INVALID_INFO_CLASS;
                }
                if ((length >>> 0) !== fileCache.sizeOf(width))
                {
                    return STATUS.INFO_LENGTH_MISMATCH;
                }
                return wholeAddress(buffer) === 0 ? STATUS.ACCESS_VIOLATION : STATUS.SUCCESS;
            },
        },

        /**
         * A handle to a child is answered by the child, about itself, where it
         * runs; one that has ended, or that the run cannot ask, from what this
         * process knows of it (`recorded`), the block it had gone with it.
         */
        NtQueryInformationProcess: {
            sig: 'NTSTATUS NtQueryInformationProcess(HANDLE ProcessHandle, '
                + 'PROCESSINFOCLASS ProcessInformationClass, PVOID ProcessInformation, '
                + 'ULONG ProcessInformationLength, PULONG ReturnLength)',
            /** @param {number[]} args */
            handler: ([handle, infoClass, buffer, length, returnLength])=>{
                const wanted = wholeAddress(infoClass);
                const named = (handle >>> 0) === CURRENT_PROCESS ? null
                    : host.processOf?.(handle >>> 0) ?? null;
                // The run's record of this process is this process too.
                const child = named && !named.current && named.id !== host.processId ? named : null;
                const needed = LIMITED_PROCESS_CLASSES.has(wanted)
                    ? PROCESS_QUERY_LIMITED_INFORMATION : PROCESS_QUERY_INFORMATION;
                const refused = (handle >>> 0) === CURRENT_PROCESS ? null
                    : named === null ? host.handleType?.(handle >>> 0)
                        ? STATUS.OBJECT_TYPE_MISMATCH : STATUS.INVALID_HANDLE
                        : allows(host.handleAccess?.(handle >>> 0) ?? null, needed) ? null
                            : STATUS.ACCESS_DENIED;
                // Windows checks the class, then a fixed-size class's length, then
                // the handle and its rights (Wine's info.c 1860, 2115,
                // test_query_process_image_file_name).
                if (refused !== null)
                {
                    const fixed = new Map([[PROCESS_BASIC_INFORMATION, PROCESS_BASIC.SIZE],
                        [PROCESS_IMAGE_INFORMATION, imageSize], [PROCESS_PRIORITY_CLASS, 2],
                        [PROCESS_DEBUG_PORT, width], [PROCESS_DEBUG_OBJECT_HANDLE, width],
                        [PROCESS_DEBUG_FLAGS, 4], [PROCESS_EXECUTE_FLAGS, 4]]);
                    if (!fixed.has(wanted) && !IMAGE_NAME_CLASSES.has(wanted))
                    {
                        return STATUS.INVALID_INFO_CLASS;
                    }
                    return (length >>> 0) < (fixed.get(wanted) ?? 0)
                        ? STATUS.INFO_LENGTH_MISMATCH : refused;
                }
                if (DEBUG_CLASSES.has(wanted) && host.debugState)
                {
                    return debugInformation(child, wanted,
                        wholeAddress(buffer), length >>> 0, wholeAddress(returnLength));
                }
                if (child)
                {
                    return childInformation(child, wanted, wholeAddress(buffer), length >>> 0,
                        wholeAddress(returnLength));
                }
                if (wanted === PROCESS_BASIC_INFORMATION)
                {
                    writeU32If(wholeAddress(returnLength), PROCESS_BASIC.SIZE);
                    if ((length >>> 0) < PROCESS_BASIC.SIZE || buffer === 0)
                    {
                        return STATUS.INFO_LENGTH_MISMATCH;
                    }
                    const teb = host.teb() >>> 0;
                    // A process that has not exited has no exit status, and both
                    // interfaces spell that as the same number: Win32 calls it
                    // STILL_ACTIVE, the native side STATUS_PENDING. The id is
                    // the process's own, whichever thread runs or none: a call
                    // its parent makes in it runs between its threads' turns.
                    // The process list names this process first, with the
                    // process that started it; 0 where none did.
                    writeBasic(wholeAddress(buffer), { exit: STATUS.PENDING, peb: peb(),
                        id: host.processId ?? (teb === 0 ? 0 : guest.u32(teb + TEB.PROCESS_ID)),
                        parent: (host.processes?.()[0]?.parent ?? 0) >>> 0 });
                    return STATUS.SUCCESS;
                }
                if (wanted === PROCESS_DEBUG_PORT || wanted === PROCESS_EXECUTE_FLAGS)
                {
                    // Without the debugger's record no debugger is known: the
                    // port is none, as it is for a process nothing debugs.
                    const size = wanted === PROCESS_DEBUG_PORT ? width : 4;
                    writeU32If(wholeAddress(returnLength), size);
                    if ((length >>> 0) < size || buffer === 0)
                    {
                        return STATUS.INFO_LENGTH_MISMATCH;
                    }
                    guest.fill(wholeAddress(buffer), 0, size);
                    // No debugger is attached, and that is the truth rather than
                    // an evasion: this is asked by code that means to behave
                    // differently under one, and it would find none.
                    writeU32If(wholeAddress(buffer),
                        wanted === PROCESS_EXECUTE_FLAGS ? EXECUTE_FLAGS : 0);
                    return STATUS.SUCCESS;
                }
                const information = wanted === PROCESS_IMAGE_INFORMATION
                    ? host.imageInformation?.() ?? null : null;
                if (information)
                {
                    if ((length >>> 0) !== imageSize)
                    {
                        return STATUS.INFO_LENGTH_MISMATCH;
                    }
                    const at = wholeAddress(buffer);
                    const returned = wholeAddress(returnLength);
                    if (!at)
                    {
                        return STATUS.ACCESS_VIOLATION;
                    }
                    guest.assertRange?.(at, imageSize, 'write');
                    if (returned)
                    {
                        // This API takes PULONG even in a 64-bit process.
                        guest.assertRange?.(returned, 4, 'write');
                    }
                    writeImageInformation(guest, at, information);
                    writeU32If(returned, imageSize);
                    return STATUS.SUCCESS;
                }
                if (IMAGE_NAME_CLASSES.has(wanted))
                {
                    return imageName(null, wanted, wholeAddress(buffer), length >>> 0,
                        wholeAddress(returnLength));
                }
                if (wanted === PROCESS_PRIORITY_CLASS)
                {
                    return priorityClass(wholeAddress(buffer), length >>> 0,
                        wholeAddress(returnLength));
                }
                return STATUS.INVALID_INFO_CLASS;
            },
        },

        /**
         * The running thread's error mode, in RTL_SEM_* bits, from its block,
         * where SetThreadErrorMode keeps it too.
         */
        RtlGetThreadErrorMode: {
            sig: 'DWORD RtlGetThreadErrorMode(void)',
            handler: ()=>{
                const teb = host.teb() >>> 0;
                return teb === 0 ? 0 : guest.u32(teb + TEB.HARD_ERROR_MODE);
            },
        },
        RtlSetThreadErrorMode: {
            sig: 'NTSTATUS RtlSetThreadErrorMode(DWORD mode, LPDWORD oldmode)',
            /** @param {number[]} args */
            handler: ([mode, old])=>{
                if (((mode >>> 0) & ~RTL_THREAD_ERROR_MODES) !== 0)
                {
                    return STATUS_INVALID_PARAMETER_1;
                }
                const teb = host.teb() >>> 0;
                if (teb === 0)
                {
                    return STATUS.UNSUCCESSFUL;
                }
                writeU32If(wholeAddress(old), guest.u32(teb + TEB.HARD_ERROR_MODE));
                writeU32If(teb + TEB.HARD_ERROR_MODE, mode >>> 0);
                return STATUS.SUCCESS;
            },
        },

        /**
         * The affinity is SetProcessAffinityMask's. The execute flags are
         * permanent, so changing them is refused as Windows refuses a permanent
         * policy. Every other class is taken and kept nowhere, and says so.
         */
        NtSetInformationProcess: {
            sig: 'NTSTATUS NtSetInformationProcess(HANDLE ProcessHandle, '
                + 'PROCESSINFOCLASS ProcessInformationClass, PVOID ProcessInformation, '
                + 'ULONG ProcessInformationLength)',
            /** @param {number[]} args */
            handler: ([, infoClass, information, length])=>{
                const wanted = wholeAddress(infoClass);
                if (wanted === PROCESS_EXECUTE_FLAGS)
                {
                    return STATUS.ACCESS_DENIED;
                }
                if (wanted === PROCESS_AFFINITY_MASK)
                {
                    if (length !== pointerBytes)
                    {
                        return STATUS.INFO_LENGTH_MISMATCH;
                    }
                    return processors.setProcessMask(guest.ptr(information))
                        ? processors.answer('NtSetInformationProcess', STATUS.SUCCESS)
                        : STATUS.INVALID_PARAMETER;
                }
                host.divergence?.('NtSetInformationProcess',
                    `information class ${wanted} is taken and ignored`);
                return STATUS.SUCCESS;
            },
        },

        /**
         * The basic class, the type of the object a handle names, and the
         * list of object types. The basic class answers the rights the
         * handle was granted, as the handle table keeps them; the table does
         * not count how many handles share an object, so the counts are one,
         * and that is said. The types are the system's and name
         * no handle: Windows ignores the one given, and a protection asks with
         * NULL and takes a refusal for a debugger hiding its objects.
         */
        NtQueryObject: {
            sig: 'NTSTATUS NtQueryObject(HANDLE Handle, OBJECT_INFORMATION_CLASS Class, '
                + 'PVOID Information, ULONG Length, PULONG ReturnLength)',
            /** @param {number[]} args */
            handler: ([handle, infoClass, buffer, length, returnLength])=>{
                if ((infoClass >>> 0) === OBJECT_TYPES_INFORMATION)
                {
                    const types = objectTypes(wholeAddress(buffer), width);
                    writeU32If(wholeAddress(returnLength), types.length);
                    if ((length >>> 0) < types.length || buffer === 0)
                    {
                        return STATUS.INFO_LENGTH_MISMATCH;
                    }
                    guest.setBytes(wholeAddress(buffer), types);
                    return STATUS.SUCCESS;
                }
                const named = wholeAddress(handle);
                if ((infoClass >>> 0) === OBJECT_HANDLE_FLAG_INFORMATION && host.handleFlags)
                {
                    // A pseudo-handle has none, as GetHandleInformation answers.
                    const flags = named === CURRENT_PROCESS || named === CURRENT_THREAD ? null
                        : host.handleFlags(named);
                    if (flags === null)
                    {
                        return STATUS.INVALID_HANDLE;
                    }
                    writeU32If(wholeAddress(returnLength), 2);
                    if ((length >>> 0) < 2 || buffer === 0)
                    {
                        return STATUS.INFO_LENGTH_MISMATCH;
                    }
                    guest.set16(wholeAddress(buffer), (flags & 1) | (flags >>> 1 & 1) << 8);
                    return STATUS.SUCCESS;
                }
                if (named !== CURRENT_PROCESS && named !== CURRENT_THREAD
                    && (host.handleType?.(named) ?? null) === null)
                {
                    return STATUS.INVALID_HANDLE;
                }
                const kind = named === CURRENT_PROCESS ? 'process'
                    : named === CURRENT_THREAD ? 'thread' : host.handleType?.(named) ?? '';
                if ((infoClass >>> 0) === OBJECT_TYPE_INFORMATION)
                {
                    const name = KERNEL_TYPE_OF[kind];
                    if (!name)
                    {
                        host.divergence?.('NtQueryObject',
                            `a ${kind} handle is no kernel object; its type is refused`);
                        return STATUS.INVALID_HANDLE;
                    }
                    const struct = new Uint8Array(objectTypeSize(name, width));
                    writeObjectType(bufferPort(struct, width), 0, name, wholeAddress(buffer));
                    writeU32If(wholeAddress(returnLength), struct.length);
                    if ((length >>> 0) < struct.length || buffer === 0)
                    {
                        return STATUS.INFO_LENGTH_MISMATCH;
                    }
                    guest.setBytes(wholeAddress(buffer), struct);
                    return STATUS.SUCCESS;
                }
                if ((infoClass >>> 0) === OBJECT_NAME_INFORMATION && host.objectName)
                {
                    return objectNameOf(named, wholeAddress(buffer), length >>> 0,
                        wholeAddress(returnLength));
                }
                if ((infoClass >>> 0) !== OBJECT_BASIC_INFORMATION)
                {
                    host.divergence?.('NtQueryObject',
                        `information class ${infoClass >>> 0} is refused`);
                    return STATUS.INVALID_INFO_CLASS;
                }
                writeU32If(wholeAddress(returnLength), OBJECT_BASIC.SIZE);
                if ((length >>> 0) < OBJECT_BASIC.SIZE || buffer === 0)
                {
                    return STATUS.INFO_LENGTH_MISMATCH;
                }
                const struct = new Uint8Array(OBJECT_BASIC.SIZE);
                const view = new DataView(struct.buffer);
                const granted = named === CURRENT_PROCESS || named === CURRENT_THREAD ? null
                    : host.handleAccess?.(named) ?? null;
                view.setUint32(OBJECT_BASIC.GRANTED_ACCESS, granted ?? everyRight(kind), true);
                view.setUint32(OBJECT_BASIC.HANDLE_COUNT, 1, true);
                view.setUint32(OBJECT_BASIC.POINTER_COUNT, 1, true);
                guest.setBytes(wholeAddress(buffer), struct);
                host.divergence?.('NtQueryObject',
                    'handle and reference counts are not kept; one handle answered');
                return STATUS.SUCCESS;
            },
        },

        /**
         * What a crash reporter or a debugger front end asks for. No thread
         * is opened by id, so it is refused as an unsupported request and
         * says so; the program that asked for a diagnostic goes on without it.
         */
        NtOpenThread: {
            sig: 'NTSTATUS NtOpenThread(PHANDLE Thread, ACCESS_MASK Access, '
                + 'POBJECT_ATTRIBUTES Attributes, PCLIENT_ID Client)',
            handler: ()=>{
                host.divergence?.('NtOpenThread', 'a thread cannot be opened by id; refused');
                return STATUS.NOT_IMPLEMENTED;
            },
        },
    };
}

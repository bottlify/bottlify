/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program asks about the machine it is running on, the calendar, and the
 * handles it holds: the processor and page size, the two time formats Windows
 * keeps and the conversions between them, whether a pointer can be touched, and
 * what kind of thing a handle names.
 *
 * These sit together because none of them is large enough to be its own subject
 * and all of them are answered from the same three things -- the clock, the
 * handle table, and a decision about what machine to claim to be.
 *
 * The claim is deliberate: a 4 KiB page, a 64 KiB allocation granularity, a
 * Pentium-class x86, and a processor for each executor the process runs its
 * threads on. A program branches on all four -- a thread pool sizes itself
 * from the processor count, an allocator rounds to the granularity -- so the
 * answer has to be one a program of this era knows what to do with rather
 * than one that flatters the host.
 */

import { struct, union } from '../../../system/layout.js';
import { bufferPort, guestFields, verifyGuestRange } from '../../../system/port.js';
import { lstrcpyCode, lstrcpyLongCode, lstrlenCode, lstrlenLongCode } from './lstr.js';
import { assemble } from '../msvcrt/guest-code.js';
import { COMPILED as FILE_CODE } from './file-guest.calls.js';
import { createCodeOverHandles } from './handle-table.js';
import { createWin9xFunctions } from './win9x.js';
import { askChild, isChildThread, threadArg } from './cross-process.js';
import { accessibleSpan } from './process-memory.js';
import { createProgramGuest } from '../common/guest.js';
import { blockLayouts } from './teb.js';
import { setSystemTime, systemTimeToMs } from './filetime.js';
import { formatMessageText, messageArguments } from './format-message.js';
import { systemMessage } from './system-messages.js';
import { compareAscii } from './collation.js';
import { compareStrings, encodeAnsi } from './locale.js';
import { THREAD_ERROR_MODES, fromRtlMode, toRtlMode } from './error-mode.js';
import { probed } from '../ntdll/probe.js';
import { STATUS } from '../ntdll/status.js';
import { countOf, highestUserAddress, wholeAddress } from '../common/pointers.js';

const STATUS_SUCCESS = STATUS.SUCCESS;
const STATUS_ACCESS_VIOLATION = STATUS.ACCESS_VIOLATION;
const STATUS_NOT_IMPLEMENTED = STATUS.NOT_IMPLEMENTED;
import { HANDLE_STDERR, HANDLE_STDIN } from './console.js';
import {
    GROUP_AFFINITY, PROCESSOR_CACHES, PROCESSOR_FEATURES, PROCESSOR_LEVEL, PROCESSOR_REVISION,
} from './processor.js';

/** Error codes this file can produce. */
const ERROR_CALL_NOT_IMPLEMENTED = 120;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_SUCCESS = 0;
const ERROR_INVALID_HANDLE = 6;
/** TerminateProcess on a process that has already ended. */
const ERROR_ACCESS_DENIED = 5;

/** sizeof(SYSTEMTIME). */
const SYSTEMTIME_SIZE = 16;

/**
 * SYSTEM_INFO for a pointer of `size` bytes: 36 bytes in a 32-bit process, 48
 * in a 64-bit one, where the two addresses and the processor mask widen.
 *
 * @param {number} size
 */
const systemInfoLayout = size=>({
    MINIMUM_ADDRESS: 8,
    MAXIMUM_ADDRESS: 8 + size,
    ACTIVE_MASK: 8 + 2 * size,
    PROCESSORS: 8 + 3 * size,
    PROCESSOR_TYPE: 12 + 3 * size,
    GRANULARITY: 16 + 3 * size,
    LEVEL: 20 + 3 * size,
    REVISION: 22 + 3 * size,
    SIZE: 24 + 3 * size,
});

/**
 * SYSTEM_LOGICAL_PROCESSOR_INFORMATION: the processor mask, the relationship, and a 16-byte
 * union - a core's flags, a node's number, or a cache's CACHE_DESCRIPTOR.
 */
const CACHE_FIELDS = /** @type {const} */ ([['LEVEL', 'u8'], ['ASSOCIATIVITY', 'u8'],
    ['LINE_SIZE', 'u16'], ['CACHE_SIZE', 'u32'], ['TYPE', 'u32']]);
const logicalProcessor = struct([['PROCESSOR_MASK', 'ptr'], ['RELATIONSHIP', 'u32'],
    [null, union([CACHE_FIELDS, [null, 'u64', 2]])]]);
/** LOGICAL_PROCESSOR_RELATIONSHIP. */
const RELATION_PROCESSOR_CORE = 0;
const RELATION_NUMA_NODE = 1;
const RELATION_CACHE = 2;
const RELATION_PROCESSOR_PACKAGE = 3;
const RELATION_GROUP = 4;
/** RelationAll, which the extended form takes for every kind. */
const RELATION_ALL = 0xffff;
/**
 * SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX's records: Relationship and Size, then the kind's
 * structure, a core's, package's and node's alike to their mask.
 */
const RECORD_HEAD = /** @type {const} */ ([['RELATIONSHIP', 'u32'], ['SIZE_OF', 'u32']]);
const affineRecord = struct([...RECORD_HEAD, [null, 'u8', 22], ['GROUP_COUNT', 'u16'],
    [null, GROUP_AFFINITY]]);
const cacheRecord = struct([...RECORD_HEAD, [null, struct(CACHE_FIELDS)], [null, 'u8', 18],
    ['GROUP_COUNT', 'u16'], [null, GROUP_AFFINITY]]);
const groupRecord = struct([...RECORD_HEAD, ['MAXIMUM_GROUPS', 'u16'],
    ['ACTIVE_GROUPS', 'u16'], [null, 'u8', 20], ['MAXIMUM_PROCESSORS', 'u8'],
    ['ACTIVE_PROCESSORS', 'u8'], [null, 'u8', 38], ['ACTIVE_MASK', 'ptr']]);
/** PROCESSOR_CACHE_TYPE, by the kind leaf 4 names. */
const CACHE_TYPES = Object.freeze({ unified: 0, instruction: 1, data: 2 });

/** The machine claimed. See the note above. */
const PROCESSOR_ARCHITECTURE_INTEL = 0;
const PROCESSOR_INTEL_PENTIUM = 586;
/** What a 64-bit process is told: the same processor, as x64 Windows names it. */
const PROCESSOR_ARCHITECTURE_AMD64 = 9;
const PROCESSOR_AMD_X8664 = 8664;
const PAGE_SIZE = 0x1000;
const ALLOCATION_GRANULARITY = 0x10000;
const MINIMUM_APPLICATION_ADDRESS = 0x00010000;

/** What GetFileType answers. */
const FILE_TYPE_UNKNOWN = 0x0000;
const FILE_TYPE_DISK = 0x0001;
const FILE_TYPE_CHAR = 0x0002;
const FILE_TYPE_PIPE = 0x0003;

/** Reported for a process that has not exited. */
const STILL_ACTIVE = 259;

/** The pseudo-handle for the running process; -1 on every Windows. */
const CURRENT_PROCESS = 0xffffffff;
/** Where a 64-bit Windows keeps its 32-bit system libraries. */
const WOW64_DIRECTORY = 'C:\\WINDOWS\\SysWOW64';
/** The machines a process here runs on, as an image header names them. */
const IMAGE_FILE_MACHINE_I386 = 0x14c;
const IMAGE_FILE_MACHINE_AMD64 = 0x8664;
/** What a process that does not run from an app package is answered by the package calls. */
const APPMODEL_ERROR_NO_PACKAGE = 15700;

/** 100ns units between the FILETIME epoch (1601-01-01) and the Unix one. */
const FILETIME_AT_UNIX_EPOCH = 116_444_736_000_000_000n;

/**
 * The relative thread priorities a process of the normal class may set: idle,
 * lowest, below normal, normal, above normal, highest, time-critical. The gaps
 * belong to the realtime class and are refused as a parameter, as they are on
 * Windows.
 */
const THREAD_PRIORITIES = new Set([-15, -2, -1, 0, 1, 2, 15]);
const THREAD_PRIORITY_ERROR_RETURN = 0x7fffffff;

/**
 * MulDiv's code, stdcall: the product in EDX:EAX from `imul`, its magnitude
 * and the divisor's taken with the quotient's sign kept in ESI, half the
 * divisor added, then `div` -- after the check that the quotient fits a word,
 * so it cannot fault -- and -1 for a divisor of 0 or a magnitude past
 * 2^31 - 1.
 */
export const MULDIV_CODE = assemble([
    [0x53, 0x56],                                   // push ebx; push esi
    [0x8b, 0x4c, 0x24, 0x14],                       // mov ecx, [esp+20]: the divisor
    [0x85, 0xc9],                                   // test ecx, ecx
    { jump: [0x74], to: 'fail', short: true },      // jz
    [0x8b, 0x44, 0x24, 0x0c],                       // mov eax, [esp+12]
    [0xf7, 0x6c, 0x24, 0x10],                       // imul dword [esp+16]
    [0x89, 0xd6, 0x31, 0xce],                       // mov esi, edx; xor esi, ecx: the sign
    [0x85, 0xd2],                                   // test edx, edx
    { jump: [0x79], to: 'product', short: true },   // jns
    [0xf7, 0xda, 0xf7, 0xd8, 0x83, 0xda, 0x00],     // neg edx; neg eax; sbb edx, 0
    'product',
    [0x85, 0xc9],                                   // test ecx, ecx
    { jump: [0x79], to: 'divisor', short: true },   // jns
    [0xf7, 0xd9],                                   // neg ecx
    'divisor',
    [0x89, 0xcb, 0xd1, 0xeb],                       // mov ebx, ecx; shr ebx, 1: the half
    [0x01, 0xd8, 0x83, 0xd2, 0x00],                 // add eax, ebx; adc edx, 0
    [0x39, 0xca],                                   // cmp edx, ecx
    { jump: [0x73], to: 'fail', short: true },      // jae: no word holds the quotient
    [0xf7, 0xf1],                                   // div ecx
    [0x85, 0xc0],                                   // test eax, eax
    { jump: [0x78], to: 'fail', short: true },      // js: past 2^31 - 1
    [0x85, 0xf6],                                   // test esi, esi
    { jump: [0x79], to: 'done', short: true },      // jns
    [0xf7, 0xd8],                                   // neg eax
    'done',
    [0x5e, 0x5b, 0xc2, 0x0c, 0x00],                 // pop esi; pop ebx; ret 12
    'fail',
    [0x83, 0xc8, 0xff],                             // or eax, -1
    [0x5e, 0x5b, 0xc2, 0x0c, 0x00],
]);

/**
 * MulDiv's x86-64: the same rounding over the whole product in a register, whose
 * magnitude of at most 2^62 and half the divisor cannot overflow one.
 */
export const MULDIV_LONG_CODE = assemble([
    [0x45, 0x85, 0xc0],                             // test r8d, r8d: the divisor
    { jump: [0x74], to: 'fail', short: true },      // jz
    [0x48, 0x63, 0xc1, 0x48, 0x63, 0xd2],           // movsxd rax, ecx; movsxd rdx, edx
    [0x48, 0x0f, 0xaf, 0xc2],                       // imul rax, rdx
    [0x49, 0x63, 0xc8],                             // movsxd rcx, r8d
    [0x49, 0x89, 0xc1, 0x49, 0x31, 0xc9],           // mov r9, rax; xor r9, rcx: the sign
    [0x48, 0x89, 0xc2],                             // mov rdx, rax
    [0x48, 0xf7, 0xd8, 0x48, 0x0f, 0x48, 0xc2],     // neg rax; cmovs rax, rdx: its magnitude
    [0x48, 0x89, 0xca],                             // mov rdx, rcx
    [0x48, 0xf7, 0xd9, 0x48, 0x0f, 0x48, 0xca],     // neg rcx; cmovs rcx, rdx
    [0x48, 0x89, 0xca, 0x48, 0xd1, 0xea],           // mov rdx, rcx; shr rdx, 1: the half
    [0x48, 0x01, 0xd0],                             // add rax, rdx
    [0x31, 0xd2, 0x48, 0xf7, 0xf1],                 // xor edx, edx; div rcx
    [0x48, 0x3d, 0xff, 0xff, 0xff, 0x7f],           // cmp rax, 2^31 - 1
    { jump: [0x77], to: 'fail', short: true },      // ja
    [0x4d, 0x85, 0xc9],                             // test r9, r9
    { jump: [0x79], to: 'done', short: true },      // jns
    [0x48, 0xf7, 0xd8],                             // neg rax
    'done',
    [0xc3],                                         // ret
    'fail',
    [0x48, 0x83, 0xc8, 0xff, 0xc3],                 // or rax, -1; ret
]);

/**
 * MulDiv's answer, as its code computes it.
 *
 * @param {number} number @param {number} numerator @param {number} denominator
 */
export function mulDiv(number, numerator, denominator){
    const divisor = BigInt(denominator | 0);
    if (divisor === 0n)
    {
        return -1 >>> 0;
    }
    const product = BigInt(number | 0) * BigInt(numerator | 0);
    const magnitude = ((product < 0n ? -product : product) + (divisor < 0n ? -divisor
        : divisor) / 2n) / (divisor < 0n ? -divisor : divisor);
    if (magnitude > 0x7fffffffn)
    {
        return -1 >>> 0;
    }
    return Number(BigInt.asUintN(32, product < 0n !== divisor < 0n ? -magnitude : magnitude));
}

/** GetCurrentThread hands out this, and it is -2 on every Windows. */
const CURRENT_THREAD = 0xfffffffe;

/** The FormatMessage flags that change what it does. */
const FORMAT_MESSAGE_ALLOCATE_BUFFER = 0x00000100;
const FORMAT_MESSAGE_IGNORE_INSERTS = 0x00000200;
const FORMAT_MESSAGE_FROM_STRING = 0x00000400;
const FORMAT_MESSAGE_FROM_SYSTEM = 0x00001000;
const FORMAT_MESSAGE_ARGUMENT_ARRAY = 0x00002000;
const FORMAT_MESSAGE_FROM_HMODULE = 0x00000800;
const FORMAT_MESSAGE_MAX_WIDTH_MASK = 0x000000ff;
/** FormatMessageA writes no message this long or longer. */
const ANSI_MESSAGE_LIMIT = 32767;
const ERROR_NO_WORK_DONE = 235;
/** lstrcmpi's CompareString flag. */
const NORM_IGNORECASE = 0x00000001;
const ERROR_MR_MID_NOT_FOUND = 317;
const ERROR_RESOURCE_TYPE_NOT_FOUND = 1813;

/**
 * How far a string argument is read before it is taken for a pointer that is
 * not one. Nothing in the lstr family bounds a string -- a program hands
 * lstrcpy a whole script it just read from its archive -- so the bound is a
 * whole address space away, and an unterminated buffer ends at the fault the
 * family already survives.
 */
const MAX_STRING = 0x7fffffff;

/** Codes this surface can also report. */
const ERROR_INVALID_PARAMETER = 87;
const ERROR_NOT_ENOUGH_MEMORY = 8;
/** A pointer the call cannot write through. */
const ERROR_NOACCESS = 998;

/**
 * SetThreadExecutionState's requests: the system, the display, a user, and
 * whether the request lasts. These four are the whole of what Windows XP
 * takes; away mode came later and is refused here as it is there.
 */
const ES_SYSTEM_REQUIRED = 0x00000001;
const ES_DISPLAY_REQUIRED = 0x00000002;
const ES_USER_PRESENT = 0x00000004;
const ES_CONTINUOUS = 0x80000000;
const EXECUTION_STATES = ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED | ES_USER_PRESENT
    | ES_CONTINUOUS;

/**
 * @typedef {Object} SystemHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {() => number} systemTimeMs   Guest wall clock, milliseconds since 1970.
 * @property {(code: number) => void} setLastError
 * @property {(module: number, language: number, id: number) => string | null} [findMessage]
 *     A module's own message table's text for an id (RtlFindMessage), the
 *     process's image for module 0; null where it has none.
 * @property {(handle: number, type?: string) => any} resolveHandle
 * @property {(handle: number) => string | null} [handleType]  what kind of object a handle is
 * @property {() => any} currentThread
 * @property {(thread: any, relative: number) => void} setThreadPriority
 * @property {import('./cross-process.js').AskHost['askChild']} [askChild]
 *           A call made in a child, for the exit code of one of its threads.
 * @property {(thread: any, code: number) => void} [setLastErrorFor]
 * @property {(code: number) => void} exit
 * @property {() => any} park
 * @property {(bytes: number) => number} [allocate]
 *           Guest memory, for the one caller that asks for it:
 *           FormatMessage with FORMAT_MESSAGE_ALLOCATE_BUFFER. Without
 *           it that one flag is refused and everything else works.
 * @property {number} [ramTop]  Where guest RAM ends. With it lstrlen and lstrcpy in
 *           both widths are guest code (`lstr.js`), for the pointers it can read
 *           without a fault.
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {(thread: any, result: number) => void} [wake]
 * @property {(address: number) =>
 *     { base: number, size: number, access?: string } | null | undefined} [regionAt]
 *        The memory layer's region at an address: what IsBadWritePtr asks a
 *        region's declared access of.
 * @property {import('./process-memory.js').PageState} [pageState]
 *        VirtualQuery's state and protection of the page at an address
 *        (heap.js `PAGE_STATE`): an image's read-only section, a page
 *        VirtualProtect took write access from.
 *           Ends a thread's wait with its answer: how a thread waiting on a
 *           child another one terminates goes on. Without it that thread
 *           stays waiting.
 * @property {(child: any, code: number) => void} [finishChild]
 *           A child that ended without running: its exit code, and its event
 *           set. Absent, the code alone, where nothing waits on an event.
 * @property {(child: any, code: number) => boolean} [terminateChild]
 *           Ends a child that is running beside this process, with the code:
 *           false where the run cannot reach it.
 * @property {import('./processor.js').Processors} processors  The process's
 *           processors, which every other interface that counts them shares.
 * @property {() => number | null} [handleTable]  the handles' words (`handle-table.js`)
 * @property {(bytes: number, faults?: import('./code-arena.js').Faults) => number} [allocateCode]
 *           Room for the guest's own GetFileType; absent, it stays a host call.
 * @property {number} [pointerSize]  8 in a 64-bit process, whose SYSTEM_INFO
 *           is laid out for it and names the x64 processor; absent, 4.
 * @property {boolean} [machine64]  The machine is a 64-bit Windows (`roadmap/x64.md`,
 *           WOW64): a 32-bit process on it runs under WOW64, and the WOW64
 *           directory is there. Absent, a 32-bit Windows.
 * @property {{ disabled: () => number, set: (disabled: number) => void }} [fsRedirection]
 *           The calling thread's file system redirection under WOW64
 *           (`wow64-files.js`): whether it turned it off, and turning it.
 * @property {(process: any) => number | null | Promise<number | null>} [imageBitsOf]
 *           Whether another process's image is a 32- or a 64-bit one, read off
 *           its headers; null when it cannot be read.
 */

/**
 * An image's width off its first bytes: the PE signature at the header's
 * offset, then the optional header's magic -- 0x10b a 32-bit image's,
 * 0x20b a 64-bit one's. Null for what is not a PE image.
 *
 * @param {Uint8Array} head  the file's first bytes, its headers among them
 * @returns {32 | 64 | null}
 */
export function imageBits(head){
    if (head.length < 0x40 || head[0] !== 0x4d || head[1] !== 0x5a)
    {
        return null;
    }
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const at = view.getUint32(0x3c, true);
    if (at + 26 > head.length || view.getUint32(at, true) !== 0x4550)
    {
        return null;
    }
    const magic = view.getUint16(at + 24, true);
    return magic === 0x20b ? 64 : magic === 0x10b ? 32 : null;
}

/**
 * @template {Record<string, unknown>} T
 * @param {T} table @param {string[]} names
 * @returns {Partial<T>}
 */
const pick = (table, names)=>/** @type {Partial<T>} */ (
    Object.fromEntries(names.map(name=>[name, table[name]])));

/**
 * @param {SystemHost} host
 */
export function createSystemFunctions(host){
    const { guest } = host;
    const { pageState } = host;
    /** What a handler that survives a fault reads and writes through. */
    const program = pageState ? createProgramGuest(guest, (address, length, write)=>
        accessibleSpan(pageState, address, length, write)) : { ...guest, begin: ()=>{} };
    const processors = host.processors;

    /**
     * What SetErrorMode last recorded. Nothing reads it but the next call, and
     * that is enough: the save-and-restore pattern a caller uses depends only on
     * getting back what it put in.
     */
    let errorMode = 0;

    /**
     * The lstr family catches the fault a bad pointer raises and answers NULL:
     * Windows wraps each of them in an exception handler, and programs of the
     * era lean on it -- a pointer that is -1 or garbage is handed to lstrcpy
     * and the NULL is what they test for. Raised through to the machine, the
     * same call stops the program with a fault it was written to survive.
     *
     * @template {number[]} A
     * @param {(args: A) => number} handler
     * @returns {(args: A) => number}
     */
    const survivesFault = handler=>args=>{
        program.begin();
        try
        {
            return handler(args);
        }
        catch (e){
            void e;
            host.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
    };

    /**
     * An lstr export as guest code, handing to its handler what the code
     * does not read; and its x86-64 for a 64-bit process.
     *
     * @param {(at: number, trap: number, top: number) => Uint8Array} make
     * @param {(top: number) => Uint8Array} makeLong
     */
    const lstrCode = (make, makeLong)=>(host.ramTop
        ? {
            /**
             * @this {{ argBytes?: number, sig?: string, handler: Function }}
             * @param {import('../msvcrt/guest-code.js').CodeBuilder} builder
             */
            code(builder){
                const trap = builder.register({
                    convention: 'stdcall', sig: this.sig,
                    handler: this.handler,
                });
                const code = make(0, 0, /** @type {number} */ (host.ramTop));
                builder.jump(code.length - 4, trap);
                return code;
            },
            /**
             * @this {{ argBytes?: number, sig?: string, handler: Function }}
             * @param {import('../msvcrt/guest-code.js').CodeBuilder} builder
             */
            long(builder){
                const trap = builder.register({
                    convention: 'stdcall', sig: this.sig,
                    handler: this.handler,
                });
                const code = makeLong(/** @type {number} */ (host.ramTop));
                builder.jump(code.length - 4, trap);
                return code;
            },
        }
        : {});

    /**
     * A terminated string copied, \`count\` units of it at most, and a
     * terminator of its width after: the bytes as they are, in either width,
     * as the lstr copies move them. Answers the units copied.
     *
     * @param {number} to @param {number} from @param {boolean} wide @param {number} [count]
     */
    const copyString = (to, from, wide, count = MAX_STRING)=>{
        const size = wide ? 2 : 1;
        const length = program.stringByteLength(from, wide, Math.min(MAX_STRING, count) * size);
        program.copy(to, from, length);
        if (wide)
        {
            program.set16(to + length, 0);
        }
        else
        {
            program.set8(to + length, 0);
        }
        return length / size;
    };

    /**
     * The idle cycle counts' answer: the length a processor's ULONG64 each
     * takes, then the counts when there is room for them.
     *
     * @param {number} length @param {number} buffer
     */
    const idleCycleTime = (length, buffer)=>{
        if (length === 0)
        {
            host.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        const needed = processors.count() * 8;
        if (buffer === 0)
        {
            if (guest.u32(length) === 0)
            {
                guest.set32(length, needed);
            }
            return 1;
        }
        const room = guest.u32(length);
        guest.set32(length, needed);
        if (room < needed)
        {
            host.setLastError(ERROR_INSUFFICIENT_BUFFER);
            return 0;
        }
        guest.fill(buffer, 0, needed);
        return 1;
    };

    /**
     * lstrcmp in one form: the sign of CompareString's answer.
     *
     * @param {string} sig
     * @param {boolean} wide @param {number} flags
     */
    const lstrcmpOf = (sig, wide, flags)=>{
        const unit = wide ? 2 : 1;
        const read = (/** @type {number} */ at)=>program.text(wholeAddress(at), wide,
            MAX_STRING * unit);
        const handler = survivesFault((/** @type {number[]} */ [first, second])=>{
            if ((first >>> 0) === 0 || (second >>> 0) === 0)
            {
                return Math.sign((first >>> 0 === 0 ? 0 : 1) - (second >>> 0 === 0 ? 0 : 1));
            }
            return compareAscii(program, wholeAddress(first), -1, wholeAddress(second), -1, unit,
                flags) ?? compareStrings(read(first), read(second), flags) - 2;
        });
        return { sig, handler };
    };

    /**
     * What SetThreadExecutionState holds for each thread, by its record; a
     * call with no thread to name is the process's own, under this map.
     *
     * @type {WeakMap<object, number>}
     */
    const executionStates = new WeakMap();

    /**
     * FormatMessageA and FormatMessageW: one body, the width of the source,
     * the inserts and the buffer the only difference.
     *
     * The text is formatted by `format-message.js`. What is Windows' here is
     * the buffer: with FORMAT_MESSAGE_ALLOCATE_BUFFER the pointer is NULL
     * until there is a message to point at; FormatMessageW writes as it goes,
     * so a message cut short by an error leaves what was formatted (with no
     * terminator), one the buffer cannot hold leaves as much as fits,
     * terminated, and an empty one an empty string; FormatMessageA writes
     * only a whole message, and none of 32767 characters or more. A va_list
     * is advanced past the arguments read, as the caller's own va_arg would.
     *
     * @param {boolean} wide
     */
    const formatMessage = wide=>({
        sig: 'DWORD FormatMessage(DWORD dwFlags, LPCVOID lpSource, DWORD dwMessageId, '
            + 'DWORD dwLanguageId, LPVOID lpBuffer, DWORD nSize, va_list *Arguments)',
        /** @param {number[]} args */
        handler: survivesFault(([flags, source, messageId, language, bufferAt, size,
            argumentsAt])=>{
            const [buffer, given] = [bufferAt, argumentsAt].map(wholeAddress);
            const asked = flags >>> 0;
            const allocating = (asked & FORMAT_MESSAGE_ALLOCATE_BUFFER) !== 0;
            if (allocating && buffer !== 0)
            {
                program.setPtr(buffer, 0);
            }
            if ((asked & (FORMAT_MESSAGE_FROM_STRING | FORMAT_MESSAGE_FROM_HMODULE
                | FORMAT_MESSAGE_FROM_SYSTEM)) === 0)
            {
                host.setLastError(ERROR_INVALID_PARAMETER);
                return 0;
            }
            if (buffer === 0 && (wide || !allocating))
            {
                host.setLastError(wide ? ERROR_INVALID_PARAMETER : ERROR_INSUFFICIENT_BUFFER);
                return 0;
            }
            if (buffer === 0)
            {
                host.setLastError(ERROR_NOT_ENOUGH_MEMORY);
                return 0;
            }
            /** @type {string | null} */
            let format;
            if ((asked & FORMAT_MESSAGE_FROM_STRING) !== 0)
            {
                if ((source >>> 0) === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                format = program.text(wholeAddress(source), wide, MAX_STRING * (wide ? 2 : 1));
            }
            else
            {
                // The module's own table first, then the system's when both
                // are asked, as Windows looks.
                format = (asked & FORMAT_MESSAGE_FROM_HMODULE) !== 0
                    ? host.findMessage?.(source >>> 0, language >>> 0, messageId >>> 0) ?? null
                    : null;
                if (format === null && (asked & FORMAT_MESSAGE_FROM_SYSTEM) !== 0)
                {
                    format = systemMessage(messageId >>> 0);
                }
                if (format === null)
                {
                    host.setLastError((asked & FORMAT_MESSAGE_FROM_SYSTEM) !== 0
                        ? ERROR_MR_MID_NOT_FOUND : ERROR_RESOURCE_TYPE_NOT_FOUND);
                    return 0;
                }
            }

            const array = (asked & FORMAT_MESSAGE_ARGUMENT_ARRAY) !== 0;
            const list = given === 0 || array ? given : program.ptr(given);
            const room = allocating ? Infinity : (size >>> 0) - 1;
            const { text, error, reads } = formatMessageText(format, {
                wide,
                ignoreInserts: (asked & FORMAT_MESSAGE_IGNORE_INSERTS) !== 0,
                width: asked & FORMAT_MESSAGE_MAX_WIDTH_MASK,
                args: given === 0 ? null : messageArguments(program, list, array),
                readString: (address, wideString)=>program.text(address, wideString,
                    MAX_STRING * (wideString ? 2 : 1)),
                room: wide ? room : Infinity,
            });
            if (!array && given !== 0 && reads > 0)
            {
                program.setPtr(given, list + reads * program.pointerSize);
            }

            const unit = wide ? 2 : 1;
            const length = wide ? text.length : encodeAnsi(text).length;
            /**
             * Writes the first `count` characters, and a terminator when asked.
             *
             * @param {number} address @param {number} count @param {boolean} terminated
             */
            const put = (address, count, terminated)=>program.setText(address, text, wide,
                count + (terminated ? 1 : 0), terminated);
            if (error === ERROR_INVALID_PARAMETER || (!wide && length >= ANSI_MESSAGE_LIMIT))
            {
                if (wide && !allocating && text.length > 0)
                {
                    put(buffer, Math.min(text.length, (size >>> 0)), false);
                }
                host.setLastError(ERROR_INVALID_PARAMETER);
                return 0;
            }
            if (allocating)
            {
                if (length === 0)
                {
                    host.setLastError(ERROR_NO_WORK_DONE);
                    return 0;
                }
                const address = host.allocate?.(Math.max(length + 1, size >>> 0) * unit) ?? 0;
                if (address === 0)
                {
                    host.setLastError(ERROR_NOT_ENOUGH_MEMORY);
                    return 0;
                }
                put(address, length, true);
                program.setPtr(buffer, address);
                return length;
            }
            if (error === ERROR_INSUFFICIENT_BUFFER || length + 1 > (size >>> 0))
            {
                if (wide && (size >>> 0) > 0)
                {
                    put(buffer, (size >>> 0) - 1, true);
                }
                host.setLastError(ERROR_INSUFFICIENT_BUFFER);
                return 0;
            }
            if (length === 0)
            {
                if (wide)
                {
                    put(buffer, 0, true);
                }
                host.setLastError(ERROR_NO_WORK_DONE);
                return 0;
            }
            put(buffer, length, true);
            return length;
        }),
    });

    /** @param {number} address @param {number} length */
    const readable = (address, length)=>{
        try
        {
            verifyGuestRange(guest, address, Math.max(length, 1));
            return true;
        }
        catch (e){
            void e;
            return false;
        }
    };

    /**
     * Whether `length` bytes from `address` can be read - or, with `write`,
     * written - by the pages' protection as VirtualQuery answers it and by
     * the memory layer's regions. Zero bytes always can.
     *
     * @param {number} address @param {number} length @param {boolean} write
     */
    const accessible = (address, length, write)=>{
        if (length === 0)
        {
            return true;
        }
        if (address === 0 || !readable(address, length))
        {
            return false;
        }
        if (host.pageState && accessibleSpan(host.pageState, address, length, write) < length)
        {
            return false;
        }
        if (!write || !host.regionAt)
        {
            return true;
        }
        for (let at = address; at < address + length;)
        {
            const region = host.regionAt(at);
            if (!region)
            {
                return true;
            }
            if (region.access !== undefined && !region.access.includes('w'))
            {
                return false;
            }
            at = region.base + region.size;
        }
        return true;
    };

    /**
     * Whether a string can be read to its terminator, or to a count of
     * characters, without leaving mapped memory.
     *
     * @param {number} address @param {number} count @param {1 | 2} width
     */
    const stringReadable = (address, count, width)=>{
        if (address === 0)
        {
            return false;
        }
        try
        {
            guest.stringByteLength(address, width === 2, count * width);
            return true;
        }
        catch (e){
            void e;
            return false;
        }
    };

    /** @param {number} handle @param {string} [type] */
    const object = (handle, type)=>{
        try
        {
            return host.resolveHandle(handle >>> 0, type);
        }
        catch (e){
            void e;
            return null;
        }
    };

    /**
     * The thread a handle names, which is most often the caller's own through
     * the pseudo-handle: a program sets its priority on itself far more
     * often than on a thread it holds a real handle to.
     *
     * @param {number} handle
     */
    const thread = handle=>((handle >>> 0) === CURRENT_THREAD
        ? host.currentThread()
        : object(handle, 'thread'));

    /** The thread block at the process's width. */
    const TEB = blockLayouts(host.pointerSize).teb;
    /** The calling thread's block, where its error mode is; 0 for none. */
    const ownBlock = ()=>(host.currentThread()?.tebAddress ?? 0) >>> 0;
    /** @returns {number} the calling thread's error mode, in ntdll's bits */
    const threadErrorMode = ()=>{
        const block = ownBlock();
        return block === 0 ? 0
            : guest.u32(block + TEB.HARD_ERROR_MODE);
    };
    /** @param {number} mode  in ntdll's bits */
    const setThreadErrorMode = mode=>{
        const block = ownBlock();
        if (block !== 0)
        {
            guest.set32(block + TEB.HARD_ERROR_MODE, mode);
        }
    };

    /** @param {number} address @returns {bigint} */
    const readFileTime = address=>{
        return guest.u64(address);
    };

    /** @param {number} address @param {bigint} value */
    const writeFileTime = (address, value)=>guest.set64(address, value);

    /**
     * The FILETIME of the SYSTEMTIME at an address, or null when it names no
     * moment: a year before 1601, a month, day or time of day out of range.
     *
     * @param {number} address
     */
    const filetimeFrom = address=>{
        const milliseconds = systemTimeToMs(guestFields(guest, address, SYSTEMTIME_SIZE));
        return milliseconds === null ? null
            : BigInt(milliseconds) * 10_000n + FILETIME_AT_UNIX_EPOCH;
    };

    /** The process runs under WOW64: a 32-bit one on a 64-bit machine. */
    const wow64 = host.machine64 === true && host.pointerSize !== 8;
    /**
     * GetSystemInfo, and GetNativeSystemInfo (`native`), which differ only
     * under WOW64: there the machine beneath is the x64 one, in the 32-bit
     * process's layout.
     *
     * @param {string} sig
     * @param {boolean} native
     */
    const systemInfoOf = (sig, native)=>({
        sig,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [info])=>{
            const wide = host.pointerSize === 8;
            const x64 = wide || (native && wow64);
            const layout = systemInfoLayout(wide ? 8 : 4);
            const at = wholeAddress(info);
            guest.fill(at, 0, layout.SIZE);
            guest.set16(at, x64 ? PROCESSOR_ARCHITECTURE_AMD64 : PROCESSOR_ARCHITECTURE_INTEL);
            guest.set32(at + 4, PAGE_SIZE);
            // Pointers of the process's width: past 2 GiB where the arena
            // reaches further - a large-address-aware program's 4 GiB on 64-bit
            // Windows - and past 4 GiB in a 64-bit process's wider window.
            guest.setPtr(at + layout.MINIMUM_ADDRESS, MINIMUM_APPLICATION_ADDRESS);
            guest.setPtr(at + layout.MAXIMUM_ADDRESS, highestUserAddress(host.ramTop ?? 0));
            // The processors the machine has, whatever the process is
            // narrowed to: dwActiveProcessorMask, then dwNumberOfProcessors.
            guest.set32(at + layout.ACTIVE_MASK, processors.systemMask());
            guest.set32(at + layout.PROCESSORS, processors.count());
            guest.set32(at + layout.PROCESSOR_TYPE, x64 ? PROCESSOR_AMD_X8664
                : PROCESSOR_INTEL_PENTIUM);
            guest.set32(at + layout.GRANULARITY, ALLOCATION_GRANULARITY);
            // The family and the model and stepping, as CPUID gives them.
            guest.set16(at + layout.LEVEL, PROCESSOR_LEVEL);
            guest.set16(at + layout.REVISION, PROCESSOR_REVISION);
            return 0;
        },
    });

    /**
     * @param {import('../../../system/port.js').Port} image @param {number} at
     * @param {import('../../../system/layout.js').Table} layout  either form's of a cache
     * @param {typeof PROCESSOR_CACHES[number]} cache
     */
    const describeCache = (image, at, layout, cache)=>{
        image.set8(at + layout.LEVEL, cache.level);
        image.set8(at + layout.ASSOCIATIVITY, cache.ways);
        image.set16(at + layout.LINE_SIZE, cache.lineSize);
        image.set32(at + layout.CACHE_SIZE, cache.size);
        image.set32(at + layout.TYPE, CACHE_TYPES[cache.type]);
    };

    /**
     * The machine's processors as GetLogicalProcessorInformation lists them:
     * each a core of its own with its caches -- every processor has caches of
     * its own, as CPUID's leaf 4 says -- then the one package and the one
     * NUMA node that hold them all.
     */
    const logicalProcessors = ()=>{
        const count = processors.count();
        const all = processors.systemMask();
        const caches = PROCESSOR_CACHES.length;
        const layout = logicalProcessor.at(host.pointerSize);
        const bytes = new Uint8Array((count * (1 + caches) + 2) * layout.SIZE);
        const image = bufferPort(bytes);
        let at = 0;
        /** @param {number} mask @param {number} relationship */
        const entry = (mask, relationship)=>{
            image.set32(at + layout.PROCESSOR_MASK, mask);
            image.set32(at + layout.RELATIONSHIP, relationship);
            const start = at;
            at += layout.SIZE;
            return start;
        };
        for (let index = 0; index < count; index++)
        {
            const mask = (1 << index) >>> 0;
            // A core's flags are 0: one logical processor to the core.
            entry(mask, RELATION_PROCESSOR_CORE);
            for (const cache of PROCESSOR_CACHES)
            {
                describeCache(image, entry(mask, RELATION_CACHE), layout, cache);
            }
        }
        entry(all, RELATION_PROCESSOR_PACKAGE);
        // Node 0, the number the union's first DWORD already holds.
        entry(all, RELATION_NUMA_NODE);
        return bytes;
    };

    /**
     * The extended form's records of one relationship or all: the same cores,
     * caches, package and node as above, and the one group, each processor's
     * mask in group 0.
     *
     * @param {number} relation
     * @returns {Uint8Array | null}  null for a relationship that is none
     */
    const logicalProcessorsEx = relation=>{
        const wants = (/** @type {number} */ kind)=>relation === RELATION_ALL || relation === kind;
        if (relation !== RELATION_ALL && (relation < 0 || relation > RELATION_GROUP))
        {
            return null;
        }
        const count = processors.count();
        const all = processors.systemMask();
        /** @type {Uint8Array[]} */
        const records = [];
        const affineLayout = affineRecord.at(host.pointerSize);
        const cacheLayout = cacheRecord.at(host.pointerSize);
        /** @param {number} kind @param {import('../../../system/layout.js').Table} layout */
        const record = (kind, layout)=>{
            const bytes = new Uint8Array(layout.SIZE);
            const image = bufferPort(bytes);
            image.set32(layout.RELATIONSHIP, kind);
            image.set32(layout.SIZE_OF, layout.SIZE);
            records.push(bytes);
            return image;
        };
        /** @param {number} kind @param {number} mask */
        const affine = (kind, mask)=>{
            const image = record(kind, affineLayout);
            image.set16(affineLayout.GROUP_COUNT, 1);
            image.set32(affineLayout.MASK, mask);
        };
        for (let index = 0; index < count; index++)
        {
            const mask = (1 << index) >>> 0;
            if (wants(RELATION_PROCESSOR_CORE))
            {
                affine(RELATION_PROCESSOR_CORE, mask);
            }
            if (wants(RELATION_CACHE))
            {
                for (const cache of PROCESSOR_CACHES)
                {
                    const image = record(RELATION_CACHE, cacheLayout);
                    describeCache(image, 0, cacheLayout, cache);
                    image.set16(cacheLayout.GROUP_COUNT, 1);
                    image.set32(cacheLayout.MASK, mask);
                }
            }
        }
        if (wants(RELATION_PROCESSOR_PACKAGE))
        {
            affine(RELATION_PROCESSOR_PACKAGE, all);
        }
        if (wants(RELATION_NUMA_NODE))
        {
            // Node 0, its number the structure's first DWORD.
            affine(RELATION_NUMA_NODE, all);
        }
        if (wants(RELATION_GROUP))
        {
            const layout = groupRecord.at(host.pointerSize);
            const image = record(RELATION_GROUP, layout);
            image.set16(layout.MAXIMUM_GROUPS, 1);
            image.set16(layout.ACTIVE_GROUPS, 1);
            image.set8(layout.MAXIMUM_PROCESSORS, count);
            image.set8(layout.ACTIVE_PROCESSORS, count);
            image.set32(layout.ACTIVE_MASK, all);
        }
        const bytes = new Uint8Array(records.reduce((sum, one)=>sum + one.length, 0));
        let at = 0;
        for (const one of records)
        {
            bytes.set(one, at);
            at += one.length;
        }
        return bytes;
    };

    /**
     * GetSystemWow64Directory in either form. A 32-bit Windows has no WOW64
     * directory: zero, and ERROR_CALL_NOT_IMPLEMENTED, the buffer never
     * written. A 64-bit one answers its SysWOW64 to a process of either
     * width, as GetSystemDirectory answers: the characters written without
     * the terminator, or the room needed with it.
     *
     * @param {boolean} wide  the W form
     */
    const wow64Directory = wide=>({
        sig: 'UINT GetSystemWow64Directory(LPSTR lpBuffer, UINT uSize)',
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [buffer, size])=>{
            if (host.machine64 !== true)
            {
                host.setLastError(ERROR_CALL_NOT_IMPLEMENTED);
                return 0;
            }
            if ((size >>> 0) < WOW64_DIRECTORY.length + 1)
            {
                return WOW64_DIRECTORY.length + 1;
            }
            guest.setText(wholeAddress(buffer), WOW64_DIRECTORY, wide);
            return WOW64_DIRECTORY.length;
        },
    });

    /**
     * The calling thread's redirection under WOW64: the word it was turned
     * off by, zero where it is on. The value Wow64DisableWow64FsRedirection
     * hands back, and Revert and RtlWow64EnableFsRedirectionEx take, is that
     * word, kept as it was given (Wine's ntdll directory test).
     */
    const redirectionOff = ()=>host.fsRedirection?.disabled() ?? 0;
    /** @param {number} off */
    const turnRedirection = off=>host.fsRedirection?.set(off);

    /**
     * The calls that turn a 32-bit process's file system redirection off and
     * on, for the calling thread (`wow64-files.js`). On a 32-bit system there
     * is no WOW64 and they fail as GetSystemWow64Directory is documented to,
     * with ERROR_CALL_NOT_IMPLEMENTED. Disable writes the thread's state as it
     * was through its pointer; Revert puts that state back; Enable sets it
     * from its BOOLEAN.
     *
     * @param {string} sig @param {'disable' | 'revert' | 'enable'} kind
     */
    const redirection = (sig, kind)=>({
        sig,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [argument])=>{
            if (!wow64)
            {
                host.setLastError(ERROR_CALL_NOT_IMPLEMENTED);
                return 0;
            }
            if (kind === 'disable')
            {
                if ((argument >>> 0) !== 0)
                {
                    guest.setPtr(wholeAddress(argument), redirectionOff());
                }
                turnRedirection(1);
            }
            else if (kind === 'revert')
            {
                turnRedirection((argument >>> 0) !== 0 ? 1 : 0);
            }
            else
            {
                turnRedirection((argument & 0xff) === 0 ? 1 : 0);
            }
            return 1;
        },
    });

    /** Both time queries answer the same thing; see GetLocalTime. @param {number} address */
    const setNow = address=>setSystemTime(guest, address, Math.trunc(host.systemTimeMs()));

    /** GetFileType's guest code, of a file the guest has a row of (`file-guest.js`). */
    const inGuest = createCodeOverHandles(FILE_CODE, ()=>table, { guest,
        pointerSize: host.pointerSize, allocateCode: host.allocateCode,
        handleTable: host.handleTable });

    const table = {
        /**
         * A runtime picks its memcpy and its floating-point paths from these,
         * so a yes for an instruction the emulated processor lacks is a fault
         * later at an address that means nothing.
         */
        IsProcessorFeaturePresent: {
            sig: 'BOOL IsProcessorFeaturePresent(DWORD ProcessorFeature)',
            /** @param {number[]} args */
            handler: ([feature])=>PROCESSOR_FEATURES.get(feature >>> 0) === true ? 1 : 0,
        },

        GetSystemInfo: systemInfoOf('VOID GetSystemInfo(LPSYSTEM_INFO lpSystemInfo)', false),

        /**
         * Zero: the processor here has no large pages to give, which is how
         * Windows answers where they are not supported, and a program that
         * would use them allocates ordinary pages.
         */
        GetLargePageMinimum: {
            sig: 'SIZE_T GetLargePageMinimum(void)',
            handler: ()=>0,
        },

        /**
         * What the machine is beneath WOW64; with no WOW64 on a 32-bit
         * system, the same machine GetSystemInfo reports.
         */
        GetNativeSystemInfo: systemInfoOf(
            'VOID GetNativeSystemInfo(LPSYSTEM_INFO lpSystemInfo)', true),

        /**
         * A ULONG64 of idle cycles for each processor. Nothing here counts the
         * cycles a processor spends idle -- an executor waiting is not one
         * sleeping -- so each is zero. Without a buffer the call only measures,
         * and a length already given is left as it was (Wine's time.c
         * test_processor_idle_cycle_time pins both).
         */
        QueryIdleProcessorCycleTime: {
            sig: 'BOOL QueryIdleProcessorCycleTime(PULONG BufferLength, '
                + 'PULONG64 ProcessorIdleCycleTime)',
            /** @param {number[]} args */
            handler: ([length, buffer])=>idleCycleTime(wholeAddress(length), wholeAddress(buffer)),
        },

        /** Group 0 is all. */
        QueryIdleProcessorCycleTimeEx: {
            sig: 'BOOL QueryIdleProcessorCycleTimeEx(USHORT Group, PULONG, PULONG64)',
            /** @param {number[]} args */
            handler: ([group, length, buffer])=>((group & 0xffff) !== 0
                ? (host.setLastError(ERROR_INVALID_PARAMETER), 0)
                : idleCycleTime(wholeAddress(length), wholeAddress(buffer))),
        },

        /**
         * The length is the buffer's on the way in and what was written, or
         * what is needed, on the way out: a buffer too small -- none at all is
         * the first of the two calls every caller makes -- fails with
         * ERROR_INSUFFICIENT_BUFFER and the length it needs, and no length to
         * read fails as a parameter (Wine's kernelbase, as its tests of the
         * extended form expect).
         */
        GetLogicalProcessorInformation: {
            sig: 'BOOL GetLogicalProcessorInformation( PSYSTEM_LOGICAL_PROCESSOR_INFORMATION '
                + 'Buffer, PDWORD ReturnedLength)',
            /** @param {number[]} args */
            handler: ([buffer, returned])=>{
                if (wholeAddress(returned) === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const bytes = logicalProcessors();
                const room = guest.u32(wholeAddress(returned));
                guest.set32(wholeAddress(returned), bytes.length);
                if (room < bytes.length || wholeAddress(buffer) === 0)
                {
                    host.setLastError(ERROR_INSUFFICIENT_BUFFER);
                    return 0;
                }
                guest.setBytes(wholeAddress(buffer), bytes);
                return 1;
            },
        },

        /**
         * As the plain form, in records of their own sizes, of one relationship
         * or of all (Wine's kernel32 process.c test_GetLogicalProcessorInformationEx).
         */
        GetLogicalProcessorInformationEx: {
            sig: 'BOOL GetLogicalProcessorInformationEx(LOGICAL_PROCESSOR_RELATIONSHIP, '
                + 'PSYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX Buffer, PDWORD ReturnedLength)',
            /** @param {number[]} args */
            handler: ([relation, buffer, returned])=>{
                const bytes = logicalProcessorsEx(relation >>> 0);
                if (wholeAddress(returned) === 0 || bytes === null)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const room = guest.u32(wholeAddress(returned));
                guest.set32(wholeAddress(returned), bytes.length);
                if (room < bytes.length || wholeAddress(buffer) === 0)
                {
                    host.setLastError(ERROR_INSUFFICIENT_BUFFER);
                    return 0;
                }
                guest.setBytes(wholeAddress(buffer), bytes);
                return 1;
            },
        },

        /**
         * The processor the calling thread is running on: the executor that
         * holds it. A program that pins a thread to each processor in turn
         * reads each one's number here, as it reads its APIC id from CPUID.
         */
        GetCurrentProcessorNumber: {
            sig: 'DWORD GetCurrentProcessorNumber(void)',
            handler: ()=>processors.processorOf(host.currentThread()) >>> 0,
        },

        /**
         * The same processor as a PROCESSOR_NUMBER: group 0, the only one
         * there is, its number, and the reserved byte zero.
         */
        GetCurrentProcessorNumberEx: {
            sig: 'VOID GetCurrentProcessorNumberEx(PPROCESSOR_NUMBER ProcNumber)',
            /** @param {number[]} args */
            handler: ([out])=>{
                const number = processors.processorOf(host.currentThread()) & 0xff;
                guest.set32(wholeAddress(out), number << 16);
                return 0;
            },
        },

        /**
         * No process here runs from an app package: APPMODEL_ERROR_NO_PACKAGE,
         * what Windows answers a desktop program, the buffer untouched.
         */
        GetCurrentPackageId: {
            sig: 'LONG GetCurrentPackageId(UINT32 *bufferLength, BYTE *buffer)',
            handler: ()=>APPMODEL_ERROR_NO_PACKAGE,
        },

        /**
         * Whether the process is a 32-bit one on a 64-bit machine. FALSE for
         * every process of a 32-bit system, and for a 64-bit one; another
         * process is judged by its image's headers.
         */
        IsWow64Process: {
            sig: 'BOOL IsWow64Process(HANDLE hProcess, PBOOL Wow64Process)',
            /** @param {number[]} args */
            handler: ([handle, answer])=>{
                const current = (handle >>> 0) === CURRENT_PROCESS;
                const other = current ? null : object(handle, 'process');
                if (!current && !other)
                {
                    host.setLastError(ERROR_INVALID_HANDLE);
                    return 0;
                }
                /** @param {boolean} under */
                const say = under=>{
                    guest.set32(wholeAddress(answer), under ? 1 : 0);
                    return 1;
                };
                if (current || host.machine64 !== true)
                {
                    return say(current && wow64);
                }
                const bits = host.imageBitsOf?.(other) ?? null;
                return bits instanceof Promise ? bits.then(read=>say(read === 32))
                    : say(bits === 32);
            },
        },

        /**
         * The process's machine is I386 for a 32-bit process on a 64-bit
         * Windows and IMAGE_FILE_MACHINE_UNKNOWN for one that is not under
         * WOW64; the machine underneath is AMD64 on a 64-bit Windows and the
         * i386 otherwise, and may be asked for or not. Another process is
         * judged by its image's headers, as IsWow64Process judges it.
         */
        IsWow64Process2: {
            sig: 'BOOL IsWow64Process2(HANDLE hProcess, USHORT *pProcessMachine, '
                + 'USHORT *pNativeMachine)',
            /** @param {number[]} args */
            handler: ([handle, machine, native])=>{
                const current = (handle >>> 0) === CURRENT_PROCESS;
                const other = current ? null : object(handle, 'process');
                if (!current && !other)
                {
                    host.setLastError(ERROR_INVALID_HANDLE);
                    return 0;
                }
                /** @param {number} at @param {number} value */
                const half = (at, value)=>guest.set16(wholeAddress(at), value);
                /** @param {boolean} under */
                const say = under=>{
                    half(machine, under ? IMAGE_FILE_MACHINE_I386 : 0);
                    if (wholeAddress(native) !== 0)
                    {
                        half(native, host.machine64 === true ? IMAGE_FILE_MACHINE_AMD64
                            : IMAGE_FILE_MACHINE_I386);
                    }
                    return 1;
                };
                if (current || host.machine64 !== true)
                {
                    return say(current && wow64);
                }
                const bits = host.imageBitsOf?.(other) ?? null;
                return bits instanceof Promise ? bits.then(read=>say(read === 32))
                    : say(bits === 32);
            },
        },

        /**
         * Exported by a 32-bit Windows, which has no WOW64 directory: always
         * zero, and ERROR_CALL_NOT_IMPLEMENTED -- the documented answer a
         * program takes for "this is not a 64-bit system".
         */
        Wow64DisableWow64FsRedirection: {
            ...redirection('BOOL Wow64DisableWow64FsRedirection('
            + 'PVOID *OldValue)', 'disable'),
            // The native forms, over the same answer: on a 32-bit system
            // there is no redirection to turn off (STATUS_NOT_IMPLEMENTED).
            natives: {
                RtlWow64EnableFsRedirection: {
                    sig: 'NTSTATUS RtlWow64EnableFsRedirection(BOOLEAN Enable)',
                    /** @param {number[]} args */
                    handler: ([enable])=>{
                        if (!wow64)
                        {
                            return STATUS_NOT_IMPLEMENTED;
                        }
                        turnRedirection((enable & 0xff) === 0 ? 1 : 0);
                        return STATUS_SUCCESS;
                    },
                },
                RtlWow64EnableFsRedirectionEx: {
                    sig: 'NTSTATUS RtlWow64EnableFsRedirectionEx(ULONG Disable, PULONG OldValue)',
                    // A place it cannot write is the answer, not a fault.
                    handler: probed((/** @type {number[]} */ [disable, old])=>{
                        if (!wow64)
                        {
                            return STATUS_NOT_IMPLEMENTED;
                        }
                        if (wholeAddress(old) === 0)
                        {
                            return STATUS_ACCESS_VIOLATION;
                        }
                        guest.set32(wholeAddress(old), redirectionOff());
                        turnRedirection(disable >>> 0);
                        return STATUS_SUCCESS;
                    }),
                },
            },
        },
        Wow64RevertWow64FsRedirection: redirection('BOOL Wow64RevertWow64FsRedirection('
            + 'PVOID OldValue)', 'revert'),
        Wow64EnableWow64FsRedirection: redirection('BOOLEAN Wow64EnableWow64FsRedirection('
            + 'BOOLEAN Wow64FsEnableRedirection)', 'enable'),
        GetSystemWow64DirectoryA: wow64Directory(false),
        GetSystemWow64DirectoryW: wow64Directory(true),

        /**
         * Rounded rather than truncated, and computed at full width: the whole
         * point of the call is that the product does not fit in 32 bits, so a
         * caller doing it itself would have lost the answer already. The
         * magnitudes' quotient with half the divisor's added, truncated, the
         * sign put back: a half rounds away from zero. -1 for a divisor of 0
         * and for a magnitude past 2^31 - 1, INT_MIN's among them (Wine's
         * kernelbase answers so). Code in the guest (`MULDIV_CODE`): one
         * `imul`, one `div`.
         */
        MulDiv: {
            sig: 'int MulDiv(int nNumber, int nNumerator, int nDenominator)',
            code: ()=>MULDIV_CODE,
            long: ()=>MULDIV_LONG_CODE,
            /** @param {number[]} args */
            handler: ([number, numerator, denominator])=>mulDiv(number, numerator, denominator),
        },

        GetSystemTime: {
            sig: 'VOID GetSystemTime(LPSYSTEMTIME lpSystemTime)',
            /** @param {number[]} args */
            handler: ([time])=>{
                setNow(wholeAddress(time));
                return 0;
            },
        },

        /**
         * The same answer as GetSystemTime. There is no time zone here, and
         * inventing an offset would make the two disagree about a clock that has
         * only one source -- a program that computes a duration from one and a
         * timestamp from the other would see time move sideways.
         */
        GetLocalTime: {
            sig: 'VOID GetLocalTime(LPSYSTEMTIME lpSystemTime)',
            /** @param {number[]} args */
            handler: ([time])=>{
                setNow(wholeAddress(time));
                return 0;
            },
        },

        SystemTimeToFileTime: {
            sig: 'BOOL SystemTimeToFileTime(const SYSTEMTIME *lpSystemTime, LPFILETIME lpFileTime)',
            /** @param {number[]} args */
            handler: ([systemTime, fileTime])=>{
                const value = filetimeFrom(wholeAddress(systemTime));
                if (value === null)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                writeFileTime(wholeAddress(fileTime), value);
                return 1;
            },
        },

        FileTimeToSystemTime: {
            sig: 'BOOL FileTimeToSystemTime(const FILETIME *lpFileTime, LPSYSTEMTIME lpSystemTime)',
            /** @param {number[]} args */
            handler: ([fileTime, systemTime])=>{
                // A FILETIME is a signed count: one with the top bit set is
                // before 1601, and no SYSTEMTIME holds it.
                const value = readFileTime(wholeAddress(fileTime));
                if (value >= 1n << 63n)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                setSystemTime(guest, wholeAddress(systemTime),
                    Number((value - FILETIME_AT_UNIX_EPOCH) / 10_000n));
                return 1;
            },
        },

        CompareFileTime: {
            sig: 'LONG CompareFileTime(const FILETIME *lpFileTime1, const FILETIME *lpFileTime2)',
            /** @param {number[]} args */
            handler: ([first, second])=>{
                const left = readFileTime(wholeAddress(first));
                const right = readFileTime(wholeAddress(second));
                if (left < right)
                {
                    return -1 >>> 0;
                }
                return left > right ? 1 : 0;
            },
        },

        /**
         * A C runtime asks this of each standard handle before it decides how to
         * buffer it: a console is line buffered, a file is not. Answering DISK
         * for a console makes a program's output appear all at once at exit, or
         * not at all.
         */
        GetFileType: {
            sig: 'DWORD GetFileType(HANDLE hFile)',
            ...inGuest('GetFileType'),
            /** @param {number[]} args */
            handler: ([handle])=>{
                const target = object(handle);
                // The console's standard handles; a file handed as one is an
                // inherited file handle, answered below.
                if (!target && (handle >>> 0) >= HANDLE_STDIN && (handle >>> 0) <= HANDLE_STDERR)
                {
                    return FILE_TYPE_CHAR;
                }
                if (!target)
                {
                    host.setLastError(ERROR_INVALID_HANDLE);
                    return FILE_TYPE_UNKNOWN;
                }
                if ((target.kind ?? target.type) === 'console')
                {
                    return FILE_TYPE_CHAR;
                }
                switch (host.handleType?.(handle >>> 0) ?? 'file')
                {
                    case 'file':
                    case 'directory':
                        return FILE_TYPE_DISK;
                    case 'pipe':
                    case 'pipe-read':
                    case 'pipe-write':
                        return FILE_TYPE_PIPE;
                    case 'device':
                        if (target.device === 'nul')
                        {
                            return FILE_TYPE_CHAR;
                        }
                    // Another device: unknown, as a mailslot is.
                    // falls through
                    case 'mailslot':
                    case 'mailslot-client':
                        // A file object of no type of these: unknown, and no error.
                        host.setLastError(ERROR_SUCCESS);
                        return FILE_TYPE_UNKNOWN;
                    default:
                        // An event, a mutex, a mapping, a process: no file at all.
                        host.setLastError(ERROR_INVALID_HANDLE);
                        return FILE_TYPE_UNKNOWN;
                }
            },
        },

        /**
         * A request for a bigger handle table, which stopped meaning anything
         * when Win32 stopped having a fixed one. Windows returns the number it
         * was given, and so does this.
         */
        SetHandleCount: {
            sig: 'UINT SetHandleCount(UINT uNumber)',
            /** @param {number[]} args */
            handler: ([count])=>count >>> 0,
        },

        /**
         * Bad where a page of the range is, as VirtualQuery answers it, not
         * committed, inaccessible or a guard page (`accessibleSpan`, the rule
         * a copy between processes goes by), or not mapped at all. Nothing
         * to read is never bad, whatever the pointer.
         */
        IsBadReadPtr: {
            sig: 'BOOL IsBadReadPtr(const VOID *lp, UINT_PTR ucb)',
            /** @param {number[]} args */
            handler: ([pointer, length])=>(accessible(wholeAddress(pointer), countOf(length),
                false) ? 0 : 1),
        },

        /**
         * Bad as a read is, and where a page is not writable or a region the
         * memory layer declares without write access covers any of it -- code
         * Windows maps read-only, such as the return address a program's entry
         * point finds on its stack. Asked of the declared access rather than
         * by probing with a write, which would change the guest's memory to
         * find out.
         */
        IsBadWritePtr: {
            sig: 'BOOL IsBadWritePtr(LPVOID lp, UINT_PTR ucb)',
            /** @param {number[]} args */
            handler: ([pointer, length])=>(accessible(wholeAddress(pointer), countOf(length),
                true) ? 0 : 1),
        },

        IsBadCodePtr: {
            sig: 'BOOL IsBadCodePtr(FARPROC lpfn)',
            /** @param {number[]} args */
            handler: ([pointer])=>wholeAddress(pointer) === 0 || !readable(wholeAddress(pointer),
                1) ? 1 : 0,
        },

        /**
         * Readable up to its terminator or to the count, whichever comes
         * first; the count is usually -1, meaning the terminator decides.
         */
        IsBadStringPtrA: {
            sig: 'BOOL IsBadStringPtrA(LPCSTR lpsz, UINT_PTR ucchMax)',
            /** @param {number[]} args */
            handler: ([pointer, count])=>stringReadable(wholeAddress(pointer), countOf(count),
                1) ? 0 : 1,
        },

        IsBadStringPtrW: {
            sig: 'BOOL IsBadStringPtrW(LPCWSTR lpsz, UINT_PTR ucchMax)',
            /** @param {number[]} args */
            handler: ([pointer, count])=>stringReadable(wholeAddress(pointer), countOf(count),
                2) ? 0 : 1,
        },

        /**
         * STILL_ACTIVE for the running process and for a child that takes this
         * process's place, which never reports anything else while its parent
         * can look. A child the engine itself answered for, already run and
         * exited 0, reports its own code, because
         * saying it is still running would make a caller that waits on it wait
         * for ever.
         */
        GetExitCodeProcess: {
            sig: 'BOOL GetExitCodeProcess(HANDLE hProcess, LPDWORD lpExitCode)',
            /** @param {number[]} args */
            handler: ([handle, code])=>{
                const child = (handle >>> 0) === CURRENT_PROCESS
                    ? null
                    : object(handle, 'process');
                if ((handle >>> 0) !== CURRENT_PROCESS && !child)
                {
                    host.setLastError(ERROR_INVALID_HANDLE);
                    return 0;
                }
                // A process with no code yet is running: the program's own, by
                // a real handle (DuplicateHandle of (HANDLE)-1), or a child.
                guest.set32(wholeAddress(code), child && !child.current
                    ? child.exitCode ?? STILL_ACTIVE : STILL_ACTIVE);
                return 1;
            },
        },

        /**
         * A thread that has not finished is STILL_ACTIVE, and one that has
         * reports the code it left with -- which is why the handle has to stay
         * valid after the thread is gone.
         */
        GetExitCodeThread: {
            sig: 'BOOL GetExitCodeThread(HANDLE hThread, LPDWORD lpExitCode)',
            /** @param {number[]} args */
            handler: ([handle, code])=>{
                // A child's thread is asked where the child runs, until its
                // end is known here.
                const named = (handle >>> 0) === CURRENT_THREAD ? null : object(handle);
                const remote = isChildThread(named) ? named : null;
                if (remote && remote.exitCode === null && host.setLastErrorFor)
                {
                    const asked = askChild({ askChild: host.askChild,
                        guest, currentThread: host.currentThread,
                        setLastErrorFor: host.setLastErrorFor }, remote.process,
                    { call: 'GetExitCodeThread', args: [threadArg(remote), { out: 4 }] },
                    [null, wholeAddress(code)]);
                    if (asked !== null)
                    {
                        return asked;
                    }
                }
                const target = remote ?? thread(handle);
                if (!target)
                {
                    host.setLastError(ERROR_INVALID_HANDLE);
                    return 0;
                }
                guest.set32(wholeAddress(code), remote && remote.exitCode === null
                    ? remote.process.exitCode ?? 0 : target.exitCode ?? STILL_ACTIVE);
                return 1;
            },
        },

        /**
         * Terminating the running process does not return -- so, like
         * ExitProcess, the stub's own return is redirected into the park loop
         * rather than answered. A child running beside this process is ended
         * where it runs, with the code, and whoever waits on it is answered as
         * it goes, as a child that exits is: the call starts the ending and
         * does not wait for it, as on Windows. A child that has not run ends
         * with the code before it starts, and is no longer one to hand the
         * machine to. One that has ended already is refused, as Windows
         * refuses it.
         */
        TerminateProcess: {
            sig: 'BOOL TerminateProcess(HANDLE hProcess, UINT uExitCode)',
            /** @param {number[]} args */
            handler: ([handle, code])=>{
                if ((handle >>> 0) !== CURRENT_PROCESS)
                {
                    const child = object(handle, 'process');
                    if (!child)
                    {
                        host.setLastError(ERROR_INVALID_HANDLE);
                        return 0;
                    }
                    if (child.completed || child.exitCode !== STILL_ACTIVE)
                    {
                        host.setLastError(ERROR_ACCESS_DENIED);
                        return 0;
                    }
                    if (child.started && host.terminateChild?.(child, code >>> 0))
                    {
                        return 1;
                    }
                    if (host.finishChild)
                    {
                        host.finishChild(child, code >>> 0);
                    }
                    else
                    {
                        Object.assign(child, { exitCode: code >>> 0, completed: true });
                    }
                    const waiters = (child.waiters ?? []).filter(
                        (/** @type {any} */ waiter)=>waiter.live?.() ?? true);
                    child.waiters = [];
                    for (const waiter of waiters)
                    {
                        host.wake?.(waiter.thread, waiter.settle ? waiter.settle() : waiter.result);
                    }
                    return 1;
                }
                host.exit(code >>> 0);
                return host.park();
            },
        },

        /**
         * Succeeds and makes no sound. The PC speaker it drives is not something
         * this build has, and blocking for the duration -- which is what a real
         * Beep does -- would stall the guest for a tone nobody hears.
         */
        Beep: {
            sig: 'BOOL Beep(DWORD dwFreq, DWORD dwDuration)',
            handler: ()=>1,
        },

        // The activation context calls are actctx.js's.

        /**
         * Remembered and reported back, because the value is the return of the
         * next call: a caller sets a mode, does its work, and puts the previous
         * one back from what this returned. Nothing acts on it -- there are no
         * system error dialogs here to suppress -- but the save-and-restore
         * pattern has to work or a caller restores a mode it never had.
         */
        SetErrorMode: {
            sig: 'UINT SetErrorMode(UINT uMode)',
            /** @param {number[]} args */
            handler: ([mode])=>{
                const previous = errorMode;
                errorMode = mode >>> 0;
                return previous;
            },
        },

        /** What SetErrorMode last set, without setting it. */
        GetErrorMode: {
            sig: 'UINT GetErrorMode(void)',
            handler: ()=>errorMode,
        },

        /**
         * The calling thread's own mode, kept where Windows keeps it, in its
         * block, in ntdll's bits (RtlGetThreadErrorMode reads the same word).
         * Only SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX and
         * SEM_NOOPENFILEERRORBOX are a thread's.
         */
        GetThreadErrorMode: {
            sig: 'DWORD GetThreadErrorMode(void)',
            handler: ()=>fromRtlMode(threadErrorMode()),
        },
        SetThreadErrorMode: {
            sig: 'BOOL SetThreadErrorMode(DWORD dwNewMode, LPDWORD lpOldMode)',
            /** @param {number[]} args */
            handler: ([mode, old])=>{
                if (((mode >>> 0) & ~THREAD_ERROR_MODES) !== 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const previous = fromRtlMode(threadErrorMode());
                setThreadErrorMode(toRtlMode(mode >>> 0));
                if (wholeAddress(old) !== 0)
                {
                    guest.set32(wholeAddress(old), previous);
                }
                return 1;
            },
        },

        /**
         * Read from the kernel's thread record, which is the one place the
         * priority lives: the scheduler composes the absolute priority from
         * this relative one at every turn.
         */
        GetThreadPriority: {
            sig: 'int GetThreadPriority(HANDLE hThread)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const target = thread(handle);
                if (!target)
                {
                    host.setLastError(ERROR_INVALID_HANDLE);
                    return THREAD_PRIORITY_ERROR_RETURN;
                }
                return target.priority;
            },
        },

        /**
         * The value is one of the seven a normal-class process may set; the
         * argument arrives as an unsigned register and is read back as the
         * signed int it was.
         */
        SetThreadPriority: {
            sig: 'BOOL SetThreadPriority(HANDLE hThread, int nPriority)',
            /** @param {number[]} args */
            handler: ([handle, priority])=>{
                const target = thread(handle);
                if (!target)
                {
                    host.setLastError(ERROR_INVALID_HANDLE);
                    return 0;
                }
                const relative = priority | 0;
                if (!THREAD_PRIORITIES.has(relative))
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                host.setThreadPriority(target, relative);
                return 1;
            },
        },

        /**
         * Kept on the thread and read back. The boost is the dynamic one the
         * scheduler gives a thread that has waited, and this scheduler gives
         * none, so the setting changes nothing a thread can measure -- but a
         * caller that sets it and reads it back finds what it set.
         */
        SetThreadPriorityBoost: {
            sig: 'BOOL SetThreadPriorityBoost(HANDLE hThread, BOOL DisablePriorityBoost)',
            /** @param {number[]} args */
            handler: ([handle, disable])=>{
                const target = thread(handle);
                if (!target)
                {
                    host.setLastError(ERROR_INVALID_HANDLE);
                    return 0;
                }
                target.priorityBoostDisabled = (disable >>> 0) !== 0;
                return 1;
            },
        },
        GetThreadPriorityBoost: {
            sig: 'BOOL GetThreadPriorityBoost(HANDLE hThread, PBOOL pDisablePriorityBoost)',
            /** @param {number[]} args */
            handler: ([handle, out])=>{
                const target = thread(handle);
                if (!target)
                {
                    host.setLastError(ERROR_INVALID_HANDLE);
                    return 0;
                }
                if (wholeAddress(out) === 0)
                {
                    host.setLastError(ERROR_NOACCESS);
                    return 0;
                }
                guest.set32(wholeAddress(out), target.priorityBoostDisabled ? 1 : 0);
                return 1;
            },
        },

        /**
         * The thread's lasting request is replaced only by one that says
         * ES_CONTINUOUS; one without it is a single nudge of the idle timer
         * and leaves the lasting request as it was. The answer is the request
         * before the call, a thread that never asked holding ES_CONTINUOUS
         * alone. A flag outside the four is refused with NULL. Nothing here
         * sleeps or blanks a display, so the request is kept, not acted on.
         */
        SetThreadExecutionState: {
            sig: 'EXECUTION_STATE SetThreadExecutionState(EXECUTION_STATE esFlags)',
            /** @param {number[]} args */
            handler: ([flags])=>{
                const asked = flags >>> 0;
                if ((asked & ~EXECUTION_STATES) !== 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const key = host.currentThread() ?? executionStates;
                const previous = executionStates.get(key) ?? ES_CONTINUOUS;
                if ((asked & ES_CONTINUOUS) !== 0)
                {
                    executionStates.set(key, asked);
                }
                return wholeAddress(previous);
            },
        },

        /**
         * Both sources a program uses in practice. FROM_SYSTEM turns a code
         * from GetLastError into something to show or log, so the table below
         * covers the codes this build actually produces; anything else gets a
         * line naming the number, which is more use than an empty string and
         * cannot be mistaken for a real message.
         *
         * FROM_STRING takes the caller's own text, with `%1`..`%9` expanded
         * from the arguments when it is given any, through the `!s!`, `!d!`,
         * `!x!` and other conversions a message's inserts carry. It is as real
         * a source as the system table, and it is how a caller expands inserts
         * in a format string it already holds; refusing it hands back the empty
         * buffer the caller cleared first, which reads as a string that was
         * never there.
         *
         * FORMAT_MESSAGE_ALLOCATE_BUFFER changes what lpBuffer means: it is no
         * longer the buffer but a pointer to where the address of one goes, and
         * a caller that passes it will call LocalFree on what it finds there.
         */
        FormatMessageA: formatMessage(false),

        /**
         * The A form in UTF-16: the source string and a bare `%n` insert are
         * wide, nSize and the answer count characters, and an allocated
         * buffer is sized for them.
         */
        FormatMessageW: formatMessage(true),

        /**
         * Appends in place, and cannot check the destination has room -- the
         * signature carries no size, which is why Windows deprecated it. What it
         * does check is that both pointers are readable, because the usual
         * failure is a null second argument and the usual result of not checking
         * is a fault inside kernel32 rather than a NULL return the caller
         * handles.
         */
        lstrcatA: {
            sig: 'LPSTR lstrcatA(LPSTR lpString1, LPCSTR lpString2)',
            /** @param {number[]} args */
            handler: survivesFault(([first, second])=>{
                if (first === 0 || second === 0)
                {
                    return 0;
                }
                const head = program.stringByteLength(wholeAddress(first), false, MAX_STRING);
                copyString(wholeAddress(first) + head, wholeAddress(second), false);
                return wholeAddress(first);
            }),
        },

        /** LstrcatA's, in UTF-16. */
        lstrcatW: {
            sig: 'LPWSTR lstrcatW(LPWSTR lpString1, LPCWSTR lpString2)',
            /** @param {number[]} args */
            handler: survivesFault(([first, second])=>{
                if (first === 0 || second === 0)
                {
                    return 0;
                }
                const head = program.stringByteLength(wholeAddress(first), true, MAX_STRING * 2);
                copyString(wholeAddress(first) + head, wholeAddress(second), true);
                return wholeAddress(first);
            }),
        },

        /**
         * Copies at most iMaxLength characters *including* the terminator, and
         * always terminates -- which is the difference from strncpy and the
         * whole reason a program reaches for it. Off by one here truncates every
         * copy or overruns every buffer.
         */
        lstrcpynA: {
            sig: 'LPSTR lstrcpynA(LPSTR lpString1, LPCSTR lpString2, int iMaxLength)',
            /** @param {number[]} args */
            handler: survivesFault(([destination, source, max])=>{
                const room = max | 0;
                if (destination === 0 || source === 0 || room <= 0)
                {
                    return 0;
                }
                copyString(wholeAddress(destination), wholeAddress(source), false, room - 1);
                return wholeAddress(destination);
            }),
        },

        /**
         * lstrcpynA's, in UTF-16: iMaxLength counts characters, the
         * terminator among them, and the copy always ends in one.
         */
        lstrcpynW: {
            sig: 'LPWSTR lstrcpynW(LPWSTR lpString1, LPCWSTR lpString2, int iMaxLength)',
            /** @param {number[]} args */
            handler: survivesFault(([destination, source, max])=>{
                const room = max | 0;
                if (destination === 0 || source === 0 || room <= 0)
                {
                    return 0;
                }
                copyString(wholeAddress(destination), wholeAddress(source), true, room - 1);
                return wholeAddress(destination);
            }),
        },

        /**
         * Zero for a null pointer rather than a fault. That is the one thing
         * this adds over strlen and the reason programs use it on a pointer
         * they have not checked.
         */
        lstrlenA: {
            sig: 'int lstrlenA(LPCSTR lpString)',
            /** @param {number[]} args */
            handler: survivesFault(([text])=>(text === 0
                ? 0
                : program.stringByteLength(wholeAddress(text), false, MAX_STRING))),
            ...lstrCode((at, trap, top)=>lstrlenCode(1, at, trap, top),
                top=>lstrlenLongCode(1, top)),
        },

        lstrlenW: {
            sig: 'int lstrlenW(LPCWSTR lpString)',
            /** @param {number[]} args */
            handler: survivesFault(([text])=>(text === 0
                ? 0
                : program.stringByteLength(wholeAddress(text), true, MAX_STRING * 2) / 2)),
            ...lstrCode((at, trap, top)=>lstrlenCode(2, at, trap, top),
                top=>lstrlenLongCode(2, top)),
        },

        /**
         * No length anywhere, so nothing here can bound it; what it can do is
         * refuse a null on either side, which is the failure that would
         * otherwise happen inside kernel32 rather than at the caller.
         */
        lstrcpyA: {
            sig: 'LPSTR lstrcpyA(LPSTR lpString1, LPCSTR lpString2)',
            /** @param {number[]} args */
            handler: survivesFault(([destination, source])=>{
                if (destination === 0 || source === 0)
                {
                    return 0;
                }
                copyString(wholeAddress(destination), wholeAddress(source), false);
                return wholeAddress(destination);
            }),
            ...lstrCode((at, trap, top)=>lstrcpyCode(1, at, trap, top),
                top=>lstrcpyLongCode(1, top)),
        },

        /** LstrcpyA's, in UTF-16. */
        lstrcpyW: {
            sig: 'LPWSTR lstrcpyW(LPWSTR lpString1, LPCWSTR lpString2)',
            /** @param {number[]} args */
            handler: survivesFault(([destination, source])=>{
                if (destination === 0 || source === 0)
                {
                    return 0;
                }
                copyString(wholeAddress(destination), wholeAddress(source), true);
                return wholeAddress(destination);
            }),
            ...lstrCode((at, trap, top)=>lstrcpyCode(2, at, trap, top),
                top=>lstrcpyLongCode(2, top)),
        },

        /**
         * CompareString's word sort with its answer less two, the insensitive
         * form under NORM_IGNORECASE; a NULL string is less than any other,
         * the empty one among them.
         */
        lstrcmpA: lstrcmpOf('int lstrcmpA(LPCSTR, LPCSTR)', false, 0),
        lstrcmpiA: lstrcmpOf('int lstrcmpiA(LPCSTR lpString1, '
            + 'LPCSTR lpString2)', false, NORM_IGNORECASE),
        lstrcmpW: lstrcmpOf('int lstrcmpW(LPCSTR, LPCSTR)', true, 0),
        lstrcmpiW: lstrcmpOf('int lstrcmpiW(LPCWSTR lpString1, '
            + 'LPCWSTR lpString2)', true, NORM_IGNORECASE),
    };

    // The undecorated names are kernel32's own exports beside the ANSI ones
    // -- a program written before the A and W suffixes looks them up by these
    // -- and the same entries rather than copies, so the two cannot drift.
    return {
        ...table,
        // Of Windows 95's own calls, only the two NT's kernel32 also exports.
        // The thunk, selector, VxD and service calls are not there on NT: a
        // program written for both families asks GetProcAddress for one of
        // them (FT_Thunk) to learn which it runs on, and a machine that
        // reports NT and finds it anyway is refused as neither.
        ...pick(createWin9xFunctions(host), ['CreateSocketHandle', 'SetHandleContext']),
        lstrcat: table.lstrcatA,
        lstrcmp: table.lstrcmpA,
        lstrcmpi: table.lstrcmpiA,
        lstrcpy: table.lstrcpyA,
        lstrcpyn: table.lstrcpynA,
        lstrlen: table.lstrlenA,
    };
}

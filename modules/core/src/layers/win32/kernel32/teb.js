/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The blocks a Win32 thread and process are described by, in guest memory.
 *
 * A program does not ask for these. It reaches them through FS, which points at
 * the running thread's block, and it does so in code the compiler emitted
 * rather than code anybody wrote: a `__declspec(thread)` variable is
 * `mov eax, fs:[0x2c]` followed by an index into the array that lands at, and
 * the prologue of any function with an exception handler pushes `fs:[0]` and
 * writes its own record there. Neither is a call this engine can intercept.
 *
 * So with no block at all -- FS based at zero -- both read linear address 0x2c
 * and 0x00, get whatever is there, and carry on. The thread-local read
 * dereferences a null array and the exception record is chained onto nothing.
 * Nothing reports it, because from the processor's point of view a program is
 * allowed to read those addresses.
 *
 * The layout below is the one every such instruction was compiled against, so
 * the offsets are not ours to choose. Only the first few fields matter to a
 * program that is not the operating system, and those are the ones filled in;
 * the rest are present and zero because their positions are what put the filled
 * ones where they belong.
 */

import { wholeAddress } from '../../../system/address.js';

/** Field offsets in the thread block, and the size a whole one occupies. */
export const TEB = Object.freeze({
    EXCEPTION_LIST: 0x00,
    STACK_BASE: 0x04,
    STACK_LIMIT: 0x08,
    SUB_SYSTEM_TIB: 0x0c,
    FIBER_DATA: 0x10,
    ARBITRARY_USER_POINTER: 0x14,
    SELF: 0x18,
    ENVIRONMENT_POINTER: 0x1c,
    PROCESS_ID: 0x20,
    THREAD_ID: 0x24,
    ACTIVE_RPC_HANDLE: 0x28,
    TLS_POINTER: 0x2c,
    PEB: 0x30,
    LAST_ERROR: 0x34,
    /** UserReserved: nobody's in Windows; msvcrt/functions.js keeps a word of the thread's here. */
    USER_RESERVED: 0xac,
    /** ActivationContextStackPointer: the thread's (a fiber's own) stack of contexts. */
    ACTIVATION_STACK: 0x1a8,
    /** RealClientId: the process and thread ids again, as the kernel made them. */
    REAL_CLIENT_ID: 0x6b4,
    /** Win32ClientInfo: user32's own words of the thread (`user32/user-words.js`). */
    WIN32_CLIENT_INFO: 0x6cc,
    /**
     * StaticUnicodeString: a UNICODE_STRING over StaticUnicodeBuffer, the
     * 261 characters after it that ntdll builds names in.
     */
    STATIC_UNICODE_STRING: 0xbf8,
    STATIC_UNICODE_BUFFER: 0xc00,
    /**
     * DeallocationStack: the bottom of the stack's reservation, below the
     * committed StackLimit on Windows; GetCurrentThreadStackLimits' low end.
     */
    DEALLOCATION_STACK: 0xe0c,
    /** TlsSlots: the 64 values TlsGetValue and TlsSetValue keep, a pointer each. */
    TLS_SLOTS: 0xe10,
    /** DbgSsReserved[1]: the thread's debug object (DbgUiGetThreadDebugObject). */
    DEBUG_OBJECT: 0xf24,
    /** The thread's error mode, in ntdll's bits (RTL_SEM_*). */
    HARD_ERROR_MODE: 0xf28,
    /** GuaranteedStackBytes: what SetThreadStackGuarantee keeps for an overflow's handler. */
    GUARANTEED_STACK_BYTES: 0xf78,
    /** ReservedForOle: ole32's record of the thread (SOleTlsData). */
    RESERVED_FOR_OLE: 0xf80,
    /** FlsSlots: the running fiber's fibre-local values (fls.js), null until one is set. */
    FLS_SLOTS: 0xfb4,
    /** SameTebFlags, a WORD: HasFiberData (`HAS_FIBER_DATA`) among them. */
    SAME_TEB_FLAGS: 0xfca,
    /** Past the end of Windows' own: the C runtimes' words (`msvcrt/thread-words.js`). */
    RUNTIME_WORDS: 0x1000,
    /** The two pieces of files the thread is copying out of (`file-guest.js`). */
    FILE_READS: 0x1240,
    SIZE: 0x1248,
});

/** SameTebFlags' HasFiberData: the thread runs fibers, FiberData is the current one. */
export const HAS_FIBER_DATA = 0x0004;
/**
 * SameTebFlags' SkipThreadAttach: the thread was made with
 * THREAD_CREATE_FLAGS_SKIP_THREAD_ATTACH, and the loader tells no library of
 * its start or end and gives it no thread-local storage array.
 */
export const SKIP_THREAD_ATTACH = 0x0008;
/**
 * What NT_TIB's FiberData (its Version, the union's other half) holds for a
 * thread that runs no fiber, as Windows starts every thread.
 */
export const NO_FIBER = 0x1e00;

/** The critical section time-out the process block names, in days. */
const CRITICAL_SECTION_DAYS = 30n;

/** StaticUnicodeBuffer's size in bytes: 261 characters, its MaximumLength. */
const STATIC_UNICODE_BYTES = 261 * 2;

/**
 * The session every process here runs in: the interactive user's, the one
 * WTSGetActiveConsoleSessionId names. Its number is in the process block, in
 * ProcessIdToSessionId's answer and in the object namespace's
 * \Sessions\1\BaseNamedObjects, one value for all three.
 */
export const INTERACTIVE_SESSION = 1;

/** Field offsets in the process block. */
export const PEB = Object.freeze({
    INHERITED_ADDRESS_SPACE: 0x00,
    READ_IMAGE_FILE_EXEC_OPTIONS: 0x01,
    BEING_DEBUGGED: 0x02,
    IMAGE_BASE_ADDRESS: 0x08,
    LDR: 0x0c,
    PROCESS_PARAMETERS: 0x10,
    PROCESS_HEAP: 0x18,
    NUMBER_OF_PROCESSORS: 0x64,
    /** CriticalSectionTimeout: how long a critical section waits before it is reported. */
    CRITICAL_SECTION_TIMEOUT: 0x70,
    /** LoaderLock: the loader's RTL_CRITICAL_SECTION, held around a DLL's initialisation. */
    LOADER_LOCK: 0xa0,
    OS_MAJOR_VERSION: 0xa4,
    OS_MINOR_VERSION: 0xa8,
    OS_BUILD_NUMBER: 0xac,
    OS_CSD_VERSION: 0xae,
    OS_PLATFORM_ID: 0xb0,
    SESSION_ID: 0x1d4,
    CSD_VERSION: 0x1f0,
    SIZE: 0x230,
});

/**
 * Field offsets in `PEB_LDR_DATA`, the block `PEB.LDR` points at.
 *
 * Three circular `LIST_ENTRY` lists over the same set of modules, ordered
 * differently: a program that walks one of them -- anti-tamper code, a plugin
 * loader enumerating what is already loaded -- reads a real list, never a
 * null it dereferences on the first `Flink`.
 */
export const LDR_DATA = Object.freeze({
    LENGTH: 0x00,
    INITIALIZED: 0x04,
    SS_HANDLE: 0x08,
    IN_LOAD_ORDER_MODULE_LIST: 0x0c,
    IN_MEMORY_ORDER_MODULE_LIST: 0x14,
    IN_INITIALIZATION_ORDER_MODULE_LIST: 0x1c,
    SIZE: 0x24,
});

/**
 * Field offsets in `LDR_DATA_TABLE_ENTRY`, one per loaded module.
 *
 * The three `LIST_ENTRY` pairs are the same module's links in each of the
 * three orderings above; `FullDllName` and `BaseDllName` are `UNICODE_STRING`
 * descriptors -- a 16-bit length, a 16-bit room and a 32-bit pointer to
 * characters that live just past the entry, the same shape the process
 * parameter block's strings already use.
 */
export const LDR_ENTRY = Object.freeze({
    IN_LOAD_ORDER_LINKS: 0x00,
    IN_MEMORY_ORDER_LINKS: 0x08,
    IN_INITIALIZATION_ORDER_LINKS: 0x10,
    DLL_BASE: 0x18,
    ENTRY_POINT: 0x1c,
    SIZE_OF_IMAGE: 0x20,
    FULL_DLL_NAME: 0x24,
    BASE_DLL_NAME: 0x2c,
    FLAGS: 0x34,
    // LoadCount, TlsIndex (0: no TLS of the module's, -1: TLS the loader set
    // up, `hasThreadLocals`) and the rest of
    // Windows 7's entry, to LoadTime: zero. A program walking the list reads
    // them - a later Windows' DdagNode at 0x50, null where it has none - so
    // the names' characters start after them, not over them.
    LOAD_COUNT: 0x38,
    TLS_INDEX: 0x3a,
    SIZE: 0x78,
});

/**
 * Field offsets in the parameter block the process block points at.
 *
 * A program reads this far more often than it reads the process block itself:
 * its standard handles are here, its command line is here, and a C runtime's
 * startup checks the normalised flag before it trusts any of it. Leaving the
 * pointer to this block null is not a missing feature -- it is a null that a
 * program dereferences on its first frame, having every right to.
 */
export const PARAMS = Object.freeze({
    MAXIMUM_LENGTH: 0x00,
    LENGTH: 0x04,
    FLAGS: 0x08,
    DEBUG_FLAGS: 0x0c,
    CONSOLE_HANDLE: 0x10,
    CONSOLE_FLAGS: 0x14,
    STANDARD_INPUT: 0x18,
    STANDARD_OUTPUT: 0x1c,
    STANDARD_ERROR: 0x20,
    CURRENT_DIRECTORY: 0x24,
    DLL_PATH: 0x30,
    IMAGE_PATH_NAME: 0x38,
    COMMAND_LINE: 0x40,
    ENVIRONMENT: 0x48,
    SIZE: 0x290,
});

/**
 * The parameter block holds pointers rather than offsets from its start, and
 * says so with RTL_USER_PROC_PARAMS_NORMALIZED. A runtime that finds it clear
 * treats every pointer in the block as an offset and adds the block's address
 * to it: RtlCreateProcessParameters copying this process's directory read far
 * past the block.
 */
const PARAMS_NORMALIZED = 0x1;

/** Where the parameter block sits inside the process block's own allocation. */
const PARAMS_OFFSET = 0x300;
/** The same in a 64-bit process, whose process block runs past 0x300. */
const PARAMS_OFFSET64 = 0x400;

/** Room after the parameter block for the strings it points at. */
const STRING_ARENA = 0x400;

/**
 * The same blocks in a 64-bit process, where every pointer, handle and
 * `SIZE_T` among their fields is a quadword: the thread block GS points at
 * (NT_TIB64 and what follows it), the process block, its loader data and
 * module entries, and the parameter block. The offsets are the x64 ones a
 * program's compiler built in -- `mov rax, gs:[0x58]` for a thread-local
 * variable, `gs:[0x30]` for the block's own address, `gs:[0x10]` for the
 * stack limit a stack probe compares against.
 */
export const TEB64 = Object.freeze({
    EXCEPTION_LIST: 0x00,
    STACK_BASE: 0x08,
    STACK_LIMIT: 0x10,
    SUB_SYSTEM_TIB: 0x18,
    FIBER_DATA: 0x20,
    ARBITRARY_USER_POINTER: 0x28,
    SELF: 0x30,
    ENVIRONMENT_POINTER: 0x38,
    PROCESS_ID: 0x40,
    THREAD_ID: 0x48,
    ACTIVE_RPC_HANDLE: 0x50,
    TLS_POINTER: 0x58,
    PEB: 0x60,
    LAST_ERROR: 0x68,
    USER_RESERVED: 0xe8,
    ACTIVATION_STACK: 0x2c8,
    REAL_CLIENT_ID: 0x7d8,
    WIN32_CLIENT_INFO: 0x800,
    STATIC_UNICODE_STRING: 0x1258,
    STATIC_UNICODE_BUFFER: 0x1268,
    DEALLOCATION_STACK: 0x1478,
    TLS_SLOTS: 0x1480,
    DEBUG_OBJECT: 0x16a8,
    HARD_ERROR_MODE: 0x16b0,
    GUARANTEED_STACK_BYTES: 0x1748,
    RESERVED_FOR_OLE: 0x1758,
    FLS_SLOTS: 0x17c8,
    SAME_TEB_FLAGS: 0x17ee,
    // Past TlsSlots (0x1480) and TlsLinks, the fields a program reads.
    RUNTIME_WORDS: 0x1840,
    FILE_READS: 0x1a80,
    SIZE: 0x1a88,
});

export const PEB64 = Object.freeze({
    INHERITED_ADDRESS_SPACE: 0x00,
    READ_IMAGE_FILE_EXEC_OPTIONS: 0x01,
    BEING_DEBUGGED: 0x02,
    IMAGE_BASE_ADDRESS: 0x10,
    LDR: 0x18,
    PROCESS_PARAMETERS: 0x20,
    PROCESS_HEAP: 0x30,
    NUMBER_OF_PROCESSORS: 0xb8,
    CRITICAL_SECTION_TIMEOUT: 0xc0,
    LOADER_LOCK: 0x110,
    OS_MAJOR_VERSION: 0x118,
    OS_MINOR_VERSION: 0x11c,
    OS_BUILD_NUMBER: 0x120,
    OS_CSD_VERSION: 0x122,
    OS_PLATFORM_ID: 0x124,
    SESSION_ID: 0x2c0,
    CSD_VERSION: 0x2e8,
    SIZE: 0x380,
});

export const LDR_DATA64 = Object.freeze({
    LENGTH: 0x00,
    INITIALIZED: 0x04,
    SS_HANDLE: 0x08,
    IN_LOAD_ORDER_MODULE_LIST: 0x10,
    IN_MEMORY_ORDER_MODULE_LIST: 0x20,
    IN_INITIALIZATION_ORDER_MODULE_LIST: 0x30,
    SIZE: 0x58,
});

export const LDR_ENTRY64 = Object.freeze({
    IN_LOAD_ORDER_LINKS: 0x00,
    IN_MEMORY_ORDER_LINKS: 0x10,
    IN_INITIALIZATION_ORDER_LINKS: 0x20,
    DLL_BASE: 0x30,
    ENTRY_POINT: 0x38,
    SIZE_OF_IMAGE: 0x40,
    FULL_DLL_NAME: 0x48,
    BASE_DLL_NAME: 0x58,
    FLAGS: 0x68,
    // To LoadTime, as `LDR_ENTRY` has it: a later Windows' DdagNode is at 0x98.
    LOAD_COUNT: 0x6c,
    TLS_INDEX: 0x6e,
    SIZE: 0xe0,
});

export const PARAMS64 = Object.freeze({
    MAXIMUM_LENGTH: 0x00,
    LENGTH: 0x04,
    FLAGS: 0x08,
    DEBUG_FLAGS: 0x0c,
    CONSOLE_HANDLE: 0x10,
    CONSOLE_FLAGS: 0x18,
    STANDARD_INPUT: 0x20,
    STANDARD_OUTPUT: 0x28,
    STANDARD_ERROR: 0x30,
    CURRENT_DIRECTORY: 0x38,
    DLL_PATH: 0x50,
    IMAGE_PATH_NAME: 0x60,
    COMMAND_LINE: 0x70,
    ENVIRONMENT: 0x80,
    SIZE: 0x410,
});

/**
 * Every block's layout for a pointer of `size` bytes, and the pointer's own
 * width: a 32-bit process's, or with 8 a 64-bit one's.
 *
 * @param {number} [size]  4 or 8; 4 by default
 */
export function blockLayouts(size = 4){
    return size === 8
        ? { pointer: 8, teb: TEB64, peb: PEB64, ldr: LDR_DATA64, entry: LDR_ENTRY64,
            params: PARAMS64 }
        : { pointer: 4, teb: TEB, peb: PEB, ldr: LDR_DATA, entry: LDR_ENTRY, params: PARAMS };
}

/** No handler is registered yet, and this is how a thread says so. */
export const END_OF_EXCEPTION_LIST = 0xffffffff;

/**
 * How many images' blocks the array behind FS:[0x2c] (GS:[0x58]) holds:
 * ThreadLocalStoragePointer, the loader's, indexed by the number it writes
 * into each image's _tls_index -- the program's own image 0, then the
 * libraries with thread-local storage in the order they are loaded. It is
 * not where TlsAlloc's slots are (`TEB.TLS_SLOTS`): a program compiled to
 * reach its own image's variables as `fs:[0x2c]` then `[eax]`, index 0
 * assumed, finds its block there whatever TlsAlloc has handed out.
 */
export const TLS_SLOTS = 1088;

/**
 * @typedef {Object} LoadedModule
 * @property {string} name       The module's own name, `BaseDllName`.
 * @property {number} base       `DllBase`.
 * @property {number} [size]     `SizeOfImage`; absent reads as zero.
 * @property {number} [entryPoint]
 * @property {string} [path]     The full path, `FullDllName`; absent falls back to `name`.
 */

/**
 * @typedef {Object} ThreadLocal
 * An image's thread-local block, as each thread gets a copy of it.
 * @property {number} slot          The slot the loader gave the image.
 * @property {Uint8Array} template  What every copy starts as.
 * @property {number} size          The template and the zeroes after it.
 */

/**
 * @param {Object} options
 * @param {(bytes: number) => number} options.allocate
 *        Guest memory, zeroed, for what lives as long as the process.
 * @param {{ allocate: (bytes: number) => number, free: (address: number) => void }}
 *     [options.threadMemory]
 *        Guest memory a thread's blocks are taken from and given back to,
 *        `allocate` answering zero when it has no room. Without it they come
 *        from `options.allocate` and are never given back.
 * @param {import('../../../system/port.js').Port} options.guest  the process's memory
 * @param {number} options.processId
 * @param {{ major: number, minor: number, build: number, servicePackMajor?: number,
 *     servicePackMinor?: number, csdVersion?: string }} options.version
 *        The Windows the machine is: the numbers, and the service pack as a
 *        pair and as text, which is how the block keeps it.
 * @param {number} options.imageBase
 * @param {number} [options.processHeap]  The handle GetProcessHeap answers.
 * @param {string} [options.imagePath]
 * @param {string} [options.commandLine]
 * @param {string} [options.currentDirectory]
 * @param {{ input: number, output: number, error: number }} [options.standardHandles]
 * @param {number} [options.loaderLock]  The loader's critical section, which PEB->LoaderLock
 *        names; absent, the field stays zero.
 * @param {number} [options.processors]  How many processors the machine has --
 *        the process's executors, which the kernel knows once the processor
 *        layer is made; absent, one.
 * @param {LoadedModule[]} [options.modules]
 *        Every module mapped before the process's first instruction runs --
 *        the loader's own module table, snapshotted here once. `addModule`
 *        on the returned object is how one loaded later, by `LoadLibrary`,
 *        joins the same three lists.
 * @param {number} [options.pointerSize]  8 for a 64-bit process, whose blocks
 *        are the x64 ones (`blockLayouts`); absent, 4.
 * @returns {any}
 */
export function createProcessBlocks(options){
    const { allocate, guest, processId, version, imageBase } = options;
    const { pointer, teb: tebFields, peb: pebFields, ldr: ldrFields, entry: entryFields,
        params: paramsFields } = blockLayouts(options.pointerSize);
    /**
     * A UNICODE_STRING at `at` over `text` written at `buffer`: the length
     * excludes the terminator and the maximum includes it, which is how a
     * caller tells a full buffer from one with room left. Two 16-bit counts
     * and an aligned pointer: sixteen bytes with a 64-bit one, the four
     * between them zero. Answers the bytes the text took.
     *
     * @param {number} at @param {number} buffer @param {string} text
     */
    const setUnicodeString = (at, buffer, text)=>{
        // The memory port alone is handed here, before the process's text exists.
        for (let unit = 0; unit <= text.length; unit++)
        {
            guest.set16(buffer + unit * 2, unit < text.length ? text.charCodeAt(unit) : 0);
        }
        guest.set32(at, (text.length * 2 | (text.length * 2 + 2) << 16) >>> 0);
        if (pointer === 8)
        {
            guest.set32(at + 4, 0);
        }
        guest.setPtr(at + pointer, buffer);
        return text.length * 2 + 2;
    };
    const imagePath = options.imagePath ?? '';
    const commandLine = options.commandLine ?? '';
    const currentDirectory = options.currentDirectory ?? '';
    const standardHandles = options.standardHandles ?? { input: 0, output: 0, error: 0 };
    // One allocation for the process block, its parameter block and the strings
    // those point at. They are one object as far as a program is concerned, and
    // separate allocations would let one move without the other.
    const paramsOffset = pointer === 8 ? PARAMS_OFFSET64 : PARAMS_OFFSET;
    const peb = allocate(paramsOffset + paramsFields.SIZE + STRING_ARENA);
    const params = peb + paramsOffset;

    guest.fill(peb, 0, paramsOffset + paramsFields.SIZE + STRING_ARENA);
    guest.setPtr(peb + pebFields.IMAGE_BASE_ADDRESS, imageBase);
    guest.setPtr(peb + pebFields.PROCESS_PARAMETERS, params);
    // Read without a call wherever GetProcessHeap is compiled inline, as
    // NtCurrentTeb()->Peb->ProcessHeap: a null here is a heap nothing can
    // allocate from, and a program that tests the pointer it gets back takes
    // every allocation as out of memory.
    guest.setPtr(peb + pebFields.PROCESS_HEAP, options.processHeap ?? 0);
    guest.set32(peb + pebFields.OS_MAJOR_VERSION, version.major);
    guest.set32(peb + pebFields.OS_MINOR_VERSION, version.minor);
    // Two WORDs, written as the DWORD they make up: the build, then the
    // service pack with its major number in the high byte.
    guest.set32(peb + pebFields.OS_BUILD_NUMBER, (version.build & 0xffff
        | ((version.servicePackMajor ?? 0) & 0xff) << 24
        | ((version.servicePackMinor ?? 0) & 0xff) << 16) >>> 0);
    guest.set32(peb + pebFields.OS_PLATFORM_ID, 2); // VER_PLATFORM_WIN32_NT
    // Read directly by a runtime sizing its thread pool, without a call.
    guest.set32(peb + pebFields.NUMBER_OF_PROCESSORS, options.processors ?? 1);
    // Read straight from the block by code naming its session's objects.
    guest.set32(peb + pebFields.SESSION_ID, INTERACTIVE_SESSION);
    // The loader's lock, which code asking whether its thread is inside a
    // DLL's initialisation reads without a call: its owner against its own id.
    if (options.loaderLock)
    {
        guest.setPtr(peb + pebFields.LOADER_LOCK, options.loaderLock);
    }
    // Thirty days in 100-nanosecond units, relative (negative), as the
    // session manager's default sets it.
    guest.set64(peb + pebFields.CRITICAL_SECTION_TIMEOUT,
        -CRITICAL_SECTION_DAYS * 24n * 3600n * 10_000_000n);

    // Strings are laid out after the parameter block, in the same allocation.
    let strings = params + paramsFields.SIZE;

    /**
     * A UNICODE_STRING written in place: its length in bytes, the room it has,
     * and a pointer to characters that live just past the block.
     *
     * @param {number} at    Where the descriptor goes.
     * @param {string} text
     */
    const writeUnicodeString = (at, text)=>{
        strings += setUnicodeString(at, strings, text) + 2 & ~1;
    };

    // The service pack's name, in the room between the block and its
    // parameters rather than in the arena the parameters' strings share.
    // Empty when there is none: a reader copies it without looking first.
    const csdVersion = version.csdVersion ?? '';
    setUnicodeString(peb + pebFields.CSD_VERSION, peb + pebFields.SIZE, csdVersion);

    guest.set32(params + paramsFields.MAXIMUM_LENGTH, paramsFields.SIZE + STRING_ARENA);
    guest.set32(params + paramsFields.LENGTH, paramsFields.SIZE);
    guest.set32(params + paramsFields.FLAGS, PARAMS_NORMALIZED);
    guest.setPtr(params + paramsFields.STANDARD_INPUT, standardHandles.input);
    guest.setPtr(params + paramsFields.STANDARD_OUTPUT, standardHandles.output);
    guest.setPtr(params + paramsFields.STANDARD_ERROR, standardHandles.error);
    writeUnicodeString(params + paramsFields.IMAGE_PATH_NAME, imagePath);
    writeUnicodeString(params + paramsFields.COMMAND_LINE, commandLine);
    writeUnicodeString(params + paramsFields.CURRENT_DIRECTORY, currentDirectory);

    // PEB_LDR_DATA and its three lists of loaded modules. Never left null: a
    // program that walks one starting from PEB->Ldr -- anti-tamper code, a
    // plugin loader enumerating what is already there -- has every right to a
    // real circular list, the way any other process's loader leaves it.
    const ldr = allocate(ldrFields.SIZE);
    guest.fill(ldr, 0, ldrFields.SIZE);
    guest.setPtr(peb + pebFields.LDR, ldr);
    guest.set32(ldr + ldrFields.LENGTH, ldrFields.SIZE);
    guest.set32(ldr + ldrFields.INITIALIZED, 1);

    const loadHead = ldr + ldrFields.IN_LOAD_ORDER_MODULE_LIST;
    const memoryHead = ldr + ldrFields.IN_MEMORY_ORDER_MODULE_LIST;
    const initHead = ldr + ldrFields.IN_INITIALIZATION_ORDER_MODULE_LIST;
    // Empty is circular too: a list of nothing still answers Flink === Blink
    // === its own address, or a walk that checks "have I got back to the
    // head" never does.
    for (const head of [loadHead, memoryHead, initHead])
    {
        guest.setPtr(head, head);
        guest.setPtr(head + pointer, head);
    }
    /**
     * Each list's nodes after its head, in order: what linking and unlinking
     * are done from, since nothing here reads guest memory back.
     *
     * @type {Map<number, number[]>}
     */
    const lists = new Map([[loadHead, []], [memoryHead, []], [initHead, []]]);
    /** Each module's entry, by its base. @type {Map<number, number>} */
    const entries = new Map();
    /** Entries of modules loaded after the start, which an unload gives back. @type {Set<number>} */
    const freeable = new Set();
    /** Whether the modules mapped before the start have been entered. */
    let started = false;

    /**
     * `InsertTailList`, done by hand: nothing here keeps a live pointer into
     * guest memory to call the real one on, only the address it would be at.
     *
     * @param {number} head @param {number} node
     */
    const insertTail = (head, node)=>{
        const nodes = /** @type {number[]} */ (lists.get(head));
        const tail = nodes.at(-1) ?? head;
        guest.setPtr(node, head);
        guest.setPtr(node + pointer, tail);
        guest.setPtr(tail, node);
        guest.setPtr(head + pointer, node);
        nodes.push(node);
    };

    /**
     * `RemoveEntryList`: the neighbours are joined around the node.
     *
     * @param {number} head @param {number} node
     */
    const remove = (head, node)=>{
        const nodes = /** @type {number[]} */ (lists.get(head));
        const at = nodes.indexOf(node);
        if (at < 0)
        {
            return;
        }
        const before = at > 0 ? nodes[at - 1] : head;
        const after = at + 1 < nodes.length ? nodes[at + 1] : head;
        guest.setPtr(before, after);
        guest.setPtr(after + pointer, before);
        nodes.splice(at, 1);
    };

    /**
     * Joins one more module to all three lists -- the loader's own table at
     * process start, or a library `LoadLibrary` mapped afterwards. What a
     * name lacks in one order it never lacks in another: this is the one
     * place a module enters the process's module list at all.
     *
     * @param {LoadedModule} module
     * @returns {number} the entry's own address
     */
    const addModule = module=>{
        const fullName = module.path ?? module.name;
        const baseName = module.name;
        const bytes = entryFields.SIZE + fullName.length * 2 + 2 + baseName.length * 2 + 2;
        // One loaded once the process runs has its entry from the memory a
        // thread's blocks come from, which gives it back when the library is
        // unloaded: a program that loads and frees a library every second --
        // SDL looking for a controller -- spent the startup span, which never
        // gives anything back, and the next load failed.
        const entry = started && options.threadMemory
            ? options.threadMemory.allocate(bytes) : allocate(bytes);
        if (started && options.threadMemory)
        {
            freeable.add(entry);
        }
        guest.fill(entry, 0, entryFields.SIZE);
        guest.setPtr(entry + entryFields.DLL_BASE, module.base);
        guest.setPtr(entry + entryFields.ENTRY_POINT, module.entryPoint ?? 0);
        guest.set32(entry + entryFields.SIZE_OF_IMAGE, module.size ?? 0);

        const fullNameBuffer = entry + entryFields.SIZE;
        const baseNameBuffer = fullNameBuffer + fullName.length * 2 + 2;
        // Each module entry owns exactly as much string room as its two names need.
        setUnicodeString(entry + entryFields.FULL_DLL_NAME, fullNameBuffer, fullName);
        setUnicodeString(entry + entryFields.BASE_DLL_NAME, baseNameBuffer, baseName);

        insertTail(loadHead, entry + entryFields.IN_LOAD_ORDER_LINKS);
        insertTail(memoryHead, entry + entryFields.IN_MEMORY_ORDER_LINKS);
        insertTail(initHead, entry + entryFields.IN_INITIALIZATION_ORDER_LINKS);
        entries.set(wholeAddress(module.base), entry);
        return entry;
    };

    /**
     * Takes a module FreeLibrary unloaded out of all three lists. Its entry
     * stays where it was, unlinked, as the loader leaves it.
     *
     * @param {number} base
     */
    const removeModule = base=>{
        const entry = entries.get(wholeAddress(base));
        if (entry === undefined)
        {
            return;
        }
        remove(loadHead, entry + entryFields.IN_LOAD_ORDER_LINKS);
        remove(memoryHead, entry + entryFields.IN_MEMORY_ORDER_LINKS);
        remove(initHead, entry + entryFields.IN_INITIALIZATION_ORDER_LINKS);
        entries.delete(wholeAddress(base));
        if (freeable.delete(entry))
        {
            options.threadMemory?.free(entry);
        }
    };

    for (const module of options.modules ?? [])
    {
        addModule(module);
    }
    started = true;

    // A thread's blocks go when it does: a program that makes a thread per
    // task and lets each one end has only ever had a few alive, however many
    // it has made.
    const threadMemory = options.threadMemory ?? { allocate, free: ()=>{} };
    /**
     * Every block a thread was given, by its environment block: the block and
     * its thread-local array, and its copy of each image's thread-local block
     * by the slot it is in.
     *
     * @type {Map<number, { tls: number, blocks: number[], exceptionCell?: number,
     *     locals: Map<number, number> }>}
     */
    const threadHeld = new Map();
    /**
     * A thread's copy of an image's block, written in full at `at` -- the
     * memory may be what an ended thread left -- and named in its array.
     *
     * @param {number} tls @param {ThreadLocal} local @param {number} at
     */
    const copyLocal = (tls, { slot, template, size }, at)=>{
        guest.fill(at, 0, size);
        guest.setBytes(at, template);
        guest.setPtr(tls + (slot >>> 0) * pointer, at);
    };

    return {
        peb,
        params,
        ldr,
        addModule,
        removeModule,
        /**
         * A loaded module's LDR_DATA_TABLE_ENTRY, by its base; zero for one
         * not on the lists.
         *
         * @param {number} base
         */
        entryOf: base=>entries.get(wholeAddress(base)) ?? 0,
        /**
         * A module with thread-local storage the loader set up: its entry's
         * TlsIndex reads -1, as Windows (since Vista, which allocates static
         * TLS dynamically) leaves it for every such module; 0 is a module
         * with none (Wine's loader.c check_tls_index).
         *
         * @param {number} base
         */
        hasThreadLocals: base=>{
            const entry = entries.get(wholeAddress(base));
            if (entry !== undefined)
            {
                guest.set16(entry + entryFields.TLS_INDEX, 0xffff);
            }
        },

        /**
         * A block for one thread, with its own thread-local array and its own
         * copy of each image's thread-local block.
         *
         * The array is separate from the block because a program indexes it by
         * the number the loader gave each image, and the block has no room
         * reserved for one -- on Windows it is allocated apart and pointed at.
         * TlsGetValue's slots are the block's own (`TLS_SLOTS`), zero here.
         *
         * Each is written in full, because the memory may be what an ended
         * thread was given: its block naming that thread, its locals as that
         * thread left them.
         *
         * @param {Object} thread
         * @param {number} thread.id
         * @param {number} thread.stackBase   The highest address of its stack.
         * @param {number} thread.stackLimit  The lowest.
         * @param {ThreadLocal[]} [thread.locals]
         *        Copied into the array at their slots; a slot past it has
         *        nowhere to go and is left out.
         * @returns {{ teb: number, tls: number } | null} null, and nothing
         *     taken, when the thread memory has no room for all of them
         */
        createThreadBlock({ id, stackBase, stackLimit, locals = [] }){
            /** @type {number[]} */
            const taken = [];
            /** @param {number} bytes */
            const take = bytes=>{
                const at = threadMemory.allocate(bytes);
                if (at !== 0)
                {
                    taken.push(at);
                }
                return at;
            };
            const refused = ()=>{
                for (const at of taken)
                {
                    threadMemory.free(at);
                }
                return null;
            };
            const teb = take(tebFields.SIZE);
            const tls = teb === 0 ? 0 : take(TLS_SLOTS * pointer);
            if (tls === 0)
            {
                return refused();
            }
            guest.fill(teb, 0, tebFields.SIZE);
            guest.fill(tls, 0, TLS_SLOTS * pointer);
            /** @type {Map<number, number>} */
            const copies = new Map();
            for (const local of locals)
            {
                if (local.slot >>> 0 >= TLS_SLOTS)
                {
                    continue;
                }
                const at = take(local.size);
                if (at === 0)
                {
                    return refused();
                }
                copyLocal(tls, local, at);
                copies.set(local.slot >>> 0, at);
            }

            // No handler registered yet. Zero would be an address, and a
            // dispatcher walking the chain would follow it. A 64-bit thread
            // has no chain: its handlers are found through the images'
            // unwind tables, and the field is zero.
            if (pointer === 4)
            {
                guest.set32(teb + tebFields.EXCEPTION_LIST, END_OF_EXCEPTION_LIST);
            }
            guest.setPtr(teb + tebFields.STACK_BASE, stackBase);
            guest.setPtr(teb + tebFields.STACK_LIMIT, stackLimit);
            guest.setPtr(teb + tebFields.FIBER_DATA, NO_FIBER);
            // The whole stack is committed here, so its reservation begins
            // where its limit is.
            guest.setPtr(teb + tebFields.DEALLOCATION_STACK, stackLimit);
            // Programs read this to get the block's own address, because FS
            // cannot be turned into a pointer any other way.
            guest.setPtr(teb + tebFields.SELF, teb);
            guest.setPtr(teb + tebFields.PROCESS_ID, processId);
            guest.setPtr(teb + tebFields.THREAD_ID, id);
            guest.setPtr(teb + tebFields.TLS_POINTER, tls);
            guest.setPtr(teb + tebFields.PEB, peb);
            // The block's names as Windows makes them before the thread runs.
            guest.setPtr(teb + tebFields.REAL_CLIENT_ID, processId);
            guest.setPtr(teb + tebFields.REAL_CLIENT_ID + pointer, id);
            guest.set32(teb + tebFields.STATIC_UNICODE_STRING, STATIC_UNICODE_BYTES << 16);
            guest.setPtr(teb + tebFields.STATIC_UNICODE_STRING + pointer,
                teb + tebFields.STATIC_UNICODE_BUFFER);

            threadHeld.set(teb, { tls, blocks: [teb, tls], locals: copies });
            return { teb, tls };
        },

        /**
         * The CRT's exception pointer cell belongs to this thread for as
         * long as its TLS does. Allocate it only on first use.
         *
         * @param {number} teb
         */
        exceptionCell(teb){
            const held = threadHeld.get(teb);
            if (!held || held.exceptionCell)
            {
                return held?.exceptionCell ?? 0;
            }
            const cell = threadMemory.allocate(pointer);
            if (cell)
            {
                held.blocks.push(cell);
                guest.setPtr(cell, 0);
                held.exceptionCell = cell;
            }
            return cell;
        },

        /**
         * Gives back everything `createThreadBlock` and `addThreadLocal` gave
         * a thread: for once the thread has ended and runs nowhere, since
         * until then it still reads and writes them.
         *
         * @param {number} teb
         * @returns {boolean} false for a block this did not make, or gave back already
         */
        releaseThreadBlock(teb){
            const held = threadHeld.get(teb);
            if (held === undefined)
            {
                return false;
            }
            threadHeld.delete(teb);
            for (const at of [...held.blocks, ...held.locals.values()])
            {
                threadMemory.free(at);
            }
            return true;
        },

        /**
         * A copy of an image loaded after the threads were made in each of
         * their arrays, at the image's slot: every thread holding a block has
         * one from now on, as the loader gives each existing thread one when a
         * library with thread-local storage is loaded at run time. A thread
         * made later is given its copy by `createThreadBlock`.
         *
         * @param {ThreadLocal} local
         * @returns {boolean} false, and nothing taken or written, when the
         *     slot is past the array or the thread memory has no room for
         *     every thread's copy
         */
        addThreadLocal(local){
            const slot = local.slot >>> 0;
            if (slot >= TLS_SLOTS)
            {
                return false;
            }
            /** @type {[{ tls: number, locals: Map<number, number> }, number][]} */
            const given = [];
            for (const held of threadHeld.values())
            {
                const at = threadMemory.allocate(local.size);
                if (at === 0)
                {
                    for (const [each, copy] of given)
                    {
                        threadMemory.free(copy);
                        each.locals.delete(slot);
                        guest.setPtr(each.tls + slot * pointer, 0);
                    }
                    return false;
                }
                copyLocal(held.tls, local, at);
                held.locals.set(slot, at);
                given.push([held, at]);
            }
            return true;
        },

        /**
         * Takes every thread's copy at a slot back out of its array, as the
         * loader does when the library that slot was given to is unloaded:
         * the copy is given back and the slot reads zero.
         *
         * @param {number} slot
         */
        removeThreadLocal(slot){
            for (const held of threadHeld.values())
            {
                const at = held.locals.get(slot >>> 0);
                if (at !== undefined)
                {
                    held.locals.delete(slot >>> 0);
                    threadMemory.free(at);
                    guest.setPtr(held.tls + (slot >>> 0) * pointer, 0);
                }
            }
        },
    };
}

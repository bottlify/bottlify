/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The small minidump (minidumpapiset.h, MiniDumpNormal): what a debugger needs to show where each
 * thread stood - the threads with their contexts and stacks, the modules, the exception and the
 * system. The tables are made in one block of the program's memory and written before the stacks,
 * which go to the file from where they lie.
 */

const SIGNATURE = 0x504d444d;
const VERSION = 0xa793;
/** MINIDUMP_STREAM_TYPE. */
export const STREAM = Object.freeze({ THREADS: 3, MODULES: 4, MEMORY: 5, EXCEPTION: 6,
    SYSTEM: 7 });
const HEADER_BYTES = 32;
const DIRECTORY_BYTES = 12;
const THREAD_BYTES = 48;
const MODULE_BYTES = 108;
const MEMORY_BYTES = 16;
const EXCEPTION_BYTES = 168;
const SYSTEM_BYTES = 56;
/** EXCEPTION_MAXIMUM_PARAMETERS. */
const PARAMETERS = 15;
/** More than any thread of a program uses of its stack; a longer one is cut at its far end. */
const MOST_STACK = 0x100000;

const ERROR_NOT_SUPPORTED = 50;
const THREAD_ALL_ACCESS = 0x1fffff;
/** CONTEXT_ALL, and the record's size, by the pointer's. */
const CONTEXTS = { 4: { all: 0x1003f, flags: 0, size: 0x2cc, sp: 0xc4, ip: 0xb8 },
    8: { all: 0x10001f, flags: 0x30, size: 0x4d0, sp: 0x98, ip: 0xf8 } };
/** PROCESSOR_ARCHITECTURE_INTEL and _AMD64. */
const PROCESSOR = { 4: 0, 8: 9 };
/** How much code is kept to either side of where the program failed. */
const AROUND = 128;
/** An empty string: the service pack's. */
const CSD_BYTES = 6;
/** The one kind written: others ask for more, which is said. */
const MINIDUMP_NORMAL = 0;

/**
 * @typedef {{ name?: string, path?: string, base: number, size: number }} Module
 * @typedef {{ id: number, tebAddress: number }} Thread
 * @typedef {{ from: number, bytes: number }} Range
 * @typedef {{ thread: number, record: number, context: number }} Fault
 * @typedef {(name: string, args: number[]) => Promise<number>} Call
 */

/**
 * `modulePath`: as GetModuleFileName answers it; `isOwn`: whether a handle is of this process;
 * `asCaller`: kernel32's calls as the thread's that calls now, after a wait too; `now`:
 * milliseconds since 1970; `system`: its version as GetVersion answers it.
 * @typedef {{ guest: import('../common/guest.js').Guest, modules: () => Module[],
 *     modulePath: (base: number) => string | null, threads: () => Thread[],
 *     asCaller: () => Call, callerThread: () => unknown,
 *     isOwn: (process: number) => boolean, now: () => number,
 *     system: () => { version: number, processors: number } } & Given} MinidumpHost
 */
/**
 * @typedef {{ allocate: (bytes: number) => number, release: (address: number) => void,
 *     setLastError: (code: number) => void,
 *     divergence?: (api: string, detail: string, kind?: string) => void }} Given
 */

/** @param {MinidumpHost} host */
export function createMinidump(host){
    const { guest } = host;
    const width = guest.pointerSize === 8 ? 8 : 4;
    const CONTEXT = CONTEXTS[width];

    /** A value of the program's memory, or `missing` where nothing is mapped: a dump of a program
     * that has crashed says what it can. @param {() => number} of @param {number} missing */
    const mapped = (of, missing)=>{
        try
        {
            return of();
        }
        catch (e){
            if (/** @type {{ code?: string }} */ (e)?.code !== 'GUEST_ACCESS')
            {
                throw e;
            }
            return missing;
        }
    };

    /** From a stack pointer to its stack's base, by the thread's block; nothing for a pointer that
     * is on no stack of its. @param {number} teb @param {number} sp @returns {Range} */
    const stackOf = (teb, sp)=>{
        const top = guest.ptr(teb + width);
        const isOn = sp >= guest.ptr(teb + 2 * width) && sp < top;
        return { from: isOn ? sp : 0, bytes: isOn ? Math.min(top - sp, MOST_STACK) : 0 };
    };

    /** The exception a program hands over (packed to four bytes), or null.
     * @param {number} at @returns {Fault | null} */
    const handedOver = at=>{
        const pointers = at === 0 ? 0 : guest.ptr(at + 4);
        return pointers === 0 ? null : { thread: guest.u32(at), record: guest.ptr(pointers),
            context: guest.ptr(pointers + width) };
    };

    /** The process's threads, the caller's alone running, and their handles.
     * @param {Call} call @param {unknown} caller */
    const stopped = async(call, caller)=>{
        /** @type {{ handle: number, isCaller: boolean, thread: Thread }[]} */
        const held = [];
        for (const thread of [...host.threads()])
        {
            const handle = await call('OpenThread', [THREAD_ALL_ACCESS, 0, thread.id]);
            if (handle !== 0)
            {
                const isCaller = thread === caller;
                isCaller || await call('SuspendThread', [handle]);
                held.push({ handle, isCaller, thread });
            }
        }
        return held;
    };
    /** @param {Call} call @param {Awaited<ReturnType<typeof stopped>>} held */
    const goOn = async(call, held)=>{
        for (const { handle, isCaller } of held)
        {
            isCaller || await call('ResumeThread', [handle]);
            await call('CloseHandle', [handle]);
        }
    };

    /**
     * The dump of this process written to a file: whether all of it was.
     *
     * @param {number} file @param {number} exceptionAt  a MINIDUMP_EXCEPTION_INFORMATION, or 0
     */
    const write = async(file, exceptionAt)=>{
        const fault = handedOver(exceptionAt);
        const call = host.asCaller();
        const held = await stopped(call, host.callerThread());
        const modules = host.modules();
        const names = modules.map(one=>one.path ?? host.modulePath(one.base) ?? one.name ?? '');
        const bytes = Math.ceil((HEADER_BYTES + 5 * DIRECTORY_BYTES + SYSTEM_BYTES + 16
            + EXCEPTION_BYTES + held.length * (THREAD_BYTES + MEMORY_BYTES + CONTEXT.size)
            + MEMORY_BYTES + modules.length * MODULE_BYTES + CSD_BYTES
            + names.reduce((sum, name)=>sum + 6 + 2 * name.length, 0)
            // Each of them on four bytes.
            + 4 * (modules.length + 8)) / 8) * 8;
        const block = host.allocate(bytes + 8);
        try
        {
            if (block === 0)
            {
                return false;
            }
            guest.fill(block, 0, bytes + 8);
            const ranges = await tables(block, bytes, { call, fault, held, modules, names });
            const count = block + bytes;
            for (const { from, bytes: length } of [{ from: block, bytes }, ...ranges])
            {
                if (await call('WriteFile', [file, from, length, count, 0]) === 0
                    || guest.u32(count) !== length)
                {
                    return false;
                }
            }
            return true;
        }
        finally
        {
            block !== 0 && host.release(block);
            await goOn(call, held);
        }
    };

    /**
     * Everything but the memory of the threads, at `block`: what is to follow it in the file.
     *
     * @param {number} block @param {number} bytes  where the file goes on past it
     * @param {{ call: Call, fault: Fault | null, held: Awaited<ReturnType<typeof stopped>>,
     *     modules: Module[],
     *     names: string[] }} what @returns {Promise<Range[]>}
     */
    const tables = async(block, bytes, { call, fault, held, modules, names })=>{
        let end = HEADER_BYTES + 5 * DIRECTORY_BYTES;
        let streams = 0;
        /** @param {number} at @param {number} value */
        const put = (at, value)=>guest.set32(block + at, value);
        /** @param {number} at @param {number} value */
        const putQuad = (at, value)=>{
            put(at, value >>> 0);
            put(at + 4, Math.floor(value / 2 ** 32));
        };
        /** @param {number} length */
        const room = length=>{
            const at = Math.ceil(end / 4) * 4;
            end = at + length;
            return at;
        };
        /** A stream's room and its line in the directory. @param {number} kind
         * @param {number} length */
        const stream = (kind, length)=>{
            const at = room(length);
            const line = HEADER_BYTES + streams++ * DIRECTORY_BYTES;
            put(line, kind);
            put(line + 4, length);
            put(line + 8, at);
            return at;
        };
        /** MINIDUMP_STRING. @param {string} value */
        const text = value=>{
            const at = room(4 + 2 * value.length + 2);
            put(at, 2 * value.length);
            for (let k = 0; k < value.length; k++)
            {
                guest.set16(block + at + 4 + 2 * k, value.charCodeAt(k));
            }
            return at;
        };

        const system = stream(STREAM.SYSTEM, SYSTEM_BYTES);
        const { version, processors } = host.system();
        guest.set16(block + system, PROCESSOR[width]);
        guest.set8(block + system + 6, processors);
        // VER_NT_WORKSTATION, VER_PLATFORM_WIN32_NT.
        guest.set8(block + system + 7, 1);
        [version & 0xff, version >>> 8 & 0xff, version >>> 16, 2].forEach((value, k)=>
            put(system + 8 + 4 * k, value));
        put(system + 24, text(''));

        const list = stream(STREAM.MODULES, 4 + modules.length * MODULE_BYTES);
        put(list, modules.length);
        modules.forEach(({ base, size }, k)=>{
            const at = list + 4 + k * MODULE_BYTES;
            const nt = base + mapped(()=>guest.u32(base + 0x3c), 0);
            putQuad(at, base);
            put(at + 8, size);
            // OptionalHeader.CheckSum and FileHeader.TimeDateStamp, by which symbols are found.
            put(at + 12, mapped(()=>guest.u32(nt + 0x58), 0));
            put(at + 16, mapped(()=>guest.u32(nt + 8), 0));
            put(at + 20, text(names[k]));
        });

        /** @type {Range[]} */
        const ranges = [];
        const threads = stream(STREAM.THREADS, 4 + held.length * THREAD_BYTES);
        put(threads, held.length);
        let follows = bytes;
        /** Memory that is to follow: its place in the file. @param {Range} range */
        const follow = range=>{
            const at = follows;
            range.bytes > 0 && ranges.push(range);
            follows += range.bytes;
            return at;
        };
        let faultContext = 0;
        for (let k = 0; k < held.length; k++)
        {
            const { handle, thread } = held[k];
            const at = threads + 4 + k * THREAD_BYTES;
            const context = room(CONTEXT.size);
            if (fault !== null && fault.thread === thread.id)
            {
                // Where it stood as it failed, not in this call.
                guest.copy(block + context, fault.context, CONTEXT.size);
                faultContext = context;
            }
            else
            {
                put(context + CONTEXT.flags, CONTEXT.all);
                await call('GetThreadContext', [handle, block + context]);
            }
            const stack = stackOf(thread.tebAddress, guest.ptr(block + context + CONTEXT.sp));
            [thread.id, 0, 0, 0].forEach((value, n)=>put(at + 4 * n, value));
            putQuad(at + 16, thread.tebAddress);
            putQuad(at + 24, stack.from);
            put(at + 32, stack.bytes);
            put(at + 36, follow(stack));
            put(at + 40, CONTEXT.size);
            put(at + 44, context);
        }

        if (fault !== null)
        {
            const at = stream(STREAM.EXCEPTION, EXCEPTION_BYTES);
            put(at, fault.thread);
            writeException(fault.record, at + 8, put, putQuad);
            put(at + 160, faultContext === 0 ? 0 : CONTEXT.size);
            put(at + 164, faultContext);
            // The code it failed in, which no image on another machine may have.
            const ip = guest.ptr(fault.context + CONTEXT.ip);
            const code = { from: ip - AROUND, bytes: 2 * AROUND };
            mapped(()=>guest.u8(code.from) | guest.u8(code.from + code.bytes - 1), -1) >= 0
                && follow(code);
        }

        const memory = stream(STREAM.MEMORY, 4 + ranges.length * MEMORY_BYTES);
        put(memory, ranges.length);
        let lies = bytes;
        ranges.forEach(({ from, bytes: length }, k)=>{
            putQuad(memory + 4 + k * MEMORY_BYTES, from);
            put(memory + 12 + k * MEMORY_BYTES, length);
            put(memory + 16 + k * MEMORY_BYTES, lies);
            lies += length;
        });
        [SIGNATURE, VERSION, streams, HEADER_BYTES, 0, Math.floor(host.now() / 1000)]
            .forEach((value, k)=>put(4 * k, value));
        return ranges;
    };

    /** MINIDUMP_EXCEPTION of an EXCEPTION_RECORD, whose pointers are quadwords there.
     * @param {number} record @param {number} at @param {(at: number, value: number) => void} put
     * @param {(at: number, value: number) => void} putQuad */
    const writeException = (record, at, put, putQuad)=>{
        const count = Math.min(guest.u32(record + 8 + 2 * width), PARAMETERS);
        put(at, guest.u32(record));
        put(at + 4, guest.u32(record + 4));
        putQuad(at + 8, guest.ptr(record + 8));
        putQuad(at + 16, guest.ptr(record + 8 + width));
        put(at + 24, count);
        for (let k = 0; k < count; k++)
        {
            putQuad(at + 32 + 8 * k, guest.ptr(record + (width === 8 ? 32 : 20) + k * width));
        }
    };

    return {
        /**
         * MiniDumpWriteDump of this process: the small dump, whatever more is asked for.
         *
         * @param {number} process @param {number} file @param {number} kind  MINIDUMP_TYPE
         * @param {number} exception @param {number} streams @param {number} callback
         * @returns {number | Promise<number>}
         */
        dump(process, file, kind, exception, streams, callback){
            if (!host.isOwn(process))
            {
                host.setLastError(ERROR_NOT_SUPPORTED);
                return 0;
            }
            if (kind !== MINIDUMP_NORMAL || streams !== 0 || callback !== 0)
            {
                host.divergence?.('MiniDumpWriteDump', `the small dump is written for type 0x${
                    (kind >>> 0).toString(16)}${streams ? ', with no user stream' : ''}${
                    callback ? ', its callback not called' : ''}`);
            }
            return write(file, exception).then(isWhole=>{
                isWhole || host.divergence?.('MiniDumpWriteDump', 'the dump was not written whole',
                    'loss');
                return isWhole ? 1 : 0;
            });
        },
    };
}

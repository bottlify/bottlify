/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */


/**
 * dbghelp - the debug help library, on a machine with no symbol files.
 *
 * What imports it is a crash reporter: its unhandled-exception filter walks the
 * faulting thread's stack, names each frame's module and asks for symbols and
 * source lines, and writes the lot to a file before the process ends. Every
 * answer it is given here is one the real library gives a process whose images
 * carry no debug information: the session opens, modules are known by where
 * they are mapped, the stack is walked along its frame pointers, and a symbol
 * or a line is not found -- which a reporter prints as a bare address.
 */

import { fieldsOf, read, struct, write } from '../../../system/layout.js';
import { forwarded, wholeAddress } from '../common/pointers.js';
import { createMinidump } from './minidump.js';

const ERROR_INVALID_ADDRESS = 487;
/** The signatures an image begins with: MZ, and PE with two zero bytes. */
const IMAGE_DOS_SIGNATURE = 0x5a4d;
const IMAGE_NT_SIGNATURE = 0x00004550;
const ERROR_NOT_SUPPORTED = 50;
const ERROR_MOD_NOT_FOUND = 126;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_PATH_NOT_FOUND = 3;
const ERROR_ALREADY_EXISTS = 183;
const ERROR_FILE_NOT_FOUND = 2;

/** SymGetOptions before a program sets any: names are undecorated. */
const SYMOPT_UNDNAME = 0x2;

/** IMAGE_FILE_MACHINE_I386, the only machine a 32-bit walk is asked for. */
const IMAGE_FILE_MACHINE_I386 = 0x14c;

/**
 * STACKFRAME (x86): four ADDRESS records of 12 bytes -- Offset, Segment, Mode
 * -- then FuncTableEntry, Params[4], Far, Virtual, Reserved[3].
 */
const STACKFRAME = Object.freeze({
    AddrPC: 0, AddrReturn: 12, AddrFrame: 24, AddrStack: 36,
    Params: 52, Reserved: 76, size: 88, wide: false,
});

/**
 * STACKFRAME64: the ADDRESS64 records 16 bytes -- a DWORD64 Offset, Segment,
 * Mode at 12 -- AddrBStore after the four, FuncTableEntry, then the
 * parameters and Reserved as DWORD64s on their alignment, and KDHELP64.
 */
const STACKFRAME64 = Object.freeze({
    AddrPC: 0, AddrReturn: 16, AddrFrame: 32, AddrStack: 48,
    Params: 88, Reserved: 128, size: 264, wide: true,
});

/**
 * IMAGEHLP_MODULE and IMAGEHLP_MODULE64, of any version: a later one ends past LoadedImageName,
 * and a program's cbSize says how much of it there is.
 *
 * @param {'u32' | 'u64'} address
 */
const moduleInfo = address=>struct([['SizeOfStruct', 'u32'], ['BaseOfImage', address],
    ['ImageSize', 'u32'], ['TimeDateStamp', 'u32'], ['CheckSum', 'u32'], ['NumSyms', 'u32'],
    ['SymType', 'u32'], ['ModuleName', 'u8', 32], ['ImageName', 'u8', 256],
    ['LoadedImageName', 'u8', 256]]).at();
const MODULE = moduleInfo('u32');
const MODULE64 = moduleInfo('u64');

/** ADDRESS.Mode AddrModeFlat. */
const ADDR_MODE_FLAT = 3;

/**
 * Written into Reserved[0] once a frame has been reported: what tells the
 * first call of a walk, which reports the frame it was given, from the ones
 * after it, which step to the caller.
 */
const WALK_STARTED = 0x4b4c4157;

/**
 * @typedef {Object} DbghelpHost
 * @property {import('../common/guest.js').Guest} guest
 *           Throws, or answers short, where nothing is mapped.
 * @property {() => { base: number, size: number, name?: string, path?: string }[]} modules
 *           The modules of the process, as Toolhelp lists them.
 * @property {(code: number) => void} setLastError
 * @property {Pick<import('./minidump.js').MinidumpHost, 'asCaller' | 'modulePath' | 'threads'
 *     | 'isOwn' | 'now' | 'system' | 'divergence'>} [dumps]
 *           What a dump is made of; absent, none is.
 * @property {(entry: number, args: (number | bigint)[], thread?: unknown)
 *     => number | Promise<number>} [call]
 * @property {() => unknown} [callerThread]
 * @property {(size: number) => number} [allocate]
 * @property {(address: number) => void} [release]
 * @property {(values: Record<string, number>) => void} [setRegisters]
 *           EDX, for a DWORD64 answer: the high half of an x86 address is zero.
 * @property {{ stat: (path: string) => { exists: boolean, isDirectory: boolean } | null,
 *     mkdir: (path: string) => boolean, currentDirectory?: () => string }} [files]
 *           The volume, for MakeSureDirectoryPathExists.
 */

/** A file's name without its extension. @param {string} name */
const stem = name=>name.replace(/^.*\\/, '').replace(/\.[^.]*$/, '');

/**
 * @param {DbghelpHost} host
 * @returns {Record<string, { argBytes?: number, sig?: string, quadwords?: number[], returns?:
 *     string,
 *     handler: (args: number[]) => any }>}
 */
export function createDbghelpFunctions(host){
    let options = SYMOPT_UNDNAME;
    const minidump = host.dumps && host.allocate && host.release && host.callerThread
        ? createMinidump({ ...host.dumps, guest: host.guest, modules: host.modules,
            setLastError: host.setLastError, allocate: host.allocate, release: host.release,
            callerThread: host.callerThread }) : null;
    /** The symbol search path SymSetSearchPathW was given. */
    let searchPath = '';

    const { guest } = host;
    /**
     * A dword, or null where nothing is mapped: a walk or an image that
     * leaves memory ends there, as dbghelp's own reads end.
     *
     * @param {number} address @returns {number | null}
     */
    const mappedDword = address=>{
        try
        {
            return guest.u32(address);
        }
        catch (e){
            if (/** @type {{ code?: string }} */ (e)?.code !== 'GUEST_ACCESS')
            {
                throw e;
            }
            return null;
        }
    };

    /** Where an image's NT headers lie, 0 for what is no image. @param {number} base */
    const ntHeaders = base=>{
        if (base === 0 || ((mappedDword(base) ?? 0) & 0xffff) !== IMAGE_DOS_SIGNATURE)
        {
            return 0;
        }
        const nt = base + (mappedDword(base + 0x3c) ?? 0);
        return mappedDword(nt) === IMAGE_NT_SIGNATURE ? nt : 0;
    };

    /**
     * Where an image's data directory lies (IMAGE_DIRECTORY_ENTRY_*), read
     * from its own headers: as the loader placed it, or, for an image read as
     * a file, through the section the directory's RVA falls in. Its size and
     * that section's header go where asked; anything that is not an image, a
     * directory past the ones it has or one it leaves empty is NULL.
     *
     * @param {number} base @param {number} mapped @param {number} entry
     * @param {number} sizeOut @param {number} sectionOut  0 where not asked for
     */
    const directoryEntry = (base, mapped, entry, sizeOut, sectionOut)=>{
        const at = base;
        if (sectionOut)
        {
            guest.setPtr(sectionOut, 0);
        }
        const nt = ntHeaders(at);
        if (nt === 0)
        {
            return 0;
        }
        const optional = nt + 24;
        const magic = (mappedDword(optional) ?? 0) & 0xffff;
        const wide = magic === 0x20b;
        if (!wide && magic !== 0x10b)
        {
            return 0;
        }
        const count = mappedDword(optional + (wide ? 108 : 92)) ?? 0;
        const index = entry & 0xffff;
        if (index >= count)
        {
            return 0;
        }
        const directory = optional + (wide ? 112 : 96) + index * 8;
        const rva = mappedDword(directory) ?? 0;
        if (rva === 0)
        {
            return 0;
        }
        if (sizeOut)
        {
            guest.set32(sizeOut, mappedDword(directory + 4) ?? 0);
        }
        const headersSize = mappedDword(optional + 60) ?? 0;
        if ((mapped & 0xff) !== 0 || rva < headersSize)
        {
            return at + rva;
        }
        const header = mappedDword(nt + 4) ?? 0;
        const sections = header >>> 16;
        const first = optional + ((mappedDword(nt + 20) ?? 0) & 0xffff);
        for (let n = 0; n < sections; n++)
        {
            const section = first + n * 40;
            const start = mappedDword(section + 12) ?? 0;
            const raw = mappedDword(section + 16) ?? 0;
            if (rva >= start && rva < start + raw)
            {
                if (sectionOut)
                {
                    guest.setPtr(sectionOut, section);
                }
                return at + rva - start + (mappedDword(section + 20) ?? 0);
            }
        }
        return 0;
    };

    /** The module an address is in. @param {number} address */
    const moduleAt = address=>host.modules()
        .find(({ base, size })=>address >= base && address < base + size);

    /** @param {number} address */
    const moduleBase = address=>moduleAt(address)?.base ?? 0;

    /** A DWORD64 argument's two dwords, one address. @param {number} low @param {number} high */
    const quadword = (low, high)=>(low >>> 0) + (high >>> 0) * 2 ** 32;

    /** Whether the session took every module in, and those it was given one by one. */
    const session = { all: false, bases: new Set() };
    /** @param {number[]} args */
    const open = ([, , invade])=>{
        session.all = (invade | 0) !== 0;
        session.bases.clear();
        return 1;
    };

    /**
     * SymEnumerateModules, in either width of a base: each module of the session told to the
     * program by its name without the extension, until its routine answers FALSE.
     *
     * @param {boolean} wide  A DWORD64 base.
     */
    const enumerateModules = wide=>async(/** @type {number[]} */ args)=>{
        const callback = wholeAddress(args[1]);
        const { call, allocate, release } = host;
        if (callback === 0 || !call || !allocate)
        {
            return fail(0, ERROR_INVALID_PARAMETER);
        }
        const context = forwarded(args, 2);
        const thread = host.callerThread?.();
        for (const { base, name } of host.modules()
            .filter(each=>session.all || session.bases.has(each.base)))
        {
            const text = stem(name ?? '');
            const at = allocate(text.length + 1);
            guest.writeAnsi(at, text, text.length + 1);
            const goesOn = await call(callback, [at, base,
                ...wide && guest.pointerSize === 4 ? [0] : [], context], thread);
            release?.(at);
            if ((goesOn | 0) === 0)
            {
                break;
            }
        }
        return 1;
    };

    /**
     * SymGetModuleInfo in either layout: the module an address is in, as far as the program's
     * SizeOfStruct goes. SymType stays SymNone, no symbols being loaded for it.
     *
     * @param {number} address @param {number} info @param {typeof MODULE} layout
     */
    const describeModule = (address, info, layout)=>{
        const module = moduleAt(address);
        const at = wholeAddress(info);
        const size = at === 0 ? 0 : Number(read(guest, at, layout, 'SizeOfStruct'));
        if (!module || size < layout.TimeDateStamp)
        {
            return fail(0, module ? ERROR_INVALID_PARAMETER : ERROR_MOD_NOT_FOUND);
        }
        const nt = ntHeaders(module.base);
        const path = module.path ?? module.name ?? '';
        /** @type {Record<string, number | string>} */
        const values = { BaseOfImage: module.base, ImageSize: module.size,
            TimeDateStamp: nt ? mappedDword(nt + 8) ?? 0 : 0,
            CheckSum: nt ? mappedDword(nt + 24 + 64) ?? 0 : 0, NumSyms: 0, SymType: 0,
            ModuleName: stem(module.name ?? ''), ImageName: path, LoadedImageName: path };
        for (const { name, offset, size: bytes, count } of fieldsOf(layout))
        {
            const value = values[name];
            if (value === undefined || offset + bytes * count > size)
            {
                continue;
            }
            if (typeof value === 'string')
            {
                guest.writeAnsi(at + offset, value, count);
            }
            else
            {
                write(guest, at, layout, name, value);
            }
        }
        return 1;
    };

    /** @param {number} answer @param {number} code */
    const fail = (answer, code)=>{
        host.setLastError(code);
        return answer;
    };

    /** A DWORD64 answer, its high half in an x86 caller's EDX. @param {number} value */
    const wide = value=>{
        host.setRegisters?.({ edx: Math.floor(value / 2 ** 32) });
        return value;
    };

    /**
     * SymLoadModule64's answer: the DWORD64 base it was given (its dwords at
     * 4 and 5), whole; 0 and ERROR_MOD_NOT_FOUND for none.
     *
     * @param {number[]} args
     */
    const loadedAt = args=>{
        const [low, high] = [args[4] >>> 0, args[5] >>> 0];
        if (low === 0 && high === 0)
        {
            return fail(0, ERROR_MOD_NOT_FOUND);
        }
        session.bases.add(quadword(low, high));
        host.setRegisters?.({ edx: high });
        return low;
    };

    /**
     * One frame a call along the EBP chain, in the layout given. The first
     * call reports the frame the caller filled in from the context; each later
     * one steps to the caller's frame. The walk ends, FALSE, where the chain
     * leaves mapped memory or reaches a zero frame or return address. The
     * memory read is this process's, which is what the default routines read;
     * a routine the caller passes would answer the same.
     *
     * @param {typeof STACKFRAME | typeof STACKFRAME64} layout
     */
    const walk = layout=>(/** @type {number[]} */ [machine, , , frameAddress])=>{
        if ((machine >>> 0) !== IMAGE_FILE_MACHINE_I386 || (frameAddress >>> 0) === 0)
        {
            return fail(0, ERROR_INVALID_PARAMETER);
        }
        const at = frameAddress;
        const field = (/** @type {number} */ offset)=>mappedDword(at + offset) ?? 0;
        let pc = field(layout.AddrPC);
        let frame = field(layout.AddrFrame);
        let stack = field(layout.AddrStack);
        if (field(layout.Reserved) === WALK_STARTED)
        {
            const caller = mappedDword(frame);
            const returnTo = mappedDword(frame + 4);
            if (caller === null || returnTo === null || returnTo === 0)
            {
                return 0;
            }
            pc = returnTo;
            stack = (frame + 8) >>> 0;
            frame = caller;
        }
        if (frame === 0 || pc === 0)
        {
            return 0;
        }
        const returnAddress = mappedDword(frame + 4);
        if (returnAddress === null)
        {
            return 0;
        }
        const out = new DataView(new ArrayBuffer(layout.size));
        const mode = layout.wide ? 12 : 8;
        const slot = layout.wide ? 8 : 4;
        /** @param {number} offset @param {number} value */
        const address = (offset, value)=>{
            out.setUint32(offset, value >>> 0, true);
            out.setUint32(offset + mode, ADDR_MODE_FLAT, true);
        };
        address(layout.AddrPC, pc);
        address(layout.AddrReturn, returnAddress);
        address(layout.AddrFrame, frame);
        address(layout.AddrStack, stack);
        for (let index = 0; index < 4; index++)
        {
            const parameter = mappedDword(frame + 8 + index * 4) ?? 0;
            out.setUint32(layout.Params + index * slot, parameter, true);
        }
        out.setUint32(layout.Reserved, WALK_STARTED, true);
        guest.setBytes(at, new Uint8Array(out.buffer));
        return 1;
    };

    return {
        SymGetOptions: { sig: 'DWORD SymGetOptions(void)', handler: ()=>options },

        /** The options now in force. */
        SymSetOptions: {
            sig: 'DWORD SymSetOptions(DWORD SymOptions)',
            /** @param {number[]} args */
            handler: ([value])=>{
                options = value >>> 0;
                return options;
            },
        },

        /**
         * Every directory of the path, made where it is missing. The last
         * component is a directory only when the path ends in a backslash;
         * otherwise it is a file's name and is left alone. A directory that
         * is already there is no failure; a file where a directory is wanted,
         * or a directory that cannot be made, is.
         */
        MakeSureDirectoryPathExists: {
            sig: 'BOOL MakeSureDirectoryPathExists(PCSTR DirPath)',
            /** @param {number[]} args */
            handler: ([pointer])=>{
                if (!pointer || !host.files)
                {
                    return fail(0, ERROR_INVALID_PARAMETER);
                }
                const files = host.files;
                const given = guest.cstr(pointer, 260).replace(/\//g, '\\');
                const absolute = /^[A-Za-z]:\\/.test(given) ? given
                    : `${(files.currentDirectory?.() ?? 'C:\\').replace(/\\$/, '')}\\${given}`;
                const parts = absolute.split('\\');
                // The last part is a file's name, or empty after a closing backslash.
                parts.pop();
                let path = parts.shift() ?? '';
                for (const part of parts)
                {
                    if (part === '')
                    {
                        continue;
                    }
                    path = `${path}\\${part}`;
                    const entry = files.stat(path);
                    if (entry?.exists)
                    {
                        if (!entry.isDirectory)
                        {
                            return fail(0, ERROR_ALREADY_EXISTS);
                        }
                        continue;
                    }
                    if (!files.mkdir(path))
                    {
                        return fail(0, ERROR_PATH_NOT_FOUND);
                    }
                }
                return 1;
            },
        },

        SymInitialize: {
            sig: 'BOOL SymInitialize(HANDLE hProcess, PCSTR UserSearchPath, '
                + 'BOOL fInvadeProcess)',
            handler: open,
        },
        SymInitializeW: {
            sig: 'BOOL SymInitializeW(HANDLE hProcess, PCWSTR UserSearchPath, '
                + 'BOOL fInvadeProcess)',
            handler: open,
        },

        /**
         * BOOL SymSetSearchPathW(HANDLE hProcess, PCWSTR SearchPath) and the getter:
         * where symbols would be looked for. None are read here; the path set is
         * kept for the getter, an empty one where none was set.
         */
        SymSetSearchPathW: {
            sig: 'BOOL SymSetSearchPathW(HANDLE hProcess, PCWSTR SearchPath)',
            /** @param {number[]} args */
            handler: ([, path])=>{
                searchPath = path === 0 ? '' : guest.wstr(path, 260 * 2);
                return 1;
            },
        },
        SymGetSearchPathW: {
            sig: 'BOOL SymGetSearchPathW(HANDLE hProcess, PWSTR SearchPath, '
                + 'DWORD SearchPathLength)',
            /** @param {number[]} args */
            handler: ([, out, room])=>{
                if (!out || (room >>> 0) < searchPath.length + 1)
                {
                    return fail(0, ERROR_INVALID_PARAMETER);
                }
                guest.writeWide(out, searchPath);
                return 1;
            },
        },

        /**
         * DWORD64 SymLoadModuleExW(HANDLE hProcess, HANDLE hFile, PCWSTR ImageName,
         *     PCWSTR ModuleName, DWORD64 BaseOfDll, DWORD DllSize, PMODLOAD_DATA Data,
         *     DWORD Flags), and SymLoadModuleEx and SymLoadModule64 beside it: the base,
         *     as SymLoadModule answers, whole - the high half for EDX, a 64-bit
         *     caller's RAX past 2 GiB.
         */
        SymLoadModuleExW: {
            sig: 'DWORD64 SymLoadModuleExW(HANDLE hProcess, HANDLE hFile, PCWSTR ImageName, '
                + 'PCWSTR ModuleName, DWORD64 BaseOfDll, DWORD DllSize, PMODLOAD_DATA Data, '
                + 'DWORD Flags)',
            handler: loadedAt,
        },
        SymLoadModuleEx: {
            sig: 'DWORD64 SymLoadModuleEx(HANDLE hProcess, HANDLE hFile, PCSTR ImageName, '
                + 'PCSTR ModuleName, DWORD64 BaseOfDll, DWORD DllSize, PMODLOAD_DATA Data, '
                + 'DWORD Flags)',
            handler: loadedAt,
        },
        SymLoadModule64: {
            sig: 'DWORD64 SymLoadModule64(HANDLE hProcess, HANDLE hFile, PCSTR ImageName, '
                + 'PCSTR ModuleName, DWORD64 BaseOfDll, DWORD SizeOfDll)',
            handler: loadedAt,
        },
        SymUnloadModule64: {
            sig: 'BOOL SymUnloadModule64(HANDLE hProcess, DWORD64 BaseOfDll)',
            handler: ()=>1,
        },
        SymRefreshModuleList: { sig: 'BOOL SymRefreshModuleList(HANDLE hProcess)', handler: ()=>{
            session.all = true;
            return 1;
        } },

        /** SymFromAddrW and SymGetLineFromAddrW64: no symbol, no line. */
        SymFromAddrW: { sig: 'BOOL SymFromAddr(HANDLE hProcess, DWORD64 Address, '
                            + 'PDWORD64 Displacement, PSYMBOL_INFO Symbol)',
        handler: ()=>fail(0, ERROR_INVALID_ADDRESS) },
        SymGetLineFromAddrW64: {
            sig: 'BOOL SymGetLineFromAddrW64(HANDLE hProcess, DWORD64 dwAddr, '
                + 'PDWORD pdwDisplacement, PIMAGEHLP_LINEW64 Line)',
            handler: ()=>fail(0, ERROR_INVALID_ADDRESS),
        },

        SymCleanup: { sig: 'BOOL SymCleanup(HANDLE hProcess)', handler: ()=>1 },

        /** The small dump of this process (`minidump.js`); another's is refused. */
        MiniDumpWriteDump: {
            sig: 'BOOL MiniDumpWriteDump(HANDLE hProcess, DWORD ProcessId, '
                + 'HANDLE hFile, MINIDUMP_TYPE DumpType, '
                + 'PMINIDUMP_EXCEPTION_INFORMATION, '
                + 'PMINIDUMP_USER_STREAM_INFORMATION, '
                + 'PMINIDUMP_CALLBACK_INFORMATION)',
            /** @param {number[]} args */
            handler: ([process, , file, kind, exception, streams, callback])=>(minidump
                ? minidump.dump(process, file, kind, exception, streams, callback)
                : fail(0, ERROR_NOT_SUPPORTED)),
        },

        /**
         * The base the module is known by, which is where it is mapped; with no
         * symbols to read there is nothing else to load.
         */
        SymLoadModule: {
            sig: 'DWORD SymLoadModule(HANDLE hProcess, HANDLE hFile, PCSTR ImageName, '
                + 'PCSTR ModuleName, DWORD BaseOfDll, DWORD SizeOfDll)',
            /** @param {number[]} args */
            handler: ([, , , , base])=>{
                if ((base >>> 0) === 0)
                {
                    return fail(0, ERROR_MOD_NOT_FOUND);
                }
                session.bases.add(base >>> 0);
                return base >>> 0;
            },
        },

        /** 0 outside every module. */
        SymGetModuleBase: {
            sig: 'DWORD SymGetModuleBase(HANDLE hProcess, DWORD dwAddr)',
            /** @param {number[]} args */
            handler: ([, address])=>{
                const base = moduleBase(address);
                return base !== 0 ? base : fail(0, ERROR_MOD_NOT_FOUND);
            },
        },

        /**
         * An x86
         * image has no function tables, and no symbols means no frame data.
         */
        SymFunctionTableAccess: {
            sig: 'PVOID SymFunctionTableAccess(HANDLE hProcess, '
                + 'DWORD AddrBase)',
            handler: ()=>0,
        },

        /** No symbol is known. */
        SymGetSymFromAddr: {
            sig: 'BOOL SymGetSymFromAddr(HANDLE hProcess, DWORD Address, '
                + 'PDWORD Displacement, PIMAGEHLP_SYMBOL Symbol)',
            handler: ()=>fail(0, ERROR_INVALID_ADDRESS),
        },

        /** No line is known. */
        SymGetLineFromAddr: {
            sig: 'BOOL SymGetLineFromAddr(HANDLE hProcess, DWORD dwAddr, '
                + 'PDWORD pdwDisplacement, PIMAGEHLP_LINE Line)',
            handler: ()=>fail(0, ERROR_INVALID_ADDRESS),
        },

        /**
         * One frame a call along the EBP chain. The first call reports the
         * frame the caller filled in from the context; each later one steps to
         * the caller's frame. The walk ends, FALSE, where the chain leaves
         * mapped memory or reaches a zero frame or return address. The memory
         * read is this process's, which is what the default routines read; a
         * routine the caller passes would answer the same.
         */
        StackWalk: {
            sig: 'BOOL StackWalk(DWORD MachineType, HANDLE hProcess, HANDLE hThread, '
                + 'LPSTACKFRAME StackFrame, PVOID ContextRecord, '
                + 'PREAD_PROCESS_MEMORY_ROUTINE ReadMemoryRoutine, '
                + 'PFUNCTION_TABLE_ACCESS_ROUTINE FunctionTableAccessRoutine, '
                + 'PGET_MODULE_BASE_ROUTINE GetModuleBaseRoutine, '
                + 'PTRANSLATE_ADDRESS_ROUTINE TranslateAddress)',
            handler: walk(STACKFRAME),
        },

        /** BOOL StackWalk64(...), StackWalk's arguments with an LPSTACKFRAME64. */
        StackWalk64: {
            sig: 'BOOL StackWalk64(DWORD MachineType, HANDLE hProcess, HANDLE hThread, '
                + 'LPSTACKFRAME64 StackFrame, PVOID ContextRecord, '
                + 'PREAD_PROCESS_MEMORY_ROUTINE64 ReadMemoryRoutine, '
                + 'PFUNCTION_TABLE_ACCESS_ROUTINE64 FunctionTableAccessRoutine, '
                + 'PGET_MODULE_BASE_ROUTINE64 GetModuleBaseRoutine, '
                + 'PTRANSLATE_ADDRESS_ROUTINE64 TranslateAddress)',
            handler: walk(STACKFRAME64),
        },

        SymGetModuleBase64: {
            sig: 'DWORD64 SymGetModuleBase64(HANDLE hProcess, DWORD64 qwAddr)',
            /** @param {number[]} args */
            handler: ([, address, high])=>{
                const base = moduleBase(quadword(address, high));
                return base !== 0 ? wide(base) : wide(fail(0, ERROR_MOD_NOT_FOUND));
            },
        },

        /** None on x86. */
        SymFunctionTableAccess64: { sig: 'PVOID SymFunctionTableAccess64(HANDLE hProcess, '
                                        + 'DWORD64 AddrBase)',
        handler: ()=>0 },

        /** No symbol is known. */
        SymFromAddr: {
            sig: 'BOOL SymFromAddr(HANDLE hProcess, DWORD64 Address, '
                + 'PDWORD64 Displacement, PSYMBOL_INFO Symbol)',
            handler: ()=>fail(0, ERROR_INVALID_ADDRESS),
        },

        /** No line is known. */
        SymGetLineFromAddr64: { sig: 'BOOL SymGetLineFromAddr64(HANDLE hProcess, DWORD64 qwAddr, '
                                    + 'PDWORD pdwDisplacement, PIMAGEHLP_LINE64 Line)',
        handler: ()=>fail(0, ERROR_INVALID_ADDRESS) },

        SymGetModuleInfo: {
            sig: 'BOOL SymGetModuleInfo(HANDLE hProcess, DWORD dwAddr, '
                + 'PIMAGEHLP_MODULE ModuleInfo)',
            /** @param {number[]} args */
            handler: ([, address, info])=>describeModule(address >>> 0, info, MODULE),
        },
        SymGetModuleInfo64: {
            sig: 'BOOL SymGetModuleInfo64(HANDLE hProcess, DWORD64 qwAddr, '
                + 'PIMAGEHLP_MODULE64 ModuleInfo)',
            /** @param {number[]} args */
            handler: ([, address, high, info])=>
                describeModule(quadword(address, high), info, MODULE64),
        },

        SymEnumerateModules: {
            sig: 'BOOL SymEnumerateModules(HANDLE hProcess, '
                + 'PSYM_ENUMMODULES_CALLBACK EnumModulesCallback, PVOID UserContext)',
            handler: enumerateModules(false),
        },
        SymEnumerateModules64: {
            sig: 'BOOL SymEnumerateModules64(HANDLE hProcess, '
                + 'PSYM_ENUMMODULES_CALLBACK64 EnumModulesCallback, '
                + 'PVOID UserContext)',
            handler: enumerateModules(true),
        },

        /** A module with no symbols has none to tell: the routine is not called. */
        SymEnumerateSymbols: {
            sig: 'BOOL SymEnumerateSymbols(HANDLE hProcess, DWORD BaseOfDll, '
                + 'PSYM_ENUMSYMBOLS_CALLBACK EnumSymbolsCallback, PVOID UserContext)',
            /** @param {number[]} args */
            handler: ([, base])=>(moduleBase(base >>> 0) !== 0 ? 1 : fail(0, ERROR_MOD_NOT_FOUND)),
        },

        /**
         * ponytail: not found without looking -- what it looks for is a symbol
         * file, and this machine has none; search the volume when a program
         * asks for anything else.
         */
        SearchTreeForFile: {
            sig: 'BOOL SearchTreeForFile(PCSTR RootPath, PCSTR InputPathName, '
                + 'PSTR OutputPathBuffer)',
            handler: ()=>fail(0, ERROR_FILE_NOT_FOUND),
        },

        ImageNtHeader: {
            sig: 'PIMAGE_NT_HEADERS ImageNtHeader(PVOID Base)',
            /** @param {number[]} args */
            handler: ([base])=>ntHeaders(base),
        },

        /**
         * What a crash reporter reads an image's import or export table
         * through.
         */
        ImageDirectoryEntryToData: {
            sig: 'PVOID ImageDirectoryEntryToData(PVOID Base, BOOLEAN MappedAsImage, '
                + 'USHORT DirectoryEntry, PULONG Size)',
            /** @param {number[]} args */
            handler: ([base, mapped, entry, size])=>
                directoryEntry(base, mapped, entry, size, 0),
        },

        ImageDirectoryEntryToDataEx: {
            sig: 'PVOID ImageDirectoryEntryToDataEx(PVOID Base, BOOLEAN MappedAsImage, '
                + 'USHORT DirectoryEntry, PULONG Size, PIMAGE_SECTION_HEADER *FoundHeader)',
            /** @param {number[]} args */
            handler: ([base, mapped, entry, size, found])=>
                directoryEntry(base, mapped, entry, size, found),
        },

        /**
         * A name that is not decorated comes back as it is; a decorated one
         * is not undecorated here, and the answer is zero, as for one the
         * library cannot read.
         */
        UnDecorateSymbolName: {
            sig: 'DWORD UnDecorateSymbolName(PCSTR name, PSTR outputString, '
                + 'DWORD maxStringLength, DWORD flags)',
            /** @param {number[]} args */
            handler: ([name, output, size])=>{
                const text = name === 0 ? '' : guest.cstr(name, 260);
                if (text.startsWith('?') || !output || (size >>> 0) === 0)
                {
                    return fail(0, ERROR_INVALID_PARAMETER);
                }
                return guest.writeAnsi(output, text, size >>> 0);
            },
        },
    };
}

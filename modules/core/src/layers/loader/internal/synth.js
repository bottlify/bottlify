/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { utf8 } from '../../../system/text.js';

/**
 * Synthesis of an in-guest system module: a real PE32 image with a real export
 * directory, whose exported addresses are JMP trampolines into host trap stubs,
 * variables, or functions that are code of their own.
 *
 * Patching an import table binds the calls a program makes through its own IAT.
 * It does nothing for a program that resolves a name at runtime, walks an export
 * directory itself, or copies the first bytes of an exported function -- all of
 * which need the module to actually exist in guest memory. This emitter is the
 * mirror image of pe.js: the same structures at the same offsets, written rather
 * than read. It is pure, so an image can be built and checked without a guest.
 */

import { UI_LANGUAGE } from './resources.js';

const DOS_MAGIC = 0x5a4d; // "MZ"
const PE_SIGNATURE = 0x00004550; // "PE\0\0"
const MACHINE_I386 = 0x014c;
const PE32_MAGIC = 0x010b;
const PE_OFFSET = 0x40;

const COFF_EXECUTABLE_IMAGE = 0x0002;
const COFF_32BIT_MACHINE = 0x0100;
const COFF_DLL = 0x2000;
const COFF_RELOCS_STRIPPED = 0x0001;

const OPTIONAL_HEADER_SIZE = 0xe0;
/** A 64-bit module's (PE32+): AMD64, its optional header the wider one. */
const MACHINE_AMD64 = 0x8664;
const PE32_PLUS_MAGIC = 0x020b;
const OPTIONAL_HEADER_SIZE_PLUS = 0xf0;
const COFF_LARGE_ADDRESS_AWARE = 0x0020;
const SUBSYSTEM_CONSOLE = 3;
const SUBSYSTEM_WINDOWS_GUI = 2;
/** What a program's linker asks for by default: a megabyte of stack, and of heap. */
const PROGRAM_STACK_RESERVE = 0x100000;
/** Where an executable asks to be loaded, the address every linker defaults to. */
const PROGRAM_BASE = 0x00400000;

const SECTION_CNT_CODE = 0x00000020;
const SECTION_CNT_INITIALIZED_DATA = 0x00000040;
const SECTION_MEM_EXECUTE = 0x20000000;
const SECTION_MEM_READ = 0x40000000;
const SECTION_MEM_WRITE = 0x80000000;

/**
 * Section and file alignment are both a page, which makes every raw offset equal
 * its RVA: the emitted bytes are simultaneously the file and the mapping, so the
 * caller writes them to `base` in one shot and a parser reads them unchanged.
 */
const PAGE = 0x1000;
const SECTION_RVA = PAGE;
const HEADERS_SIZE = PAGE;

/** Each export gets a whole slot, so code that reads past the JMP finds int3, not the next export. */
const TRAMPOLINE_STRIDE = 0x10;
const JMP_REL32 = 0xe9;
/**
 * `mov edi, edi`: the two-byte no-op every Windows API since XP SP2 opens
 * with, for hot patching. A trampoline that opens with its jump looks like
 * an API someone has hooked, and a program that checks its imports for hooks
 * -- a jump out of the module as the first instruction -- refuses to run.
 */
const HOT_PATCH_PROLOGUE = [0x8b, 0xff];
/**
 * The same two bytes' worth of nothing for a 64-bit process, `xchg ax, ax`:
 * in long mode `mov edi, edi` is no no-op, since a 32-bit move clears the
 * register's upper half, and RDI is one a callee must keep -- a caller
 * holding a quadword there across an imported call would find it cut.
 */
const LONG_HOT_PATCH_PROLOGUE = [0x66, 0x90];
const INT3 = 0xcc;

const EXPORT_DIRECTORY_SIZE = 40;
const DEFAULT_ORDINAL_BASE = 1;


/**
 * @typedef {Object} SynthExport
 * @property {string} name
 * @property {number} [ordinal]  Given for all exports or for none; defaults to a dense table.
 * @property {number} [target]   Guest address of the host trap stub this export jumps to.
 * @property {Uint8Array} [data]
 *   A variable rather than a function: the export's address is these bytes.
 *   A runtime exports its command line and its flags this way, and a program
 *   reads through the address it imported -- a jump there would be read as a
 *   pointer. Variables live in a `.data` section of their own, on pages
 *   apart from the code: a program and the runtime both write them -- a
 *   stream's flags, the file mode -- where the code beside them stays
 *   read-only.
 * @property {Uint8Array} [code]
 *   A function whose body is these bytes, rather than a jump to a host stub:
 *   placed in the code section after the export directory, read-only and on
 *   pages no variable shares. A write to a variable -- the program's, or the
 *   library's own from the host -- never lands on a page that holds code,
 *   where a translator would have to throw its translations away.
 * @property {{ at: number, target: number }[]} [jumps]
 *   In `code`: the four bytes at `at` are a relative jump's displacement to
 *   the guest address `target`, filled in here, where the code's own address
 *   is known -- a direct jump into a host stub, as a trampoline makes.
 * @property {{ at: number, to: string, offset?: number, image?: boolean }[]} [pointers]
 *   In `data` or `code`: the bytes at `at` are the address of the export
 *   named `to`, `offset` bytes into it - in `data` a pointer, eight bytes in a
 *   64-bit module, and in `code` four, a 64-bit module's an absolute disp32
 *   below 2 GiB - filled in here, where every export has
 *   its place -- a vtable's slots, the runtime type information a vtable and a
 *   type point into, a table's pointers to the blocks it holds, and the
 *   variable a function of the library keeps its state in. With `image`, four
 *   bytes at either width: how far the export is from the module's base, as a
 *   64-bit image's throw data names its parts.
 * @property {boolean} [unlisted]
 *   Placed like any, and in no table a program reads: what this Windows does not export, and
 *   the engine's other libraries still call (`ownAddressOf`).
 * @property {number} [entry]
 *   For `data`: the export's address is this many bytes into it. A vtable is
 *   exported at its first slot, with the word before it pointing at its
 *   class's type information, where a cast or `typeid` looks for it.
 */

/**
 * @typedef {{ type: number, id: number, bytes: Uint8Array }} ModuleResource
 */

/** Under which a library's table names its resources (`ModuleResource[]`). */
export const RESOURCES = Symbol('resources');

/** A node of a resource directory and an entry of one, and what a leaf says of its bytes. */
const RESOURCE_NODE = 16;
const RESOURCE_ENTRY = 8;
const RESOURCE_LEAF = 16;
const RESOURCE_SUBDIRECTORY = 0x80000000;
/** Each resource's bytes start on a dword, as a resource compiler lays them. */
const RESOURCE_ALIGN = 4;

/**
 * @typedef {Object} SynthesisedModule
 * @property {Uint8Array} bytes            The whole image, ready to be written at `base`.
 * @property {number} size                 SizeOfImage; equals bytes.length.
 * @property {number} exportDirectoryRva
 * @property {number} entryPointRva      Zero when the module has nothing to initialise.
 * @property {number} dataRva
 *   Where the writable `.data` section starts, through to `size`; zero when
 *   the module exports no variable and is one read-only section.
 * @property {(name: string) => number | null} addressOf  Guest address of the trampoline.
 * @property {(name: string) => number | null} ownAddressOf  The same, an unlisted one's too.
 * @property {(name: string) => number | null} ordinalOf
 * @property {(ordinal: number) => number | null} addressOfOrdinal
 * @property {() => [string, number][]} entries  Every export's name and address.
 */

/**
 * @param {Object} options
 * @param {string} options.name    Module name as it appears in an import descriptor.
 * @param {number} options.base    Guest address the image will be mapped at.
 * @param {SynthExport[]} options.exports
 * @param {string} [options.entryPoint]
 *   The export that is the module's DllMain. A library a program loads at
 *   run time is initialised through its entry point, and a system module
 *   that has to announce itself to another library on being loaded needs one.
 * @param {boolean} [options.long]
 *   The module serves an x86-64 process: its trampolines open with a no-op
 *   that is one in long mode (`LONG_HOT_PATCH_PROLOGUE`).
 * @param {ModuleResource[]} [options.resources]
 *   What a program finds in the library by FindResource, each in the user interface's language.
 * @returns {SynthesisedModule}
 */
export function synthesiseModule(options){
    return materialise(options, layoutOf(options));
}

/**
 * Check the destination within the image even before a DataView exists.
 *
 * @param {number} at @param {number} width @param {number} size
 */
function checkField(at, width, size){
    if (!Number.isInteger(at) || at < 0 || at + width > size)
    {
        throw new RangeError('export field outside the module');
    }
}

/**
 * @param {SynthExport} entry @param {number} rva @param {number} base
 * @param {boolean} long @param {ReturnType<typeof layoutOf>} layout
 * @param {DataView} view
 */
function fixups(entry, rva, base, long, layout, view){
    if (entry.code && entry.jumps)
    {
        for (const { at, target } of entry.jumps)
        {
            checkField(rva + at, 4, layout.summary.size);
            view.setUint32(rva + at, (target - (base + rva + at + 4)) >>> 0, true);
        }
    }
    if (!entry.pointers || !(entry.data || entry.code))
    {
        return;
    }
    for (const { at, to, offset = 0, image = false } of entry.pointers)
    {
        const target = layout.table.at(to);
        if (target < 0)
        {
            throw new Error(`export "${entry.name}" points at "${to}", which is not one`);
        }
        const address = layout.table.addresses[target] + offset;
        if (image)
        {
            checkField(rva + at, 4, layout.summary.size);
            view.setUint32(rva + at, address - base, true);
        }
        else if (long && entry.data)
        {
            checkField(rva + at, 8, layout.summary.size);
            const value = BigInt(address);
            view.setBigUint64(rva + at, value, true);
        }
        else
        {
            // Code holds an absolute disp32, sign-extended in long mode.
            if (long && address >= 2 ** 31)
            {
                throw new Error(`export "${entry.name}" holds the address of "${to}" as a `
                    + `disp32, which does not reach 0x${address.toString(16)}`);
            }
            checkField(rva + at, 4, layout.summary.size);
            view.setUint32(rva + at, address >>> 0, true);
        }
    }
}

/** @param {Parameters<typeof synthesiseModule>[0]} options */
function layoutOf({ name, base, exports, entryPoint, resources = [] }){
    requireAscii(name, 'module name');
    const entryIndex = entryPoint === undefined ? -1
        : exports.findIndex(entry=>entry.name === entryPoint);
    if (entryPoint !== undefined && entryIndex < 0)
    {
        throw new Error(`entry point "${entryPoint}" is not among the exports`);
    }
    const table = tableOf(exports);
    const { addresses } = table;
    const { ordinalBase, functionCount } = assignOrdinals(exports, table.ordinals);

    // Trampolines come first, before the export directory: a function RVA that
    // fell inside the directory's own address range would be read as a forwarder
    // string rather than as code.
    const trampolinesRva = SECTION_RVA;
    const exportDirectoryRva = trampolinesRva + exports.length * TRAMPOLINE_STRIDE;
    const functionsRva = exportDirectoryRva + EXPORT_DIRECTORY_SIZE;
    const namesRva = functionsRva + functionCount * 4;
    const nameOrdinalsRva = namesRva + exports.length * 4;

    const stringsRva = nameOrdinalsRva + exports.length * 2;
    let cursor = stringsRva + name.length + 1;
    for (const entry of exports)
    {
        cursor += entry.name.length + 1;
    }

    // The directory's size spans everything it owns, which is what tells a loader
    // whether an exported address is code or a forwarder.
    const exportDirectorySize = cursor - exportDirectoryRva;

    // The functions that are code of their own, after the directory -- outside
    // its range, so none is taken for a forwarder string -- each aligned like
    // a slot.
    let hasData = false;
    for (let index = 0; index < exports.length; index++)
    {
        const entry = exports[index];
        if (entry.code)
        {
            if (entry.data)
            {
                throw new Error(`export "${entry.name}" is both code and a variable`);
            }
            cursor = align(cursor, TRAMPOLINE_STRIDE);
            addresses[index] = base + cursor;
            cursor += entry.code.length;
        }
        else if (entry.data)
        {
            hasData = true;
        }
        else
        {
            addresses[index] = base + trampolinesRva + index * TRAMPOLINE_STRIDE;
        }
    }
    // What the library has for FindResource, read-only after its code.
    const resourceRva = resources.length === 0 ? 0 : align(cursor, TRAMPOLINE_STRIDE);
    const resourceSize = resourceSizeOf(resources);
    cursor = resourceRva === 0 ? cursor : resourceRva + resourceSize;
    const sectionSize = cursor - SECTION_RVA;

    // The variables, on the pages after the code -- outside the directory's
    // range, so none is taken for a forwarder string -- each aligned like a
    // slot.
    const dataRva = hasData ? SECTION_RVA + align(sectionSize, PAGE) : 0;
    let dataCursor = dataRva;
    if (hasData)
    {
        for (let index = 0; index < exports.length; index++)
        {
            const entry = exports[index];
            if (entry.data)
            {
                dataCursor = align(dataCursor, TRAMPOLINE_STRIDE);
                addresses[index] = base + dataCursor + (entry.entry ?? 0);
                dataCursor += entry.data.length;
            }
        }
    }
    const dataSize = hasData ? dataCursor - dataRva : 0;
    const size = hasData
        ? dataRva + align(dataSize, PAGE)
        : SECTION_RVA + align(sectionSize, PAGE);

    const entryPointRva = entryIndex < 0 ? 0 : trampolinesRva + entryIndex * TRAMPOLINE_STRIDE;
    const summary = { size, exportDirectoryRva, entryPointRva, dataRva, ...lookupsOf(table,
        new Set(exports.filter(entry=>entry.unlisted).map(entry=>entry.name)),
        ordinalBase, functionCount) };
    return {
        summary, sectionSize, dataSize, exportDirectorySize, stringsRva, resourceRva, resourceSize,
        table, trampolinesRva, functionsRva, namesRva, nameOrdinalsRva, ordinalBase, functionCount,
    };
}

/** The types among some resources, in the order a directory keeps them. @param {ModuleResource[]} of */
const typesOf = of=>[...new Set(of.map(({ type })=>type))].sort((a, b)=>a - b);

/** How many bytes the directory of some resources takes before their own. @param {ModuleResource[]} of */
const resourceTreeSize = of=>RESOURCE_NODE + typesOf(of).length * (RESOURCE_ENTRY + RESOURCE_NODE)
    + of.length * (RESOURCE_ENTRY + RESOURCE_NODE + RESOURCE_ENTRY + RESOURCE_LEAF);

/** @param {ModuleResource[]} of */
const resourceSizeOf = of=>(of.length === 0 ? 0
    : of.reduce((end, { bytes })=>align(end, RESOURCE_ALIGN) + bytes.length, resourceTreeSize(of)));

/**
 * Writes the resource directory at `rva`: types, the ids of each, one language of each id, then
 * where each one's bytes lie, and the bytes.
 *
 * @param {Uint8Array} bytes @param {DataView} view @param {number} rva @param {ModuleResource[]} of
 */
function writeResources(bytes, view, rva, of){
    let next = 0;
    let data = resourceTreeSize(of);
    /** A node of `count` entries; answers where the first is. @param {number} count */
    const node = count=>{
        const at = next;
        view.setUint16(rva + at + 14, count, true); // NumberOfIdEntries
        next += RESOURCE_NODE + count * RESOURCE_ENTRY;
        return at + RESOURCE_NODE;
    };
    /** @param {number} at @param {number} id @param {number} to */
    const entry = (at, id, to)=>{
        view.setUint32(rva + at, id, true);
        view.setUint32(rva + at + 4, to >>> 0, true);
    };
    const types = typesOf(of);
    const top = node(types.length);
    types.forEach((type, t)=>{
        entry(top + t * RESOURCE_ENTRY, type, next | RESOURCE_SUBDIRECTORY);
        const ours = of.filter(one=>one.type === type).sort((a, b)=>a.id - b.id);
        const ids = node(ours.length);
        ours.forEach((one, n)=>{
            entry(ids + n * RESOURCE_ENTRY, one.id, next | RESOURCE_SUBDIRECTORY);
            const language = node(1);
            entry(language, UI_LANGUAGE, next);
            data = align(data, RESOURCE_ALIGN);
            view.setUint32(rva + next, rva + data, true); // OffsetToData, an RVA
            view.setUint32(rva + next + 4, one.bytes.length, true);
            next += RESOURCE_LEAF;
            bytes.set(one.bytes, rva + data);
            data += one.bytes.length;
        });
    });
}

/**
 * @param {Parameters<typeof synthesiseModule>[0]} options
 * @param {ReturnType<typeof layoutOf>} layout
 */
function materialise({ name, base, exports, resources = [], long = false }, layout){
    const {
        summary, sectionSize, dataSize, exportDirectorySize, stringsRva, resourceRva, resourceSize,
        table, trampolinesRva, functionsRva, namesRva, nameOrdinalsRva, ordinalBase, functionCount,
    } = layout;
    const { size, exportDirectoryRva, entryPointRva, dataRva } = summary;
    const prologue = long ? LONG_HOT_PATCH_PROLOGUE : HOT_PATCH_PROLOGUE;
    const bytes = new Uint8Array(size);
    const view = new DataView(bytes.buffer);
    writeHeaders(bytes, view, {
        base, size, sectionSize, dataRva, dataSize,
        exportDirectoryRva, exportDirectorySize, entryPointRva, long, resourceRva, resourceSize,
    });
    resourceRva !== 0 && writeResources(bytes, view, resourceRva, resources);

    exports.forEach((entry, index)=>{
        const slot = trampolinesRva + index * TRAMPOLINE_STRIDE;
        bytes.fill(INT3, slot, slot + TRAMPOLINE_STRIDE);
        const exported = table.addresses[index] - base;
        const rva = entry.data ? exported - (entry.entry ?? 0) : exported;
        const source = entry.data ?? entry.code;
        if (source)
        {
            bytes.set(source, rva);
            fixups(entry, rva, base, long, layout, view);
        }
        else
        {
            bytes.set(prologue, rva);
            const jump = rva + prologue.length;
            const target = entry.target ?? 0;
            const relative = target - (base + jump + 5);
            // EIP wraps at 32 bits. RIP instead adds a signed displacement, so
            // a high image can be out of range of the host trap stubs.
            if (long && (relative < -0x80000000 || relative > 0x7fffffff))
            {
                // jmp qword ptr [rip + 0] preserves the caller's registers.
                // Prologue, instruction and pointer exactly fill the 16-byte slot.
                bytes.set([0xff, 0x25, 0, 0, 0, 0], jump);
                view.setBigUint64(jump + 6, BigInt(target), true);
            }
            else
            {
                bytes[jump] = JMP_REL32;
                view.setUint32(jump + 1, relative >>> 0, true);
            }
        }
        view.setUint32(functionsRva + (table.ordinals[index] - ordinalBase) * 4,
            entry.unlisted ? 0 : exported, true);
    });

    view.setUint32(exportDirectoryRva + 12, stringsRva, true); // Name
    view.setUint32(exportDirectoryRva + 16, ordinalBase, true); // Base
    view.setUint32(exportDirectoryRva + 20, functionCount, true); // NumberOfFunctions
    view.setUint32(exportDirectoryRva + 28, functionsRva, true); // AddressOfFunctions
    view.setUint32(exportDirectoryRva + 32, namesRva, true); // AddressOfNames
    view.setUint32(exportDirectoryRva + 36, nameOrdinalsRva, true); // AddressOfNameOrdinals

    // Only the writer needs offsets into the string table. Names are ASCII.
    const stringRvas = new Uint32Array(exports.length);
    let cursor = stringsRva;
    for (let i = -1; i < exports.length; i++)
    {
        if (i >= 0)
        {
            stringRvas[i] = cursor;
        }
        const text = i < 0 ? name : exports[i].name;
        for (let k = 0; k < text.length; k++)
        {
            bytes[cursor++] = text.charCodeAt(k);
        }
        cursor++;
    }

    // A loader binary-searches the name table in byte order.
    const sorted = table.sorted.filter(index=>!exports[index].unlisted);
    view.setUint32(exportDirectoryRva + 24, sorted.length, true); // NumberOfNames
    sorted.forEach((index, slot)=>{
        view.setUint32(namesRva + slot * 4, stringRvas[index], true);
        view.setUint16(nameOrdinalsRva + slot * 2, table.ordinals[index] - ordinalBase, true);
    });

    return { bytes, ...summary };
}

/**
 * A module's two lookups over its export table, made outside the function that
 * built its bytes: a closure made there would hold every variable of that
 * function, the image's bytes among them, for as long as the module lives -
 * every engine library's bytes a second time in each process's heap.
 *
 * @param {ReturnType<typeof tableOf>} table
 * @param {ReadonlySet<string>} unlisted  The names a program's lookups do not find.
 * @param {number} ordinalBase @param {number} functionCount
 */
function lookupsOf(table, unlisted, ordinalBase, functionCount){
    /** @param {string} exported */
    const ownAddressOf = exported=>{
        const index = table.at(exported);
        return index < 0 ? null : table.addresses[index];
    };
    /** By ordinal, from the least: the export's number and one, 0 for none.
     * @type {Uint32Array | null} */
    let byOrdinal = null;
    return {
        /** @param {string} exported */
        addressOf: exported=>(unlisted.has(exported) ? null : ownAddressOf(exported)),
        ownAddressOf,
        /** @param {string} exported */
        ordinalOf: exported=>{
            const index = table.at(exported);
            return index < 0 ? null : table.ordinals[index];
        },
        /** An export's address by its number, indexed at the first ask. @param {number} ordinal */
        addressOfOrdinal: ordinal=>{
            if (byOrdinal === null)
            {
                byOrdinal = new Uint32Array(functionCount);
                for (let index = 0; index < table.names.length; index++)
                {
                    if (!unlisted.has(table.names[index]))
                    {
                        byOrdinal[table.ordinals[index] - ordinalBase] = index + 1;
                    }
                }
            }
            const found = byOrdinal[ordinal - ordinalBase] ?? 0;
            return found === 0 ? null : table.addresses[found - 1];
        },
        /** Every export's name and address. */
        /** @returns {[string, number][]} */
        entries: ()=>table.names.map((name, index)=>[name, table.addresses[index]]),
    };
}

/** The size of an import descriptor, and of the table of them's terminator. */
const IMPORT_DESCRIPTOR_SIZE = 20;
const CALL_INDIRECT = [0xff, 0x15];
const PUSH_EAX = 0x50;
const SUB_RSP_28 = [0x48, 0x83, 0xec, 0x28];
const MOV_ECX_EAX = [0x89, 0xc1];

/**
 * @typedef {Object} SynthesisedProgram
 * @property {Uint8Array} bytes   The whole image: a file and its mapping alike.
 * @property {number} base        Where it asks to be loaded.
 * @property {number} entryPointRva
 */

/**
 * An executable whose whole program is one routine of a library: its entry
 * point calls `library!routine` and ends the process with what it answers,
 * through kernel32's ExitProcess.
 *
 * What a program the system provides is made of when the system is this
 * engine: the image is a real one -- loaded, bound and started as any other,
 * its own process with its own name and command line -- and the work is the
 * library's, which reads that command line as the program would. Both calls
 * go through the image's import table, so the loader binds them as it binds
 * any program's, and nothing here needs an address that exists only once a
 * machine does.
 *
 * @param {Object} options
 * @param {string} options.library  As an import descriptor names it.
 * @param {string} options.routine  The export of `library` that is the program.
 * @param {boolean} [options.long]  A 64-bit program (PE32+, AMD64), as the
 *     system folder of a 64-bit machine holds them; a 32-bit one otherwise.
 * @returns {SynthesisedProgram}
 */
export function synthesiseProgram({ library, routine, long = false }){
    requireAscii(library, 'library name');
    requireAscii(routine, 'routine name');
    const base = PROGRAM_BASE;
    const imports = [
        { library, name: routine },
        { library: 'KERNEL32.dll', name: 'ExitProcess' },
    ];

    // The tables the loader reads, on the writable page after the code: the
    // address tables it writes the bound addresses into first and together,
    // which is the range the IAT directory names; then the lookup tables,
    // each name's hint and text, and the libraries' names.
    const dataRva = SECTION_RVA + PAGE;
    const descriptorsSize = (imports.length + 1) * IMPORT_DESCRIPTOR_SIZE;
    // Each table one entry and its terminator: two dwords, or two quadwords in PE32+.
    const table = long ? 16 : 8;
    const iatRva = dataRva + descriptorsSize;
    const iltRva = iatRva + imports.length * table;
    let cursor = iltRva + imports.length * table;
    const hintRvas = imports.map(entry=>{
        const at = align(cursor, 2);
        cursor = at + 2 + entry.name.length + 1;
        return at;
    });
    const libraryRvas = imports.map(entry=>{
        const at = cursor;
        cursor += entry.library.length + 1;
        return at;
    });
    const dataSize = cursor - dataRva;

    /** @param {number} index */
    const iatSlot = index=>iatRva + index * table;
    // 64-bit: the shadow space and the stack aligned to 16 for the calls
    // (sub rsp, 0x28), each import through its slot relative to the next
    // instruction, and the routine's answer handed on in ecx.
    const code = long ? [
        ...SUB_RSP_28,
        ...CALL_INDIRECT, ...le32(iatSlot(0) - (SECTION_RVA + 10)),
        ...MOV_ECX_EAX,
        ...CALL_INDIRECT, ...le32(iatSlot(1) - (SECTION_RVA + 18)),
        INT3,
    ] : [
        ...CALL_INDIRECT, ...le32(base + iatSlot(0)),
        PUSH_EAX,
        ...CALL_INDIRECT, ...le32(base + iatSlot(1)),
        INT3,
    ];

    const size = dataRva + align(dataSize, PAGE);
    const bytes = new Uint8Array(size);
    const view = new DataView(bytes.buffer);
    writeHeaders(bytes, view, {
        base, size, sectionSize: code.length, dataRva, dataSize, long,
        exportDirectoryRva: 0, exportDirectorySize: 0, entryPointRva: SECTION_RVA,
        program: { base, importDirectoryRva: dataRva, importDirectorySize: descriptorsSize,
            iatRva, iatSize: imports.length * table },
    });
    bytes.set(code, SECTION_RVA);

    // One descriptor a routine, each its own library's: a lookup table and an
    // address table of one entry and a terminator.
    imports.forEach((entry, index)=>{
        const descriptor = dataRva + index * IMPORT_DESCRIPTOR_SIZE;
        view.setUint32(descriptor, iltRva + index * table, true); // OriginalFirstThunk
        view.setUint32(descriptor + 12, libraryRvas[index], true); // Name
        view.setUint32(descriptor + 16, iatSlot(index), true); // FirstThunk
        view.setUint32(iltRva + index * table, hintRvas[index], true);
        view.setUint32(iatSlot(index), hintRvas[index], true);
        bytes.set(utf8.encode(entry.name), hintRvas[index] + 2);
        bytes.set(utf8.encode(entry.library), libraryRvas[index]);
    });

    return { bytes, base, entryPointRva: SECTION_RVA };
}

/** @param {number} value @returns {number[]} */
const le32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/**
 * A module's exports by name, each its number in the list: where each lies and its ordinal are
 * two columns, not an object an export, of which a process's libraries have thousands, and a name
 * is found in the order the image's own name table has, not by a map kept beside it.
 *
 * @param {SynthExport[]} exports
 */
function tableOf(exports){
    const names = exports.map(({ name })=>name);
    names.forEach(name=>requireAscii(name, 'export name'));
    // As a loader searches: by the bytes, which these are.
    const sorted = Uint32Array.from(names.keys()).sort((a, b)=>(
        names[a] < names[b] ? -1 : names[a] > names[b] ? 1 : 0));
    const twice = sorted.findIndex((index, at)=>at > 0 && names[index] === names[sorted[at - 1]]);
    if (twice >= 0)
    {
        throw new Error(`duplicate export "${names[sorted[twice]]}"`);
    }
    return {
        names,
        sorted,
        /** An address is whole in a 64-bit process: past 32 bits. */
        addresses: new Float64Array(exports.length),
        ordinals: new Uint32Array(exports.length),
        /** An export's number in the list, -1 for no such name. @param {string} name */
        at(name){
            let low = 0;
            let high = sorted.length - 1;
            while (low <= high)
            {
                const middle = (low + high) >>> 1;
                const found = names[sorted[middle]];
                if (found === name)
                {
                    return sorted[middle];
                }
                if (found < name)
                {
                    low = middle + 1;
                }
                else
                {
                    high = middle - 1;
                }
            }
            return -1;
        },
    };
}

/**
 * @param {SynthExport[]} exports
 * @param {Uint32Array} ordinals  written: each export's own
 * @returns {{ ordinalBase: number, functionCount: number }}
 */
function assignOrdinals(exports, ordinals){
    // A declared ordinal is a fact about what a program compiled against and is
    // honoured exactly; the rest are ours to hand out. A mixed set is the
    // ordinary case, not an error: a real library pins the numbers its callers
    // import by and lets its linker assign the others.
    /** @type {Set<number>} */
    const taken = new Set();
    let highest = DEFAULT_ORDINAL_BASE - 1;
    let lowest = Infinity;
    for (let index = 0; index < exports.length; index++)
    {
        const { name, ordinal } = exports[index];
        if (ordinal === undefined)
        {
            continue;
        }
        if (!Number.isInteger(ordinal) || ordinal < 1)
        {
            throw new Error(`export "${name}" has an invalid ordinal ${ordinal}`);
        }
        if (taken.has(ordinal))
        {
            throw new Error(`two exports claim ordinal ${ordinal}`);
        }
        taken.add(ordinal);
        ordinals[index] = ordinal;
        highest = Math.max(highest, ordinal);
        lowest = Math.min(lowest, ordinal);
    }

    // Above everything claimed, so an assigned number can never collide with a
    // declared one and the two sets stay legible when something goes wrong.
    for (let index = 0; index < ordinals.length; index++)
    {
        if (ordinals[index] === 0)
        {
            ordinals[index] = ++highest;
            lowest = Math.min(lowest, highest);
        }
    }
    const ordinalBase = exports.length > 0 ? lowest : DEFAULT_ORDINAL_BASE;
    return { ordinalBase, functionCount: highest - ordinalBase + 1 };
}

/**
 * @param {Uint8Array} bytes
 * @param {DataView} view
 * @param {Object} layout
 * @param {number} layout.base
 * @param {number} layout.size
 * @param {number} layout.sectionSize
 * @param {number} layout.dataRva   Zero for no `.data` section.
 * @param {number} layout.dataSize
 * @param {number} layout.exportDirectoryRva
 * @param {number} layout.exportDirectorySize
 * @param {number} layout.entryPointRva
 * @param {number} [layout.resourceRva]  Zero or none for no resources.
 * @param {number} [layout.resourceSize]
 * @param {boolean} [layout.long]  a 64-bit process's module: PE32+, as the program
 *     that walks its headers itself (a packer finding its imports) reads them
 * @param {{ base: number, importDirectoryRva: number, importDirectorySize: number,
 *     iatRva: number, iatSize: number }} [layout.program]
 *     A program rather than a library: loaded at `base` as an executable is,
 *     a windowed one, its imports where these say.
 */
function writeHeaders(bytes, view, layout){
    const rawSize = align(layout.sectionSize, PAGE);

    view.setUint16(0, DOS_MAGIC, true);
    view.setUint32(0x3c, PE_OFFSET, true);
    view.setUint32(PE_OFFSET, PE_SIGNATURE, true);

    const coff = PE_OFFSET + 4;
    const plus = layout.long === true;
    view.setUint16(coff, plus ? MACHINE_AMD64 : MACHINE_I386, true);
    view.setUint16(coff + 2, layout.dataRva === 0 ? 1 : 2, true); // NumberOfSections
    view.setUint16(coff + 16, plus ? OPTIONAL_HEADER_SIZE_PLUS : OPTIONAL_HEADER_SIZE, true);
    view.setUint16(coff + 18, COFF_EXECUTABLE_IMAGE
        | (plus ? COFF_LARGE_ADDRESS_AWARE : COFF_32BIT_MACHINE)
        | (layout.program ? COFF_RELOCS_STRIPPED : COFF_DLL), true);

    const optional = coff + 20;
    if (plus)
    {
        // PE32+: no BaseOfData, ImageBase a quadword at 24, the sizes of the stack
        // and heap quadwords, the data directories from 112.
        view.setUint16(optional, PE32_PLUS_MAGIC, true);
        view.setUint32(optional + 4, rawSize, true); // SizeOfCode
        view.setUint32(optional + 8, align(layout.dataSize, PAGE), true); // SizeOfInitializedData
        view.setUint32(optional + 16, layout.entryPointRva, true); // AddressOfEntryPoint
        view.setUint32(optional + 20, SECTION_RVA, true); // BaseOfCode
        view.setBigUint64(optional + 24, BigInt(layout.base), true); // ImageBase
        view.setUint32(optional + 32, PAGE, true); // SectionAlignment
        view.setUint32(optional + 36, PAGE, true); // FileAlignment
        view.setUint16(optional + 40, 6, true); // MajorOperatingSystemVersion
        view.setUint16(optional + 48, 6, true); // MajorSubsystemVersion
        view.setUint32(optional + 56, layout.size, true); // SizeOfImage
        view.setUint32(optional + 60, HEADERS_SIZE, true); // SizeOfHeaders
        view.setUint16(optional + 68, layout.program ? SUBSYSTEM_WINDOWS_GUI : SUBSYSTEM_CONSOLE,
            true);
        if (layout.program)
        {
            view.setBigUint64(optional + 72, BigInt(PROGRAM_STACK_RESERVE), true);
            view.setBigUint64(optional + 80, BigInt(PAGE), true);
            view.setBigUint64(optional + 88, BigInt(PROGRAM_STACK_RESERVE), true);
            view.setBigUint64(optional + 96, BigInt(PAGE), true);
        }
        view.setUint32(optional + 108, 16, true); // NumberOfRvaAndSizes
        view.setUint32(optional + 112, layout.exportDirectoryRva, true);
        view.setUint32(optional + 116, layout.exportDirectorySize, true);
        view.setUint32(optional + 128, layout.resourceRva ?? 0, true);
        view.setUint32(optional + 132, layout.resourceSize ?? 0, true);
        if (layout.program)
        {
            view.setUint32(optional + 120, layout.program.importDirectoryRva, true);
            view.setUint32(optional + 124, layout.program.importDirectorySize, true);
            view.setUint32(optional + 208, layout.program.iatRva, true); // IAT directory
            view.setUint32(optional + 212, layout.program.iatSize, true);
        }
        writeSections(bytes, view, layout, optional + OPTIONAL_HEADER_SIZE_PLUS, rawSize);
        return;
    }
    view.setUint16(optional, PE32_MAGIC, true);
    view.setUint32(optional + 4, rawSize, true); // SizeOfCode
    view.setUint32(optional + 8, align(layout.dataSize, PAGE), true); // SizeOfInitializedData
    view.setUint32(optional + 16, layout.entryPointRva, true); // AddressOfEntryPoint
    view.setUint32(optional + 20, SECTION_RVA, true); // BaseOfCode
    view.setUint32(optional + 28, layout.base, true); // ImageBase
    view.setUint32(optional + 32, PAGE, true); // SectionAlignment
    view.setUint32(optional + 36, PAGE, true); // FileAlignment
    view.setUint16(optional + 40, 4, true); // MajorOperatingSystemVersion
    view.setUint16(optional + 48, 4, true); // MajorSubsystemVersion
    view.setUint32(optional + 56, layout.size, true); // SizeOfImage
    view.setUint32(optional + 60, HEADERS_SIZE, true); // SizeOfHeaders
    view.setUint16(optional + 68, layout.program ? SUBSYSTEM_WINDOWS_GUI : SUBSYSTEM_CONSOLE, true);
    if (layout.program)
    {
        view.setUint32(optional + 72, PROGRAM_STACK_RESERVE, true); // SizeOfStackReserve
        view.setUint32(optional + 76, PAGE, true); // SizeOfStackCommit
        view.setUint32(optional + 80, PROGRAM_STACK_RESERVE, true); // SizeOfHeapReserve
        view.setUint32(optional + 84, PAGE, true); // SizeOfHeapCommit
    }
    view.setUint32(optional + 92, 16, true); // NumberOfRvaAndSizes
    view.setUint32(optional + 96, layout.exportDirectoryRva, true);
    view.setUint32(optional + 100, layout.exportDirectorySize, true);
    view.setUint32(optional + 112, layout.resourceRva ?? 0, true);
    view.setUint32(optional + 116, layout.resourceSize ?? 0, true);
    if (layout.program)
    {
        view.setUint32(optional + 104, layout.program.importDirectoryRva, true);
        view.setUint32(optional + 108, layout.program.importDirectorySize, true);
        view.setUint32(optional + 192, layout.program.iatRva, true); // IAT directory
        view.setUint32(optional + 196, layout.program.iatSize, true);
    }

    writeSections(bytes, view, layout, optional + OPTIONAL_HEADER_SIZE, rawSize);
}

/**
 * The section table, after the optional header of either width.
 *
 * @param {Uint8Array} bytes @param {DataView} view
 * @param {{ sectionSize: number, dataRva: number, dataSize: number }} layout
 * @param {number} section  where the table starts @param {number} rawSize
 */
function writeSections(bytes, view, layout, section, rawSize){
    bytes.set(utf8.encode('.text'), section);
    view.setUint32(section + 8, layout.sectionSize, true); // VirtualSize
    view.setUint32(section + 12, SECTION_RVA, true);
    view.setUint32(section + 16, rawSize, true); // SizeOfRawData
    view.setUint32(section + 20, SECTION_RVA, true); // PointerToRawData
    view.setUint32(section + 36, SECTION_CNT_CODE | SECTION_MEM_EXECUTE | SECTION_MEM_READ, true);

    if (layout.dataRva !== 0)
    {
        const data = section + 40;
        bytes.set(utf8.encode('.data'), data);
        view.setUint32(data + 8, layout.dataSize, true); // VirtualSize
        view.setUint32(data + 12, layout.dataRva, true);
        view.setUint32(data + 16, align(layout.dataSize, PAGE), true); // SizeOfRawData
        view.setUint32(data + 20, layout.dataRva, true); // PointerToRawData
        view.setUint32(data + 36,
            (SECTION_CNT_INITIALIZED_DATA | SECTION_MEM_READ | SECTION_MEM_WRITE) >>> 0, true);
    }
}

/**
 * @param {string} text
 * @param {string} what
 */
function requireAscii(text, what){
    if (text.length === 0 || !/^[\x20-\x7e]+$/.test(text))
    {
        throw new Error(`${what} must be a non-empty ASCII string: "${text}"`);
    }
}

/**
 * @param {number} value
 * @param {number} to
 * @returns {number}
 */
function align(value, to){
    return Math.ceil(value / to) * to;
}

/**
 * The headers a synthesised module carries when the real library's file is
 * installed beside it: the file's own, as the loader would have mapped them
 * -- its DOS header and stub, and its NT headers through the first section
 * header -- with ImageBase where the module is placed. A program that opens
 * the file a module was loaded from and compares the two (a DRM wrapper
 * checking the Steam client it loaded) finds them the same; the rest of the
 * module is the engine's. Null for a file too short to be an image, or one
 * whose headers would not fit before the module's first section.
 *
 * @param {Uint8Array} file @param {number} base
 * @returns {Uint8Array | null}
 */
export function installedHeaders(file, base){
    if (file.length < 0x40)
    {
        return null;
    }
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const nt = view.getUint32(0x3c, true);
    // Signature, file header, the optional header the file header sizes, and
    // one section header.
    const optionalSize = nt + 0x18 <= file.length ? view.getUint16(nt + 0x14, true) : 0;
    const end = nt + 0x18 + optionalSize + 0x28;
    if (optionalSize === 0 || end > file.length || end > HEADERS_SIZE
        || view.getUint32(nt, true) !== 0x00004550)
    {
        return null;
    }
    const headers = file.slice(0, end);
    const out = new DataView(headers.buffer);
    const magic = out.getUint16(nt + 0x18, true);
    if (magic === 0x20b)
    {
        out.setBigUint64(nt + 0x30, BigInt(base >>> 0), true);
    }
    else
    {
        out.setUint32(nt + 0x34, base >>> 0, true);
    }
    return headers;
}

/**
 * Where the image a file holds says it belongs: its ImageBase and the span its
 * sections occupy, as Windows loads a DLL at its preferred base when that base
 * is free. A relocatable image is placed there too: DYNAMIC_BASE allows a
 * relocation, it does not ask for one, and a program that reads the file and
 * compares it with the module it loaded finds the ImageBase the file names --
 * a module placed elsewhere has its own there, which is what a DRM wrapper
 * refuses (Proton keeps Valve's own client DLL where it says it belongs for
 * the same reason).
 *
 * @param {Uint8Array} file
 * @returns {{ base: number, span: number } | null}  Null for a file too short to
 *     be an image, or one that is not a PE.
 */
export function imagePlacementOf(file){
    if (file.length < 0x40)
    {
        return null;
    }
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const nt = view.getUint32(0x3c, true);
    if (nt + 0x40 > file.length || view.getUint32(nt, true) !== 0x00004550)
    {
        return null;
    }
    const magic = view.getUint16(nt + 0x18, true);
    const base = magic === 0x20b ? Number(view.getBigUint64(nt + 0x30, true))
        : magic === 0x10b ? view.getUint32(nt + 0x34, true) : 0;
    // SizeOfImage: the optional header's, 0x38 into it, after the signature and
    // the file header.
    const span = view.getUint32(nt + 0x50, true);
    return base !== 0 && span !== 0 ? { base, span } : null;
}

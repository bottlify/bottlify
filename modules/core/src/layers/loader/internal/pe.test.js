/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Parsed against the checked-in fixture, which real Windows executes — so these
 * assertions describe a genuine executable rather than our own idea of one.
 */

import { allocationPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parsePe, readImports, readExports, rvaToFileOffset, applyRelocations, DIR_EXPORT,
    parseExportDirectory, readGuestExports, readGuestImports, guestDirectory, DIR_IMPORT,
    readMapped, lendingFile }
    from './pe.js';
import { splitGuestOver } from '../../win32/common/guest.fixture.js';
import { synthesiseModule } from './synth.js';
import { buildImage, mapImage } from './image.js';

const FIXTURE = new URL('../../../../test/fixtures/hello.exe', import.meta.url);
const file = new Uint8Array(readFileSync(FIXTURE));

test('allocation for locating a section', async()=>{
    const image = parsePe(file);
    const rva = image.directories[DIR_IMPORT].address;
    const { heap } = await allocationPerCall(()=>rvaToFileOffset(image, rva));
    assert.ok(heap < 32, `${heap} B/RVA`);
});

test('headers of a real 32-bit console executable', ()=>{
    const image = parsePe(file);
    assert.equal(image.imageBase, 0x400000);
    assert.equal(image.subsystem, 3, 'console subsystem');
    assert.equal(image.sectionAlignment, 0x1000);
    assert.ok(image.entryPointRva > 0);
    assert.ok(image.sizeOfImage >= 0x2000);
    // The COFF header's own build timestamp, read alongside the fields
    // already fetched from it (machine, section count) rather than assumed:
    // a hook's sidecar checks this against the image it hopes to patch. This
    // fixture's is zero -- a reproducible build zeroing it is legitimate, not
    // a parsing failure -- so only that it was actually read is pinned here.
    assert.equal(typeof image.timeDateStamp, 'number');
    // The stack the linker reserved. Read rather than assumed, because a
    // program given less than it was built for fails as a read below its own
    // stack, at whichever call was crossing the boundary.
    assert.equal(image.stackReserve, 0x100000);
    assert.equal(image.stackCommit, 0x1000);
    assert.equal(image.sections.length, 1);
    assert.equal(image.sections[0].name, '.text');
    assert.ok(image.sections[0].executable, 'code section is executable');
});

test('a program is not a library until its COFF header says IMAGE_FILE_DLL', ()=>{
    assert.equal(parsePe(file).library, false);
    const library = file.slice();
    const view = new DataView(library.buffer);
    const characteristics = view.getUint32(0x3c, true) + 4 + 18;
    view.setUint16(characteristics, view.getUint16(characteristics, true) | 0x2000, true);
    assert.equal(parsePe(library).library, true);
});

test('rejects images it cannot honestly load', ()=>{
    assert.throws(()=>parsePe(new Uint8Array(64)), /missing MZ/);

    const truncated = file.slice(0, 0x40);
    assert.throws(()=>parsePe(truncated), /missing PE signature/);

    const wrongMachine = file.slice();
    const peOffset = new DataView(wrongMachine.buffer).getUint32(0x3c, true);
    new DataView(wrongMachine.buffer).setUint16(peOffset + 4, 0x8664, true); // x86-64
    assert.throws(()=>parsePe(wrongMachine), /only i386/);
});

test('imports name the functions the program actually calls', ()=>{
    const image = parsePe(file);
    const imports = readImports(file, image);

    assert.equal(imports.length, 1);
    assert.equal(imports[0].dll.toLowerCase(), 'kernel32.dll');
    assert.deepEqual(
        imports[0].entries.map(entry=>entry.name),
        ['GetStdHandle', 'WriteFile', 'ExitProcess'],
    );
    for (const entry of imports[0].entries)
    {
        assert.equal(entry.ordinal, null, 'imported by name, not ordinal');
        assert.ok(entry.iatRva > 0, 'each import has a slot to write into');
    }
});

test('RVA translation accounts for the zero-filled tail past raw data', ()=>{
    const image = parsePe(file);
    const section = image.sections[0];
    assert.equal(rvaToFileOffset(image, section.virtualAddress), section.rawOffset);
    assert.throws(()=>rvaToFileOffset(image, 0x7fffffff), /outside every section/);
});

test('a section whose PointerToRawData is zero maps as zeros, whatever its SizeOfRawData', ()=>{
    const patched = file.slice();
    const view = new DataView(patched.buffer);
    const header = view.getUint32(0x3c, true);
    const sectionTable = header + 24 + view.getUint16(header + 20, true);
    view.setUint32(sectionTable + 20, 0, true);

    const { bytes } = mapImage(patched, 0x400000);

    const section = parsePe(patched).sections[0];
    assert.equal(section.rawSize, 512, 'the size still claims file bytes');
    assert.deepEqual([...bytes.subarray(section.virtualAddress, section.virtualAddress + 512)],
        new Array(512).fill(0), 'and not the headers at offset zero');
});

test('a section maps its virtual size to the section boundary, not raw data past it', ()=>{
    // A self-extractor keeps its archive in the raw data of a resource
    // section a few pages long and reads it from the file; the raw size runs
    // far past the image's end, and none of that is mapped.
    const header = new DataView(file.buffer, file.byteOffset).getUint32(0x3c, true);
    const sectionTable = header + 24
        + new DataView(file.buffer, file.byteOffset).getUint16(header + 20, true);
    const original = parsePe(file).sections[0];
    const patched = new Uint8Array(original.rawOffset + 0x5000);
    patched.set(file);
    for (let at = file.length; at < patched.length; at++)
    {
        patched[at] = at & 0xff;
    }
    const view = new DataView(patched.buffer);
    view.setUint32(sectionTable + 16, 0x5000, true);

    const { bytes, image } = mapImage(patched, 0x400000);
    assert.equal(bytes.length, image.sizeOfImage, 'the image keeps its own size');
    const end = original.virtualAddress + 0x1000;
    assert.deepEqual([...bytes.subarray(end - 4, end)],
        [...patched.subarray(original.rawOffset + 0x1000 - 4, original.rawOffset + 0x1000)],
        'the raw data is mapped to the page its virtual size ends in');

    // A virtual size of zero is the raw size, as older linkers wrote it.
    view.setUint32(sectionTable + 8, 0, true);
    view.setUint32(sectionTable + 16, 0x200, true);
    const zero = mapImage(patched, 0x400000).bytes;
    assert.deepEqual([...zero.subarray(original.virtualAddress, original.virtualAddress + 0x200)],
        [...patched.subarray(original.rawOffset, original.rawOffset + 0x200)]);
});

test('a file no image can be laid out of is refused as a bad image, not a fault', ()=>{
    // A section placed past SizeOfImage: Windows refuses the file as an
    // invalid image, and LoadLibrary answers ERROR_BAD_EXE_FORMAT.
    const patched = file.slice();
    const view = new DataView(patched.buffer);
    const header = view.getUint32(0x3c, true);
    const sectionTable = header + 24 + view.getUint16(header + 20, true);
    view.setUint32(sectionTable + 12, parsePe(file).sizeOfImage + 0x10000, true);
    assert.throws(()=>mapImage(patched, 0x400000), { code: 'BAD_EXE_FORMAT' });
});

/**
 * The fixture with optional header fields set: `fields` maps an offset in the
 * optional header to the value written there, four bytes wide (two for
 * SizeOfOptionalHeader, given as offset -4, the COFF field before it).
 *
 * @param {Record<number, number>} fields
 */
function withOptional(fields){
    const patched = file.slice();
    const view = new DataView(patched.buffer);
    const optional = view.getUint32(0x3c, true) + 24;
    for (const [offset, value] of Object.entries(fields).map(([at, v])=>[Number(at), v]))
    {
        if (offset === -4)
        {
            view.setUint16(optional - 4, value, true);
        }
        else
        {
            view.setUint32(optional + offset, value, true);
        }
    }
    return patched;
}

test('an image whose headers describe no mapping is refused as Windows refuses it', ()=>{
    // Wine's kernel32:loader cases: no optional header, a SizeOfImage of zero,
    // a file alignment coarser than the section alignment, a section past the
    // image's end - each ERROR_BAD_EXE_FORMAT from LoadLibrary.
    const size = parsePe(file).sizeOfImage;
    for (const [what, fields] of /** @type {[string, Record<number, number>][]} */ ([
        ['no optional header', { [-4]: 0 }],
        ['a SizeOfImage of zero', { 56: 0 }],
        ['a file alignment past the section alignment', { 32: 0x200, 36: 0x1000 }],
        ['a section past the end', { 56: size - 0x1000 }],
    ]))
    {
        assert.throws(()=>mapImage(withOptional(fields), 0x400000), { code: 'BAD_EXE_FORMAT' },
            what);
    }
});

test('an image is mapped in whole pages, and one aligned below a page is mapped flat', ()=>{
    // SizeOfImage rounds up to the page: an image whose size ends inside its
    // headers still has its header page, and nothing reads past the mapping.
    const image = parsePe(file);
    const short = mapImage(withOptional({ 56: image.sizeOfImage - 0x10 }), 0x400000);
    assert.equal(short.bytes.length, image.sizeOfImage);

    // Aligned below a page: the file as it is, each byte at its own offset,
    // headers and sections alike.
    const small = withOptional({ 32: 0x200, 36: 0x200, 60: 0 });
    const flat = mapImage(small, 0x400000);
    const first = Math.min(parsePe(small).sections[0].virtualAddress, small.length);
    assert.deepEqual([...flat.bytes.subarray(0, first)], [...small.subarray(0, first)],
        'the headers though SizeOfHeaders says none');
});

test('an optional header cut short has no data directory past its end', ()=>{
    // SizeOfOptionalHeader up to CheckSum: NumberOfRvaAndSizes and the bytes
    // after it are the file's, but no directory is the image's.
    const cut = parsePe(withOptional({ [-4]: 64 }));
    assert.equal(cut.directories.length, 0);
    assert.equal(cut.optionalHeaderSize, 64);
    assert.equal(parsePe(file).directories.length, 16);
});

test('an image whose relocations are stripped refuses to move; one without them moves as it lies',
    ()=>{
        const stripped = new Uint8Array(file);
        const view = new DataView(stripped.buffer, stripped.byteOffset, stripped.byteLength);
        const characteristics = view.getUint32(0x3c, true) + 4 + 18;
        view.setUint16(characteristics, view.getUint16(characteristics, true) | 1, true);
        const fixed = parsePe(stripped);
        assert.equal(fixed.relocatable, false,
            'the fixture has no .reloc, like many pre-2000 binaries');
        assert.equal(fixed.relocsStripped, true);
        assert.throws(()=>applyRelocations(new Uint8Array(fixed.sizeOfImage), fixed, 0x1000),
            /no relocation directory/);
        assert.throws(()=>buildImage(stripped, { resolveImport: ()=>0, base: 0x800000 }),
            /carries no relocations/);

        // IMAGE_FILE_RELOCS_STRIPPED clear: Windows' loader moves it, nothing fixed up.
        const loose = parsePe(file);
        assert.equal(loose.relocatable, false);
        assert.equal(loose.relocsStripped, false);
        assert.equal(applyRelocations(new Uint8Array(loose.sizeOfImage), loose, 0x1000), 0);
        assert.equal(buildImage(file, { resolveImport: ()=>0, base: 0x800000 }).base, 0x800000);
    });

/**
 * The fixture made a library of resources alone: a DLL with no entry point, no section that
 * executes and none of the directories that hold addresses - or with its entry point kept.
 *
 * @param {{ entryPoint?: boolean }} [keep]
 */
function resourceLibrary({ entryPoint = false } = {}){
    const bytes = new Uint8Array(file);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const pe = view.getUint32(0x3c, true);
    view.setUint16(pe + 22, view.getUint16(pe + 22, true) | 0x2000, true);
    const optional = pe + 24;
    if (!entryPoint)
    {
        view.setUint32(optional + 16, 0, true);
    }
    for (const index of [1, 9, 10, 12, 13])
    {
        view.setUint32(optional + 96 + index * 8, 0, true);
        view.setUint32(optional + 96 + index * 8 + 4, 0, true);
    }
    const sections = optional + view.getUint16(pe + 20, true);
    for (let at = 0; at < view.getUint16(pe + 6, true); at++)
    {
        const flags = sections + at * 40 + 36;
        view.setUint32(flags, view.getUint32(flags, true) & ~(0x20000000 | 0x20), true);
    }
    return bytes;
}

test('a library that holds no address moves though it carries no relocations, and one with'
    + ' code does not', ()=>{
    assert.equal(parsePe(resourceLibrary()).relocatable, true, 'nothing in it to fix up');
    const moved = mapImage(resourceLibrary(), 0x02100000);
    assert.equal(moved.base, 0x02100000);
    assert.equal(parsePe(resourceLibrary({ entryPoint: true })).relocatable, false,
        'an entry point is code, and code holds addresses');
});

test('a moved image\'s header names the base it was moved to; one left in place keeps its own',
    ()=>{
        // Windows writes the new base into a moved image's ImageBase: the CLR
        // reads it there to tell how far an assembly it mapped was moved.
        const imageBaseOf = (/** @type {Uint8Array} */ bytes)=>{
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            return view.getUint32(view.getUint32(0x3c, true) + 24 + 28, true);
        };
        const moved = mapImage(resourceLibrary(), 0x02100000);
        assert.equal(imageBaseOf(moved.bytes), 0x02100000);
        const image = parsePe(resourceLibrary());
        assert.equal(imageBaseOf(mapImage(resourceLibrary()).bytes), image.imageBase);
    });

test('building the image binds every import into the IAT', ()=>{
    /** @type {string[]} */
    const asked = [];
    const stubs = { GetStdHandle: 0x00200000, WriteFile: 0x0020000c, ExitProcess: 0x00200018 };

    const loaded = buildImage(file, {
        resolveImport: (dll, name)=>{
            asked.push(`${dll}!${name}`);
            return stubs[/** @type {keyof typeof stubs} */ (name)] ?? null;
        },
    });

    assert.equal(loaded.base, 0x400000);
    assert.equal(loaded.entryPoint, 0x401000);
    assert.deepEqual(loaded.unresolved, []);
    assert.deepEqual(asked, [
        'KERNEL32.dll!GetStdHandle',
        'KERNEL32.dll!WriteFile',
        'KERNEL32.dll!ExitProcess',
    ]);

    // The entry point's first instruction is `push -11` (STD_OUTPUT_HANDLE), and
    // the call that follows must now point at the address we handed back.
    const entryOffset = loaded.entryPoint - loaded.base;
    assert.equal(loaded.bytes[entryOffset], 0x6a);
    assert.equal(loaded.bytes[entryOffset + 1], 0xf5);

    const view = new DataView(loaded.bytes.buffer);
    const iatSlot = view.getUint32(entryOffset + 4, true) - loaded.base; // operand of call [abs]
    assert.equal(view.getUint32(iatSlot, true), stubs.GetStdHandle,
        'IAT slot holds the bound address');
});

test('an import nobody claims is reported, not fatal', ()=>{
    const loaded = buildImage(file, {
        resolveImport: (_dll, name)=>name === 'WriteFile' ? null : 0x00200000,
    });
    assert.deepEqual(loaded.unresolved, ['KERNEL32.dll!WriteFile']);
});

test('the export directory reads back what the synthesiser wrote', ()=>{
    // Read against our own writer rather than a hand-built fixture: the writer
    // is already proved correct by a guest resolving through it, so agreement
    // here means the reader is right about a real export directory rather than
    // about one shaped to suit it.
    const module = synthesiseModule({
        name: 'sample.dll',
        base: 0x02000000,
        exports: [
            { name: 'Alpha', target: 0x11110000 },
            { name: 'Beta', target: 0x22220000 },
        ],
    });

    const image = parsePe(module.bytes);
    const { name, exports } = readExports(module.bytes, image);

    assert.equal(name, 'sample.dll', 'a module names itself in its export directory');
    assert.deepEqual(exports.map(entry=>entry.name), ['Alpha', 'Beta']);
    assert.equal(exports.every(entry=>entry.forwards === null), true,
        'a trampoline is code, not a forwarder');

    // The addresses have to be the ones the module hands out, or a program that
    // walks the directory itself lands somewhere else than one that imported.
    for (const entry of exports)
    {
        assert.equal(0x02000000 + entry.rva, module.addressOf(/** @type {string} */ (entry.name)));
        assert.equal(entry.ordinal, module.ordinalOf(/** @type {string} */ (entry.name)));
    }
});

test('an export pointing inside the directory is a forwarder, not code', ()=>{
    // The case that is silent when missed: the address is a string, and running
    // it puts the guest on ASCII a long way from the cause.
    const module = synthesiseModule({
        name: 'sample.dll',
        base: 0x02000000,
        exports: [{ name: 'Alpha', target: 0x11110000 }],
    });

    const image = parsePe(module.bytes);
    const directory = image.directories[DIR_EXPORT];
    const bytes = module.bytes.slice();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    // Point the one export at a string planted inside the directory's range.
    const stringRva = directory.address + directory.size - 16;
    const at = rvaToFileOffset(image, stringRva);
    for (const [index, code] of [...'OTHER.Beta'].entries())
    {
        bytes[at + index] = code.charCodeAt(0);
    }
    bytes[at + 10] = 0;
    const functionsRva = view.getUint32(rvaToFileOffset(image, directory.address) + 28, true);
    view.setUint32(rvaToFileOffset(image, functionsRva), stringRva, true);

    const { exports } = readExports(bytes, image);
    assert.equal(exports.length, 1);
    assert.equal(exports[0].forwards, 'OTHER.Beta');
});

test('an export directory pointing outside the file reads what it can, not a throw', ()=>{
    // A packed executable keeps its export directory encrypted on disk and
    // rebuilds it in memory; the loader never walks it while mapping, so the
    // image must load whatever the directory's fields hold.
    const module = synthesiseModule({
        name: 'sample.dll',
        base: 0x02000000,
        exports: [{ name: 'Alpha', target: 0x11110000 }],
    });
    const image = parsePe(module.bytes);
    const at = rvaToFileOffset(image, image.directories[DIR_EXPORT].address);

    const badName = module.bytes.slice();
    new DataView(badName.buffer).setUint32(at + 12, 0xb8f4a879, true);
    const named = readExports(badName, image);
    assert.equal(named.name, null, 'a name RVA outside every section names nothing');
    assert.deepEqual(named.exports.map(entry=>entry.name), ['Alpha']);

    const badTables = module.bytes.slice();
    const view = new DataView(badTables.buffer);
    view.setUint32(at + 28, 0xdeadbeef, true);
    view.setUint32(at + 32, 0xdeadbeef, true);
    assert.deepEqual(readExports(badTables, image).exports, [],
        'an address table outside the file exports nothing');

    const badNames = module.bytes.slice();
    new DataView(badNames.buffer).setUint32(at + 32, 0xdeadbeef, true);
    assert.deepEqual(readExports(badNames, image).exports.map(entry=>entry.name), [null],
        'a name table outside the file leaves the export by ordinal');
});

test('an export directory the image cannot hold is refused with its reason, not thrown', ()=>{
    // An executable may carry its table encoded and write it out in place
    // before it asks for its own exports: what the file holds there is noise,
    // counts in the hundreds of millions and tables far past the image.
    const module = synthesiseModule({
        name: 'sample.dll',
        base: 0x02000000,
        exports: [{ name: 'Alpha', target: 0x11110000 }],
    });
    const image = parsePe(module.bytes);
    const directory = image.directories[DIR_EXPORT];
    const bytes = module.bytes.slice();
    const head = rvaToFileOffset(image, directory.address);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    view.setUint32(head + 20, 342396563, true);
    view.setUint32(head + 28, 0x5ec159bc, true);

    const garbled = readExports(bytes, image);
    assert.deepEqual(garbled.exports, []);
    assert.match(String(garbled.refused), /outside the image/);

    // The same directory read through the mapping once the program wrote it
    // out: the reader decides where the bytes come from.
    const fixed = parseExportDirectory((rva, length)=>{
        const at = rvaToFileOffset(image, rva);
        return module.bytes.subarray(at, at + length);
    }, directory);
    assert.equal(fixed.refused, null);
    assert.deepEqual(fixed.exports.map(entry=>entry.name), ['Alpha']);
});

const FIXTURE64 = new URL('../../../../test/fixtures/hello64.exe', import.meta.url);
const file64 = new Uint8Array(readFileSync(FIXTURE64));

test('an x86-64 image is refused unless the caller takes 64-bit images', ()=>{
    // Whatever loads into a 32-bit process keeps refusing one.
    assert.throws(()=>parsePe(file64), /unsupported machine 0x8664/);
    assert.throws(()=>mapImage(file64), /unsupported machine 0x8664/);
});

test('an image is taken for a process of its own machine and refused for the other one', ()=>{
    // What LoadLibrary answers ERROR_BAD_EXE_FORMAT for: a 64-bit library in a
    // 32-bit process, and a 32-bit one in a 64-bit process.
    assert.equal(parsePe(file64, { bits: 64 }).bits, 64);
    assert.equal(parsePe(file, { bits: 32 }).bits, 32);
    assert.throws(()=>parsePe(file64, { bits: 32 }),
        { code: 'BAD_EXE_FORMAT', message: /x86-64 image does not load into a 32-bit process/ });
    assert.throws(()=>parsePe(file, { bits: 64 }),
        { code: 'BAD_EXE_FORMAT', message: /i386 image does not load into a 64-bit process/ });
    assert.equal(mapImage(file64, 0x10000000, { bits: 64 }).image.bits, 64);
    assert.throws(()=>mapImage(file, 0x400000, { bits: 64 }), { code: 'BAD_EXE_FORMAT' });
});

test('an image only read is as wide as its optional header, whatever machine it says', ()=>{
    const marked = file64.slice();
    new DataView(marked.buffer).setUint16(new DataView(marked.buffer).getUint32(0x3c, true) + 4,
        0x14c, true);
    assert.deepEqual(parsePe(marked, { wide: true }).sections,
        parsePe(file64, { wide: true }).sections);
    assert.throws(()=>parsePe(marked, { bits: 64 }), 'none is loaded so');
    assert.throws(()=>parsePe(marked, { bits: 32 }));
});

test('headers of an x86-64 console executable, from its PE32+ fields', ()=>{
    const image = parsePe(file64, { wide: true });
    assert.equal(image.bits, 64);
    assert.equal(parsePe(file, { wide: true }).bits, 32);
    // Eight bytes wide in PE32+, and above 4 GiB by the linker's default.
    assert.equal(image.imageBase, 0x140000000);
    assert.equal(image.subsystem, 3);
    assert.equal(image.entryPointRva, 0x1000);
    assert.equal(image.stackReserve, 0x100000);
    assert.equal(image.stackCommit, 0x1000);
    // No relocation directory, nothing stripped: code that addresses itself
    // relative to RIP moves with no fixup at all.
    assert.equal(image.directories[5]?.size ?? 0, 0);
    assert.equal(image.relocatable, true);
    const delta = 0x400000 - 0x140000000;
    assert.equal(applyRelocations(new Uint8Array(image.sizeOfImage), image, delta), 0);
});

test('an x86-64 image imports through eight-byte thunks and binds eight-byte slots', ()=>{
    const image = parsePe(file64, { wide: true });
    const imports = readImports(file64, image);
    assert.deepEqual(imports.map(({ dll, entries })=>[dll, entries.map(entry=>entry.name)]),
        [['KERNEL32.dll', ['ExitProcess', 'GetStdHandle', 'WriteFile']]]);
    const [first, second, third] = imports[0].entries;
    assert.equal(second.iatRva - first.iatRva, 8);
    assert.equal(third.iatRva - second.iatRva, 8);

    const stubs = { ExitProcess: 0x80000030, GetStdHandle: 0x00100010, WriteFile: 0x00100020 };
    const loaded = buildImage(file64, { wide: true, base: 0x400000,
        resolveImport: (dll, name)=>stubs[/** @type {keyof typeof stubs} */ (name)] ?? null });
    assert.equal(loaded.base, 0x400000);
    assert.equal(loaded.entryPoint, 0x401000);
    assert.deepEqual(loaded.unresolved, []);
    const view = new DataView(loaded.bytes.buffer);
    // Zero-extended: an address at or past 2 GiB is not sign-extended into the high half.
    assert.equal(view.getBigUint64(first.iatRva, true), 0x80000030n);
    assert.equal(view.getBigUint64(second.iatRva, true), 0x00100010n);
});

test('DIR64 relocations move eight-byte addresses by a delta that crosses 4 GiB', ()=>{
    // One block for page 0x1000: a DIR64 at +0x10, an ABSOLUTE pad, a HIGHLOW at +0x20.
    const mapped = new Uint8Array(0x3000);
    const view = new DataView(mapped.buffer);
    view.setBigUint64(0x1010, 0x140001234n, true);
    view.setUint32(0x1020, 0x00401000, true);
    view.setUint32(0x2000, 0x1000, true);
    view.setUint32(0x2004, 14, true);
    view.setUint16(0x2008, 10 << 12 | 0x010, true);
    view.setUint16(0x200a, 0, true);
    view.setUint16(0x200c, 3 << 12 | 0x020, true);
    const image = /** @type {import('./pe.js').PeImage} */ ({ ...parsePe(file64, { wide: true }),
        directories: [{ address: 0, size: 0 }, { address: 0, size: 0 }, { address: 0, size: 0 },
            { address: 0, size: 0 }, { address: 0, size: 0 }, { address: 0x2000, size: 14 }] });
    assert.equal(applyRelocations(mapped, image, 0x400000 - 0x140000000), 2);
    assert.equal(view.getBigUint64(0x1010, true), 0x401234n);
    assert.equal(view.getUint32(0x1020, true), (0x00401000 + 0x400000 - 0x140000000) >>> 0);
});

for (const raw of [file, file64])
{
    test(`mapped imports before binding, with or without an ILT (PE${raw === file ? 32 : 64})`,
        ()=>{
            const { bytes, image } = mapImage(raw, undefined, { wide: true });
            const expected = readImports(raw, image);
            const base = image.imageBase;
            const width = image.bits === 64 ? 8 : 4;
            const descriptor = image.directories[DIR_IMPORT].address;
            const slot = expected[0].entries[0].iatRva;
            const guest = splitGuestOver(bytes, width, [base + descriptor + 2, base + slot + 3],
                0, base);
            guest.view = guest.snapshot = ()=>assert.fail('read the mapped fields');
            assert.deepEqual(readGuestImports(guest, image, base), expected);
            guest.set32(base + descriptor, 0);
            assert.deepEqual(readGuestImports(guest, image, base), expected);
            if (width === 8)
            {
                assert.ok(base > 0xffffffff);
                guest.set64(base + slot, 0x8000000000000034n);
            }
            else
            {
                guest.set32(base + slot, 0x80000034);
            }
            assert.deepEqual(readGuestImports(guest, image, base)[0].entries[0],
                { ordinal: 52, name: null, iatRva: slot });
        });
}

test('directory names cross disjoint frames only within the mapped image', ()=>{
    const image = parsePe(file64, { wide: true });
    const base = image.imageBase;
    const bytes = new Uint8Array(image.sizeOfImage + 16);
    const text = 'A'.repeat(63) + 'Я😀';
    const start = image.sizeOfImage - 70;
    bytes.set(new TextEncoder().encode(text), start);
    const guest = splitGuestOver(bytes, 8, [base + start + 64, base + start + 67], 0, base);
    guest.view = guest.snapshot = ()=>assert.fail('read pieces in place');
    const { name, field } = guestDirectory(guest, image, base);
    assert.equal(name(start), text);
    assert.equal(name(start, 5), 'AAAAA');
    bytes.fill(65, image.sizeOfImage - 2);
    assert.equal(name(image.sizeOfImage - 2), 'AA');
    assert.equal(name(image.sizeOfImage), '');
    assert.equal(field(image.sizeOfImage - 3), 0);
    assert.equal(field(image.sizeOfImage - 2, 2), 0x4141);
    assert.equal(field(image.sizeOfImage - 1, 2), 0);
});

test('short directory names borrow the RAM at a nonzero offset without slicing it', ()=>{
    const image = parsePe(file64, { wide: true });
    const base = image.imageBase;
    const ram = new Uint8Array(new SharedArrayBuffer(4096));
    const guest = splitGuestOver(ram, 8, [], 0, base);
    guest.foldBytes = ()=>assert.fail('requested a fragment view');
    guest.foldRuns = (address, length, take, seed)=>take(seed, 0, ram, address - base, length);
    ram.subarray = ()=>assert.fail('sliced the RAM for a short name');
    const { name } = guestDirectory(guest, image, base);
    for (const text of ['', 'LoadLibraryA', 'Я😀', '\ufeffdll', 'x'.repeat(63)])
    {
        ram.fill(0x61);
        ram.set(new TextEncoder().encode(text + '\0'), 100);
        assert.equal(name(100), text.replace(/^\ufeff/, ''));
        assert.equal(name(100, 0), '');
    }
    ram.set([0x61, 0xd0, 0xaf, 0, 0x62, 0], 91);
    assert.equal(name(91, 2), 'a\ufffd');
    assert.equal(name(91, 4), 'aЯ');
    assert.equal(name(95), 'b');
});

test('UTF-8 across disjoint runs preserves split code points and ignores bytes past NUL', ()=>{
    const image = parsePe(file64, { wide: true });
    const base = image.imageBase;
    const bytes = new Uint8Array(1024);
    const ram = new Uint8Array(2048).fill(0xff);
    const guest = splitGuestOver(bytes, 8, [], 0, base);
    const text = 's'.repeat(63) + '😀Z';
    bytes.set(new TextEncoder().encode(text + '\0ignored'), 31);
    guest.foldRuns = (address, length, take, seed)=>{
        const start = address - base;
        for (let i = 0; i < length; i++)
        {
            const from = 1200 - i;
            ram[from] = bytes[start + i];
            seed = take(seed, i, ram, from, 1);
        }
        return seed;
    };
    assert.equal(guestDirectory(guest, image, base).name(31), text);
});

test('mapped exports follow current guest slots, names, holes and forwarders', ()=>{
    const module = synthesiseModule({
        name: 'sample.dll', base: 0x02000000,
        exports: ['Alpha', 'Beta', 'Gamma'].map((name, i)=>({ name, target: 0x11110000 + i })),
    });
    const { bytes, image } = mapImage(module.bytes);
    const base = 0x140000000;
    const dir = image.directories[DIR_EXPORT];
    const head = dir.address;
    const view = new DataView(bytes.buffer);
    const functions = view.getUint32(head + 28, true);
    const names = view.getUint32(head + 32, true);
    const ordinals = view.getUint32(head + 36, true);
    const guest = splitGuestOver(bytes, 8, [base + head + 13, base + functions + 5,
        base + names + 3, base + ordinals + 1, base + view.getUint32(names, true) + 2], 0, base);
    guest.snapshot = guest.view = ()=>assert.fail('never assemble an export table');
    const read = ()=>readGuestExports(guest, image, base);
    const expected = readExports(module.bytes, image);
    assert.deepEqual(read(), expected);
    guest.set32(base + functions, 0);
    guest.set32(base + functions + 4, view.getUint32(names, true));
    const entries = read().exports;
    assert.deepEqual(entries.map(e=>e.name), ['Beta', 'Gamma']);
    assert.equal(entries[0].ordinal, expected.exports[1].ordinal);
    assert.equal(entries[0].forwards, 'Alpha');
    guest.set32(base + names + 4, image.sizeOfImage - 2);
    bytes.set([65, 66], image.sizeOfImage - 2);
    assert.deepEqual(read().exports.map(e=>e.name), [null, 'Gamma']);
    bytes[image.sizeOfImage - 1] = 0;
    assert.equal(read().exports[0].name, 'A', 'the terminator can be the last byte');
    const exact = parseExportDirectory((rva, n)=>rva + n > bytes.length ? null
        : bytes.subarray(rva, rva + n), dir);
    assert.deepEqual(exact, read(), 'an exact reader accepts the same final name');
    const { u16 } = guest;
    guest.u16 = at=>{
        if (at === base + ordinals + 2)
        {
            throw Object.assign(new Error('not mapped'), { code: 'GUEST_ACCESS' });
        }
        return u16(at);
    };
    assert.deepEqual(read().exports.map(e=>e.name), [null, 'Gamma']);
    guest.u16 = ()=>{ throw new Error('unexpected'); };
    assert.throws(read, /unexpected/);
    guest.u16 = u16;
    guest.set32(base + head + 36, image.sizeOfImage - 1);
    assert.deepEqual(read().exports.map(e=>e.name), [null, null]);
    guest.set32(base + head + 28, image.sizeOfImage - 3);
    assert.match(String(read().refused), /address table/);
    dir.address = image.sizeOfImage - 39;
    assert.match(String(read().refused), /directory lies outside/);
});

test('export parsing consumes borrowed file fields before the next read', ()=>{
    const module = synthesiseModule({ name: 'sample.dll', base: 0x02000000,
        exports: [{ name: 'Alpha', target: 0x11110000 }, { name: 'Beta', target: 0x11110004 }] });
    const image = parsePe(module.bytes);
    const scratch = new Uint8Array(4096);
    const reader = { length: module.bytes.length,
        at: (/** @type {number} */ at, /** @type {number} */ length)=>{
            scratch.fill(0xa5);
            const part = module.bytes.subarray(at, at + length);
            scratch.set(part);
            return scratch.subarray(0, part.length);
        } };
    assert.deepEqual(readExports(reader, image), readExports(module.bytes, image));
    const head = rvaToFileOffset(image, image.directories[DIR_EXPORT].address);
    assert.match(String(readExports(module.bytes.subarray(0, head + 39), image).refused),
        /directory lies outside/);
});

test('readMapped fills only the file-backed prefix of its final destination', ()=>{
    const image = parsePe(file);
    const section = image.sections[0];
    section.virtualSize = section.rawSize + 100;
    const end = section.virtualAddress + section.rawSize;
    /** @type {Uint8Array[]} */
    const spans = [];
    /** @type {import('./pe.js').FileBytes} */
    const reader = { length: file.length + 100,
        at: ()=>assert.fail('the reader fills the output directly'),
        readInto: (offset, into)=>{
            spans.push(into);
            into.fill(offset & 0xff);
        } };
    const prefix = readMapped(reader, image, end - 4, 8);
    assert.deepEqual([...prefix], [252, 252, 252, 252, 0, 0, 0, 0]);
    assert.equal(spans[0].buffer, prefix.buffer);
    assert.equal(spans[0].length, 4);
    const full = readMapped(reader, image, section.virtualAddress, 8);
    assert.equal(spans[1], full);
    assert.deepEqual([...readMapped(reader, image, end, 3)], [0, 0, 0]);
    assert.equal(spans.length, 2, 'the virtual tail does not read the file');
});

for (const raw of [file, file64])
{
    test(`allocation for PE${raw === file ? 32 : 64} imports`, async()=>{
        const image = parsePe(raw, { wide: true });
        const { heap } = await allocationPerCall(()=>readImports(raw, image), { calls: 1500 });
        assert.ok(heap < 2950, `${heap} B/image`);
    });
}

for (const raw of [file, file64])
{
    test(`raw and windowed import tables agree at ${raw === file ? 32 : 64} bits`, ()=>{
        const image = parsePe(raw, { wide: true });
        const descriptor = rvaToFileOffset(image, image.directories[DIR_IMPORT].address);
        const width = image.bits / 8;
        let seed = 87;
        const next = ()=>seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        for (let i = 0; i < 100; i++)
        {
            const bytes = new Uint8Array(raw.length + 3).subarray(3);
            bytes.set(raw);
            const view = new DataView(bytes.buffer, bytes.byteOffset);
            const slot = rvaToFileOffset(image, view.getUint32(descriptor, true)
                || view.getUint32(descriptor + 16, true));
            const end = slot + width * (1 + next() % 6);
            for (let at = slot; at < end; at += width)
            {
                view.setUint32(at, (width === 8 ? next() & 255 : next()) | 0x80000000, true);
                if (width === 8)
                {
                    view.setUint32(at + 4, 0x80000000, true);
                }
            }
            bytes.fill(0, end, end + width);
            const part = bytes.subarray(0, end + width - next() % (2 * width));
            const windowed = { length: part.length,
                at: (/** @type {number} */ at, /** @type {number} */ length)=>
                    part.subarray(at, at + length) };
            assert.deepEqual(readImports(part, image), readImports(windowed, image));
        }
    });
}

test('a lent file is read by its functions alone, and by none once it is let go of', ()=>{
    const options = lendingFile({ executable: /** @type {any} */ (Uint8Array.of(0x4d, 0x5a, 1, 2)),
        imagePath: 'a.exe' });
    const copy = { ...options };
    // The reader of resources takes the function off the file.
    const { at, end } = copy.executable;
    assert.deepEqual([...at(1, 2)], [0x5a, 1]);
    assert.equal(lendingFile(options), options, 'lent once');
    end();
    assert.equal(copy.executable.bytes, null);
    assert.equal(copy.executable.length, 4, 'its size is known still');
    assert.throws(()=>at(0, 1), /let go of/);
    const inPlace = { executable: { length: 1, at: ()=>new Uint8Array(1) } };
    assert.equal(lendingFile(inPlace), inPlace, 'a file read in place is not the host\'s');
});

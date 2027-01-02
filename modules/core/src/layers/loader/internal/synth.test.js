/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every assertion reads the synthesised bytes back through `pe.js` -- the same
 * parser the loader runs over a real executable. A field these two disagree
 * about is a field one of them has wrong, and the failing assertion names it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { imagePlacementOf, installedHeaders, synthesiseModule, synthesiseProgram }
    from './synth.js';
import { parsePe, readExports, readImports, rvaToFileOffset } from './pe.js';
import { findResource } from './resources.js';
import { buildExe } from '../../../../../../tools/fixtures/make-pe.mjs';

const BASE = 0x70000000;

/** Trap stubs the exports jump to, deliberately on both sides of BASE. */
const STUBS = {
    GetStdHandle: 0x00401000,
    WriteFile: 0x7f000000,
    ExitProcess: 0x00402000,
    CreateFileA: 0x7f000100,
};

/**
 * @typedef {Object} DecodedExports
 * @property {import('./pe.js').PeImage} image
 * @property {Uint8Array} bytes
 * @property {number} directoryRva
 * @property {number} directorySize
 * @property {string} moduleName
 * @property {number} ordinalBase
 * @property {number} functionCount
 * @property {number} nameCount
 * @property {number[]} functionRvas          Indexed by ordinal - ordinalBase.
 * @property {string[]} names                 In name-table order.
 * @property {number[]} nameOrdinals          Parallel to names, biased by ordinalBase.
 */

/**
 * Walks the export directory the way a loader does: data directory 0, then the
 * three parallel arrays it points at.
 *
 * @param {Uint8Array} bytes
 * @returns {DecodedExports}
 */
function decodeExports(bytes){
    const image = parsePe(bytes);
    const directory = image.directories[0];
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const at = (/** @type {number} */ rva)=>rvaToFileOffset(image, rva);
    const u32 = (/** @type {number} */ rva)=>view.getUint32(at(rva), true);
    const u16 = (/** @type {number} */ rva)=>view.getUint16(at(rva), true);

    const dir = directory.address;
    const ordinalBase = u32(dir + 16);
    const functionCount = u32(dir + 20);
    const nameCount = u32(dir + 24);
    const functionsRva = u32(dir + 28);
    const namesRva = u32(dir + 32);
    const nameOrdinalsRva = u32(dir + 36);

    /** @type {number[]} */
    const functionRvas = [];
    for (let i = 0; i < functionCount; i++){
        functionRvas.push(u32(functionsRva + i * 4));
    }

    /** @type {string[]} */
    const names = [];
    /** @type {number[]} */
    const nameOrdinals = [];
    for (let i = 0; i < nameCount; i++){
        names.push(readCString(bytes, at(u32(namesRva + i * 4))));
        nameOrdinals.push(u16(nameOrdinalsRva + i * 2));
    }

    return {
        image,
        bytes,
        directoryRva: dir,
        directorySize: directory.size,
        moduleName: readCString(bytes, at(u32(dir + 12))),
        ordinalBase,
        functionCount,
        nameCount,
        functionRvas,
        names,
        nameOrdinals,
    };
}

/**
 * Decodes the JMP at an export RVA and reports where it lands.
 *
 * @param {DecodedExports} decoded
 * @param {number} rva
 * @returns {{ target: number, displacement: number }}
 */
function jumpFrom(decoded, rva){
    const offset = rvaToFileOffset(decoded.image, rva);
    const view = new DataView(decoded.bytes.buffer, decoded.bytes.byteOffset,
        decoded.bytes.byteLength);
    // Opened by `mov edi, edi`, as a Windows API is: a jump as the first
    // instruction is what a hook looks like to a program that checks.
    assert.deepEqual([...decoded.bytes.subarray(offset, offset + 2)], [0x8b, 0xff],
        'export RVA opens with mov edi, edi');
    assert.equal(decoded.bytes[offset + 2], 0xe9, 'and then a JMP rel32');
    const displacement = view.getInt32(offset + 3, true);
    return { target: (BASE + rva + 7 + displacement) >>> 0, displacement };
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {string}
 */
function readCString(bytes, offset){
    let end = offset;
    while (end < bytes.length && bytes[end] !== 0){
        end++;
    }
    return new TextDecoder().decode(bytes.subarray(offset, end));
}

/**
 * Declaration order is deliberately not sorted: the name table has to be sorted
 * by the emitter, not by the caller.
 *
 * @returns {import('./synth.js').SynthesisedModule}
 */
function kernel32(){
    return synthesiseModule({
        name: 'KERNEL32.dll',
        base: BASE,
        exports: [
            { name: 'WriteFile', target: STUBS.WriteFile },
            { name: 'ExitProcess', target: STUBS.ExitProcess },
            { name: 'GetStdHandle', target: STUBS.GetStdHandle },
            { name: 'CreateFileA', target: STUBS.CreateFileA },
        ],
    });
}

test('the image parses as a PE32 module mapped at its base', ()=>{
    const module = kernel32();
    const image = parsePe(module.bytes);

    assert.equal(image.imageBase, BASE);
    assert.equal(image.sizeOfImage, module.size);
    assert.equal(module.bytes.length, module.size);
    assert.equal(image.sections.length, 1);
    assert.ok(image.sections[0].executable, 'the trampolines are code');
    assert.ok(image.sections[0].readable);
    assert.equal(image.sections[0].writable, false);
    assert.deepEqual(readImports(module.bytes, image), [], 'a synthesised module imports nothing');

    // Raw offsets equal RVAs, so the same bytes serve as file and as mapping.
    const section = image.sections[0];
    assert.equal(rvaToFileOffset(image, section.virtualAddress), section.virtualAddress);
});

test('a 64-bit process\'s module is PE32+: AMD64, its exports where a program walking them looks',
    ()=>{
        const module = synthesiseModule({ name: 'KERNEL32.dll', base: BASE, long: true,
            exports: [{ name: 'VirtualAlloc', target: STUBS.WriteFile },
                { name: 'ExitProcess', target: STUBS.ExitProcess }] });
        const view = new DataView(module.bytes.buffer);
        const pe = view.getUint32(0x3c, true);
        assert.equal(view.getUint16(pe + 4, true), 0x8664, 'AMD64');
        assert.equal(view.getUint16(pe + 24, true), 0x20b, 'PE32+');
        const image = parsePe(module.bytes, { wide: true });
        assert.equal(image.bits, 64);
        assert.equal(image.imageBase, BASE);
        assert.equal(image.sections.length, 1);
        // The export directory from data directory 0 of the wider header, at 112.
        assert.equal(view.getUint32(pe + 24 + 112, true), module.exportDirectoryRva);
        const { exports, refused } = readExports(module.bytes, image);
        assert.equal(refused, null);
        assert.deepEqual(exports.map(one=>one.name).sort(), ['ExitProcess', 'VirtualAlloc']);
    });

test('data directory 0 leads to the export directory', ()=>{
    const module = kernel32();
    const decoded = decodeExports(module.bytes);

    assert.equal(decoded.directoryRva, module.exportDirectoryRva);
    assert.equal(decoded.moduleName, 'KERNEL32.dll');
    assert.equal(decoded.ordinalBase, 1);
    assert.equal(decoded.functionCount, 4);
    assert.equal(decoded.nameCount, 4);

    // The directory's size must span the arrays and strings it owns: a loader
    // treats a function RVA inside that span as a forwarder string, so the
    // trampolines have to sit outside it.
    const end = decoded.directoryRva + decoded.directorySize;
    for (const rva of decoded.functionRvas)
    {
        assert.ok(rva < decoded.directoryRva || rva >= end, 'no export looks like a forwarder');
    }
    assert.ok(decoded.directorySize > 40, 'size covers more than the header struct');
});

test('every name resolves to a trampoline that jumps to its stub', ()=>{
    const module = kernel32();
    const decoded = decodeExports(module.bytes);

    for (const [name, stub] of Object.entries(STUBS))
    {
        const index = decoded.names.indexOf(name);
        assert.notEqual(index, -1, `${name} is in the name table`);

        const rva = decoded.functionRvas[decoded.nameOrdinals[index]];
        assert.equal(jumpFrom(decoded, rva).target, stub, `${name} jumps to its stub`);
        assert.equal(module.addressOf(name), BASE + rva, `${name} reports the trampoline address`);
        assert.equal(module.ordinalOf(name), decoded.ordinalBase + decoded.nameOrdinals[index]);
    }

    assert.equal(module.addressOf('NoSuchFunction'), null);
    assert.equal(module.ordinalOf('NoSuchFunction'), null);
});

test('the name table is sorted, whatever order the exports were given in', ()=>{
    const decoded = decodeExports(kernel32().bytes);
    assert.deepEqual(decoded.names, ['CreateFileA', 'ExitProcess', 'GetStdHandle', 'WriteFile']);
    assert.deepEqual([...decoded.names].sort(), decoded.names);
});

test('ordinals are dense from the base when none are given', ()=>{
    const decoded = decodeExports(kernel32().bytes);
    assert.deepEqual([...decoded.nameOrdinals].sort((a, b)=>a - b), [0, 1, 2, 3]);
    assert.ok(decoded.functionRvas.every(rva=>rva !== 0), 'a dense table has no holes');
});

test('a displacement is signed: stubs above and below the image both resolve', ()=>{
    const module = kernel32();
    const decoded = decodeExports(module.bytes);
    const at = (/** @type {string} */ name)=>
        jumpFrom(decoded, /** @type {number} */ (module.addressOf(name)) - BASE);

    assert.ok(at('GetStdHandle').displacement < 0, 'a stub below the image jumps backwards');
    assert.ok(at('WriteFile').displacement > 0, 'a stub above the image jumps forwards');
    assert.equal(at('GetStdHandle').target, STUBS.GetStdHandle);
    assert.equal(at('WriteFile').target, STUBS.WriteFile);
});

test('explicit ordinals keep their numbers, and their gaps', ()=>{
    const module = synthesiseModule({
        name: 'WSOCK32.dll',
        base: BASE,
        exports: [
            { name: 'send', ordinal: 19, target: 0x00500000 },
            { name: 'recv', ordinal: 16, target: 0x00500010 },
        ],
    });
    const decoded = decodeExports(module.bytes);

    assert.equal(decoded.ordinalBase, 16);
    assert.equal(decoded.functionCount, 4, 'the table spans ordinals 16..19');
    assert.equal(decoded.nameCount, 2);
    assert.deepEqual(decoded.names, ['recv', 'send']);
    assert.deepEqual(decoded.functionRvas.slice(1, 3), [0, 0], 'unused ordinals are empty slots');

    assert.equal(module.ordinalOf('recv'), 16);
    assert.equal(module.ordinalOf('send'), 19);
    assert.equal(jumpFrom(decoded, decoded.functionRvas[0]).target, 0x00500010);
    assert.equal(jumpFrom(decoded, decoded.functionRvas[3]).target, 0x00500000);
});

test('an unlisted function is placed and reached by its own library alone', ()=>{
    const [old, later] = [{ name: 'Sleep', ordinal: 1, target: STUBS.ExitProcess },
        { name: 'WakeConditionVariable', ordinal: 2, target: STUBS.WriteFile }];
    const make = (/** @type {boolean} */ unlisted)=>synthesiseModule({ name: 'KERNEL32.dll',
        base: BASE, exports: [old, { ...later, unlisted }] });
    const module = make(true);
    const decoded = decodeExports(module.bytes);
    assert.deepEqual(decoded.names, ['Sleep']);
    assert.equal(decoded.functionRvas[1], 0, 'its number is an empty slot');
    assert.equal(module.addressOf('WakeConditionVariable'), null);
    assert.equal(module.addressOfOrdinal(2), null);
    const at = /** @type {number} */ (module.ownAddressOf('WakeConditionVariable'));
    assert.equal(at, make(false).addressOf('WakeConditionVariable'), 'where it lies listed');
    assert.equal(jumpFrom(decoded, at - BASE).target, STUBS.WriteFile);
});

test('a module with no exports is still a valid image', ()=>{
    const module = synthesiseModule({ name: 'EMPTY.dll', base: BASE, exports: [] });
    const decoded = decodeExports(module.bytes);

    assert.equal(decoded.moduleName, 'EMPTY.dll');
    assert.equal(decoded.ordinalBase, 1);
    assert.equal(decoded.functionCount, 0);
    assert.equal(decoded.nameCount, 0);
    assert.equal(module.addressOf('anything'), null);
});

test('inputs that cannot produce a correct table are rejected', ()=>{
    const twice = [
        { name: 'Dup', target: 0x1000 },
        { name: 'Dup', target: 0x2000 },
    ];
    assert.throws(()=>synthesiseModule({ name: 'A.dll', base: BASE, exports: twice }), /duplicate/);

    const sameOrdinal = [
        { name: 'A', ordinal: 3, target: 0x1000 },
        { name: 'B', ordinal: 3, target: 0x2000 },
    ];
    assert.throws(
        ()=>synthesiseModule({ name: 'A.dll', base: BASE, exports: sameOrdinal }),
        /ordinal 3/,
    );

    // Byte-wise sorting is what a loader's binary search assumes; a name outside
    // ASCII would sort by UTF-16 code unit instead and silently break it.
    const wide = [{ name: 'GeßtStdHandle', target: 0x1000 }];
    assert.throws(()=>synthesiseModule({ name: 'A.dll', base: BASE, exports: wide }), /ASCII/);
});

test('a library may pin some ordinals and leave the rest to us', ()=>{
    // The ordinary case for a real library: the numbers its callers import by
    // are fixed, and the linker assigns the others. Refusing a mixed set would
    // refuse every library that has ever had a well-known ordinal.
    const module = synthesiseModule({
        name: 'mixed.dll',
        base: 0x02000000,
        exports: [
            { name: 'Pinned', target: 0x1000, ordinal: 7 },
            { name: 'Free', target: 0x2000 },
            { name: 'AlsoPinned', target: 0x3000, ordinal: 151 },
        ],
    });

    assert.equal(module.ordinalOf('Pinned'), 7, 'a declared ordinal is honoured exactly');
    assert.equal(module.ordinalOf('AlsoPinned'), 151);
    assert.equal(module.addressOfOrdinal(151), module.addressOf('AlsoPinned'));
    assert.equal(module.addressOfOrdinal(152), module.addressOf('Free'));
    assert.equal(module.addressOfOrdinal(150), null);
    const entries = module.entries();
    assert.deepEqual(entries.map(([name])=>name), ['Pinned', 'Free', 'AlsoPinned']);
    entries[0][1] = 0;
    assert.equal(module.entries()[0][1], module.addressOfOrdinal(7));
    assert.equal(module.ordinalOf('Free'), 152,
        'and one we assign sits above everything claimed, so it cannot collide');
});

test('an export may be the entry point, and the header names it', ()=>{
    // A library loaded at run time is initialised through its header's entry
    // point, so a synthesised one that has to announce itself needs the field
    // filled in -- and one that does not must keep it zero, or the loader
    // would run a trampoline that was never meant to be called that way.
    const exports = [{ name: 'DllMain', target: 0x1000 }, { name: 'Other', target: 0x2000 }];
    const plain = synthesiseModule({ name: 'A.dll', base: BASE, exports });
    assert.equal(plain.entryPointRva, 0);
    assert.equal(parsePe(plain.bytes).entryPointRva, 0);

    const withEntry = synthesiseModule({
        name: 'A.dll', base: BASE, exports, entryPoint: 'DllMain',
    });
    assert.equal(BASE + withEntry.entryPointRva, withEntry.addressOf('DllMain'));
    assert.equal(parsePe(withEntry.bytes).entryPointRva, withEntry.entryPointRva);
    assert.throws(
        ()=>synthesiseModule({ name: 'A.dll', base: BASE, exports, entryPoint: 'Nope' }),
        /entry point "Nope"/,
    );
});

test('a data export holds its bytes at the exported address, not a jump', ()=>{
    // A runtime's `_acmdln` is a variable: a program reads a pointer through
    // the address it imported, and a jump there is read as a pointer to
    // nowhere.
    const value = new Uint8Array([0x78, 0x56, 0x34, 0x12]);
    const module = synthesiseModule({
        name: 'MSVCRT.dll',
        base: BASE,
        exports: [{ name: '_acmdln', data: value }, { name: 'exit', target: 0x2000 }],
    });
    const decoded = decodeExports(module.bytes);
    const rva = decoded.functionRvas[decoded.nameOrdinals[decoded.names.indexOf('_acmdln')]];
    assert.equal(module.addressOf('_acmdln'), BASE + rva);
    assert.deepEqual([...module.bytes.subarray(rva, rva + 4)], [0x78, 0x56, 0x34, 0x12]);
});

test('variables live in a writable data section of their own, apart from the code', ()=>{
    // As a real runtime's do: a program and the runtime itself write a
    // variable -- a stream's flags, the file mode -- where the code beside it
    // stays read-only and executable.
    const module = synthesiseModule({
        name: 'MSVCRT.dll',
        base: BASE,
        exports: [{ name: 'exit', target: 0x2000 }, { name: '_fmode', data: new Uint8Array(4) },
            { name: '_iob', data: new Uint8Array(20 * 32) }],
    });
    const image = parsePe(module.bytes);
    assert.equal(image.sections.length, 2);
    const [text, data] = image.sections;
    assert.equal(text.name, '.text');
    assert.ok(text.executable && !text.writable);
    assert.equal(data.name, '.data');
    assert.ok(data.readable && data.writable && !data.executable);
    assert.equal(data.virtualAddress % 0x1000, 0, 'on pages of its own');
    assert.equal(module.dataRva, data.virtualAddress);
    for (const name of ['_fmode', '_iob'])
    {
        const rva = /** @type {number} */ (module.addressOf(name)) - BASE;
        assert.ok(rva >= data.virtualAddress && rva < data.virtualAddress + data.virtualSize,
            `${name} is in .data`);
    }
    const exit = /** @type {number} */ (module.addressOf('exit')) - BASE;
    assert.ok(exit >= text.virtualAddress && exit < text.virtualAddress + text.virtualSize);
    assert.equal(synthesiseModule({ name: 'K.dll', base: BASE, exports: [
        { name: 'f', target: 0x2000 }] }).dataRva, 0, 'no variables, no data section');
});

test('a variable larger than a slot gets room of its own, outside the export directory', ()=>{
    // The runtime's standard streams are an array of twenty records: the
    // export's address is the first, and the other nineteen follow it.
    const streams = new Uint8Array(20 * 32).map((_, index)=>index & 0xff);
    const module = synthesiseModule({
        name: 'MSVCRT.dll',
        base: BASE,
        exports: [{ name: 'exit', target: 0x2000 }, { name: '_iob', data: streams },
            { name: '_small', data: new Uint8Array([1, 2, 3, 4]) }],
    });
    const decoded = decodeExports(module.bytes);
    const rva = decoded.functionRvas[decoded.nameOrdinals[decoded.names.indexOf('_iob')]];

    assert.equal(module.addressOf('_iob'), BASE + rva);
    assert.deepEqual(module.bytes.subarray(rva, rva + streams.length), streams);
    assert.equal(rva % 16, 0);
    assert.ok(rva >= decoded.directoryRva + decoded.directorySize,
        'past the directory, so it is not read as a forwarder');
    assert.ok(rva + streams.length <= module.size, 'and inside the image');
    const small = decoded.functionRvas[decoded.nameOrdinals[decoded.names.indexOf('_small')]];
    assert.deepEqual([...module.bytes.subarray(small, small + 4)], [1, 2, 3, 4],
        'a small one has room of its own too');
});

test('a function that is code of its own lies in the code section, on no variable\'s page', ()=>{
    // A write to a variable -- a stream's record, written from the host --
    // must not land on a page with code: a translator drops what it made of it.
    const body = Uint8Array.of(0x8b, 0x44, 0x24, 0x04, 0xc3);
    const long = new Uint8Array(0x1400).fill(0x90);
    const module = synthesiseModule({
        name: 'MSVCRT.dll',
        base: BASE,
        exports: [{ name: '_iob', data: new Uint8Array(20 * 32) }, { name: 'floor', code: body },
            { name: 'exit', target: 0x2000 }, { name: 'long', code: long },
            { name: '_fmode', data: new Uint8Array(4) }],
    });
    const image = parsePe(module.bytes);
    const [text, data] = image.sections;
    const decoded = decodeExports(module.bytes);
    for (const [name, bytes] of /** @type {[string, Uint8Array][]} */ ([['floor', body],
        ['long', long]]))
    {
        const rva = decoded.functionRvas[decoded.nameOrdinals[decoded.names.indexOf(name)]];
        assert.equal(module.addressOf(name), BASE + rva);
        assert.deepEqual(module.bytes.subarray(rva, rva + bytes.length), bytes, `${name}'s body`);
        assert.equal(rva % 16, 0);
        assert.ok(rva >= decoded.directoryRva + decoded.directorySize,
            `${name} past the directory, so it is not read as a forwarder`);
        assert.ok(rva + bytes.length <= text.virtualAddress + text.virtualSize,
            `${name} in .text, read-only and executable`);
        assert.ok(rva + bytes.length <= data.virtualAddress, 'below every variable\'s page');
    }
    assert.ok(text.executable && !text.writable);
    assert.ok(module.dataRva % 0x1000 === 0 && module.dataRva === data.virtualAddress);
    assert.throws(()=>synthesiseModule({ name: 'K.dll', base: BASE, exports: [
        { name: 'f', code: body, data: body }] }), /both code and a variable/);
});

test('a jump out of a function that is code of its own lands where it was aimed', ()=>{
    // cmp eax, 1; jne +5 (to ret); jmp <a stub>; ret -- the displacement left
    // for the loader, which alone knows where the code is placed.
    const body = Uint8Array.of(0x83, 0xf8, 0x01, 0x75, 0x05, 0xe9, 0, 0, 0, 0, 0xc3);
    for (const target of [0x2000, BASE + 0x10000, 0xfffff000])
    {
        const module = synthesiseModule({
            name: 'MSVCRT.dll',
            base: BASE,
            exports: [{ name: 'exit', target: 0x3000 },
                { name: 'strtol', code: body, jumps: [{ at: 6, target }] }],
        });
        const address = /** @type {number} */ (module.addressOf('strtol'));
        const rva = address - BASE;
        const view = new DataView(module.bytes.buffer);
        assert.equal(address + 10 + view.getInt32(rva + 6, true) >>> 0, target,
            `the jump lands at 0x${target.toString(16)}`);
        assert.deepEqual([...module.bytes.subarray(rva, rva + 6)], [...body.subarray(0, 6)]);
        assert.equal(module.bytes[rva + 10], 0xc3, 'the rest of the body as it was');
    }
});

test('a variable may hold other exports\' addresses, and be exported part way in', ()=>{
    // A vtable: the class's locator in the word before it, the export's
    // address at its first slot, the slots the addresses of the functions.
    const module = synthesiseModule({
        name: 'MSVCRT.dll',
        base: BASE,
        exports: [
            { name: 'what', target: 0x2000 },
            { name: 'locator', data: new Uint8Array(20) },
            { name: 'vtable', data: new Uint8Array(12), entry: 4,
                pointers: [{ at: 0, to: 'locator' }, { at: 4, to: 'what' },
                    { at: 8, to: 'vtable' }] },
        ],
    });
    const decoded = decodeExports(module.bytes);
    const vtable = /** @type {number} */ (module.addressOf('vtable'));
    const rva = decoded.functionRvas[decoded.nameOrdinals[decoded.names.indexOf('vtable')]];
    assert.equal(vtable, BASE + rva, 'the directory and addressOf agree on the entry');
    const view = new DataView(module.bytes.buffer);
    assert.equal(view.getUint32(rva - 4, true), module.addressOf('locator'));
    assert.equal(view.getUint32(rva, true), module.addressOf('what'));
    assert.equal(view.getUint32(rva + 4, true), vtable, 'a pointer to an entry is to the entry');
    const table = synthesiseModule({
        name: 'MSVCRT.dll',
        base: BASE,
        exports: [{ name: 'table', data: new Uint8Array(12),
            pointers: [{ at: 0, to: 'table', offset: 8 }] }],
    });
    assert.equal(new DataView(table.bytes.buffer).getUint32(
        /** @type {number} */ (table.addressOf('table')) - BASE, true),
    /** @type {number} */ (table.addressOf('table')) + 8, 'a pointer into an export');
    assert.throws(()=>synthesiseModule({
        name: 'MSVCRT.dll',
        base: BASE,
        exports: [{ name: 'vtable', data: new Uint8Array(4), pointers: [{ at: 0, to: 'none' }] }],
    }), /points at "none"/);
});

test('a function\'s code may hold the address of a variable of its library', ()=>{
    // `mov eax, [seed]; ret`: the state a function keeps, on the variables' pages.
    const module = synthesiseModule({
        name: 'MSVCRT.dll',
        base: BASE,
        exports: [
            { name: 'draw', code: new Uint8Array([0xa1, 0, 0, 0, 0, 0xc3]),
                pointers: [{ at: 1, to: 'seed' }] },
            { name: 'seed', data: new Uint8Array(4) },
        ],
    });
    const draw = /** @type {number} */ (module.addressOf('draw'));
    const seed = /** @type {number} */ (module.addressOf('seed'));
    assert.ok(seed - BASE >= module.dataRva, 'the variable is on the writable pages');
    assert.equal(new DataView(module.bytes.buffer).getUint32(draw - BASE + 1, true), seed);
    assert.equal(module.bytes[draw - BASE + 5], 0xc3, 'and the rest of the code as it was');
});

test('a 64-bit module\'s variable holds another export\'s address whole, past 4 GiB too', ()=>{
    // A module placed at its file's base past 4 GiB, as a 64-bit DLL linked at
    // 0x180000000 asks: a table of quadword slots, the second into itself.
    const high = 0x1_8000_0000;
    const module = synthesiseModule({
        name: 'LIB64.dll',
        base: high,
        long: true,
        exports: [
            { name: 'what', target: 0x2000 },
            { name: 'table', data: new Uint8Array(24),
                pointers: [{ at: 0, to: 'what' }, { at: 8, to: 'table', offset: 16 }] },
        ],
    });
    const table = /** @type {number} */ (module.addressOf('table'));
    const view = new DataView(module.bytes.buffer);
    assert.equal(view.getBigUint64(table - high, true),
        BigInt(/** @type {number} */ (module.addressOf('what'))), 'the first slot whole');
    assert.equal(view.getBigUint64(table - high + 8, true), BigInt(table + 16),
        'a pointer into the export, whole');
    assert.equal(view.getBigUint64(table - high + 16, true), 0n, 'the bytes past them untouched');
    // Code holds an absolute disp32, sign-extended: a variable past 2 GiB is
    // out of its reach, which is said rather than written short.
    assert.throws(()=>synthesiseModule({
        name: 'LIB64.dll',
        base: high,
        long: true,
        exports: [
            { name: 'draw', code: new Uint8Array([0x8b, 0x04, 0x25, 0, 0, 0, 0, 0xc3]),
                pointers: [{ at: 3, to: 'seed' }] },
            { name: 'seed', data: new Uint8Array(4) },
        ],
    }), /disp32/);
});

test('a pointer from the image\'s base is four bytes at either width', ()=>{
    for (const [long, base] of /** @type {[boolean, number][]} */ ([[true, 0x1_8000_0000],
        [false, 0x38000000]]))
    {
        const module = synthesiseModule({ name: 'LIB.dll', base, long, exports: [
            { name: 'thrown', data: new Uint8Array(8).fill(0xff),
                pointers: [{ at: 0, to: 'type', offset: 2, image: true }] },
            { name: 'type', data: new Uint8Array(4) }] });
        const at = /** @type {number} */ (module.addressOf('thrown')) - base;
        const view = new DataView(module.bytes.buffer);
        assert.equal(view.getUint32(at, true),
            /** @type {number} */ (module.addressOf('type')) + 2 - base);
        assert.equal(view.getUint32(at + 4, true), 0xffffffff, 'the four after it untouched');
    }
});

test('a program is an executable whose entry calls one routine and exits with its answer', ()=>{
    const program = synthesiseProgram({ library: 'bottlify.dll', routine: 'msiexec' });
    const image = parsePe(program.bytes);
    assert.equal(image.library, false, 'an executable, not a library');
    assert.equal(image.imageBase, 0x400000);
    assert.equal(image.subsystem, 2, 'a windowed program, as the system\'s own are');
    assert.ok(image.stackReserve >= 0x10000);
    assert.equal(image.sizeOfImage, program.bytes.length, 'the file is its own mapping');
    assert.deepEqual(readImports(program.bytes, image).map(dll=>[dll.dll,
        dll.entries.map(entry=>entry.name)]),
    [['bottlify.dll', ['msiexec']], ['KERNEL32.dll', ['ExitProcess']]]);
    const [routine, exit] = readImports(program.bytes, image).map(dll=>dll.entries[0].iatRva);
    const iat = image.directories[12];
    assert.ok(routine >= iat.address && exit + 4 <= iat.address + iat.size,
        'both address tables lie in the range the IAT directory names');
    const text = image.sections.find(section=>section.name === '.text');
    const data = image.sections.find(section=>section.name === '.data');
    assert.ok(text?.executable && !text.writable, 'the code is read-only');
    assert.ok(data?.writable && !data.executable, 'and what the loader binds is not code');

    // call [routine]; push eax; call [ExitProcess]
    const entry = rvaToFileOffset(image, image.entryPointRva);
    const view = new DataView(program.bytes.buffer);
    assert.deepEqual([...program.bytes.subarray(entry, entry + 2)], [0xff, 0x15]);
    assert.equal(view.getUint32(entry + 2, true), image.imageBase + routine);
    assert.equal(program.bytes[entry + 6], 0x50);
    assert.deepEqual([...program.bytes.subarray(entry + 7, entry + 9)], [0xff, 0x15]);
    assert.equal(view.getUint32(entry + 9, true), image.imageBase + exit);
    assert.throws(()=>synthesiseProgram({ library: '', routine: 'x' }), /ASCII/);
});

test('a 64-bit program is a PE32+ executable whose entry calls its routine through its slots',
    ()=>{
        const program = synthesiseProgram({ library: 'bottlify.dll', routine: 'msiexec',
            long: true });
        const image = parsePe(program.bytes, { wide: true });
        assert.equal(image.bits, 64);
        assert.equal(image.library, false, 'an executable, not a library');
        assert.equal(image.subsystem, 2);
        assert.ok(image.stackReserve >= 0x10000);
        assert.deepEqual(readImports(program.bytes, image).map(dll=>[dll.dll,
            dll.entries.map(entry=>entry.name)]),
        [['bottlify.dll', ['msiexec']], ['KERNEL32.dll', ['ExitProcess']]]);
        const [routine, exit] = readImports(program.bytes, image).map(dll=>dll.entries[0].iatRva);
        const iat = image.directories[12];
        assert.ok(routine >= iat.address && exit + 8 <= iat.address + iat.size,
            'both address tables lie in the range the IAT directory names');

        // sub rsp, 0x28; call [rip+routine]; mov ecx, eax; call [rip+ExitProcess]
        const entry = rvaToFileOffset(image, image.entryPointRva);
        const view = new DataView(program.bytes.buffer);
        assert.deepEqual([...program.bytes.subarray(entry, entry + 6)],
            [0x48, 0x83, 0xec, 0x28, 0xff, 0x15]);
        assert.equal(image.entryPointRva + 10 + view.getInt32(entry + 6, true), routine);
        assert.deepEqual([...program.bytes.subarray(entry + 10, entry + 14)],
            [0x89, 0xc1, 0xff, 0x15]);
        assert.equal(image.entryPointRva + 18 + view.getInt32(entry + 14, true), exit);
    });

test('a module for a 64-bit process opens each trampoline with a no-op that is one there', ()=>{
    // `mov edi, edi` is a 32-bit move in long mode: it clears RDI's upper
    // half, and RDI is a register a callee keeps for its caller.
    const module = synthesiseModule({ name: 'KERNEL32.dll', base: BASE, long: true,
        exports: [{ name: 'ExitProcess', target: STUBS.ExitProcess }] });
    const rva = /** @type {number} */ (module.addressOf('ExitProcess')) - BASE;
    assert.deepEqual([...module.bytes.subarray(rva, rva + 3)], [0x66, 0x90, 0xe9],
        'xchg ax, ax, then the jump');
    const displacement = new DataView(module.bytes.buffer).getInt32(rva + 3, true);
    assert.equal(BASE + rva + 7 + displacement, STUBS.ExitProcess);
});

test('a file says where its image belongs: its ImageBase and the span of its sections', ()=>{
    // A 32-bit DLL and a 64-bit one: Windows loads either at the base it names
    // when that base is free, and a wrapper comparing the file with the module
    // it loaded reads the same field.
    for (const [bits, imageBase] of /** @type {[32 | 64, number][]} */ ([[32, 0x38000000],
        [64, 0x180000000]]))
    {
        const file = buildExe({ bits, dll: true, imageBase, imports: {}, code: ()=>[0xc3] });
        const place = imagePlacementOf(file);
        assert.ok(place, `${bits}-bit`);
        assert.equal(place.base, imageBase);
        const nt = new DataView(file.buffer, file.byteOffset).getUint32(0x3c, true);
        assert.equal(place.span,
            new DataView(file.buffer, file.byteOffset).getUint32(nt + 0x50, true),
            'SizeOfImage, the span the loader reserves');
        assert.deepEqual([...file.subarray(0, 2)], [0x4d, 0x5a]);
        assert.ok(installedHeaders(file, imageBase));
        // Linked for ASLR, it still names where it belongs: DYNAMIC_BASE allows
        // a relocation, it does not ask for one. Valve's client DLL carries it,
        // and a wrapper compares the file's ImageBase with the module's.
        const view = new DataView(file.buffer, file.byteOffset);
        view.setUint16(nt + 0x18 + 0x46, view.getUint16(nt + 0x18 + 0x46, true) | 0x40, true);
        assert.equal(parsePe(file, { wide: true }).dynamicBase, true,
            `${bits}-bit: the flag as the loader reads it`);
        const aslr = imagePlacementOf(file);
        assert.ok(aslr, `${bits}-bit, DYNAMIC_BASE: still a place`);
        assert.equal(aslr.base, imageBase);
    }
    assert.equal(imagePlacementOf(new Uint8Array(0x100)), null, 'not an image: no place');
});

test('planning a module with fixups reads no payload and checks fields before placement', ()=>{
    for (const long of [false, true])
    {
        const data = new Uint8Array(8192);
        const options = { name: 'planned.dll', base: BASE, long, exports: [
            { name: 'data', data, entry: 8, pointers: [{ at: 0, to: 'value' }] },
            { name: 'value', code: new Uint8Array(16), jumps: [{ at: 1, target: BASE }] },
        ] };
        const before = Uint8Array.prototype.set;
        let copies = 0;
        /** @param {ArrayLike<number>} source @param {number} [at] */
        Uint8Array.prototype.set = function(source, at){
            if (source === data)
            {
                copies++;
            }
            before.call(this, source, at);
        };
        try
        {
            synthesiseModule(options);
            assert.equal(copies, 1);
        }
        finally
        {
            Uint8Array.prototype.set = before;
        }
        assert.throws(()=>synthesiseModule({ ...options, exports: [
            { name: 'data', data, pointers: [{ at: data.length - 3, to: 'data' }] },
        ] }), RangeError);
        assert.throws(()=>synthesiseModule({ ...options, exports: [
            { name: 'value', code: new Uint8Array(8), jumps: [{ at: 0x20000, target: BASE }] },
        ] }), RangeError);
    }
});

test('AMD64 export jumps reach distant targets without clobbering the next slot', ()=>{
    const base = 0x138000000;
    const next = base + 0x1000 + 7;
    for (const target of [0x157660, next - 0x80000001, next - 0x80000000,
        next + 0x7fffffff, next + 0x80000000])
    {
        const module = synthesiseModule({ name: 'wide.dll', base, long: true,
            exports: [{ name: 'run', target }, { name: 'other', target: base }] });
        const view = new DataView(module.bytes.buffer);
        assert.equal(module.addressOf('run'), base + 0x1000);
        assert.equal(module.addressOf('other'), base + 0x1010);
        assert.deepEqual([...module.bytes.slice(0x1010, 0x1013)], [0x66, 0x90, 0xe9]);
        if (target - next === ((target - next) | 0))
        {
            assert.equal(view.getUint8(0x1002), 0xe9);
            assert.equal(next + view.getInt32(0x1003, true), target);
        }
        else
        {
            assert.deepEqual([...module.bytes.slice(0x1000, 0x1008)],
                [0x66, 0x90, 0xff, 0x25, 0, 0, 0, 0]);
            assert.equal(view.getBigUint64(0x1008, true), BigInt(target));
        }
    }
});

test('what a library has for FindResource is found in its image, and nothing else is', ()=>{
    const resources = [{ type: 5, id: 1020, bytes: Uint8Array.of(4, 5) },
        { type: 9, id: 3, bytes: Uint8Array.of(6) },
        { type: 5, id: 1006, bytes: Uint8Array.of(1, 2, 3) }];
    for (const long of [false, true])
    {
        const options = { name: 'some.dll', base: 0x10000000, long,
            exports: [{ name: 'Works', target: 0x20000000 },
                { name: 'variable', data: Uint8Array.of(7, 7) }] };
        const { bytes, addressOf } = synthesiseModule({ ...options, resources });
        const image = parsePe(bytes, { wide: true });
        for (const { type, id, bytes: own } of resources)
        {
            const found = /** @type {any} */ (findResource(bytes, image, type, id));
            assert.deepEqual([...bytes.subarray(found.rva, found.rva + found.size)], [...own]);
        }
        assert.equal(findResource(bytes, image, 5, 1007), null);
        assert.equal(findResource(bytes, image, 6, 1006), null);
        const variable = /** @type {number} */ (addressOf('variable')) - options.base;
        assert.deepEqual([...bytes.subarray(variable, variable + 2)], [7, 7]);

        const without = synthesiseModule(options).bytes;
        assert.equal(findResource(without, parsePe(without, { wide: true }), 5, 1006), null);
    }
});

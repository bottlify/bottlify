/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createMemory, framesBytes, mapFrame, openFrames, openQuiet, placeOf,
    quietBytes, RoomRefused } from '@bottlify/cellar';
import { createSharedViews } from './shared-views.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { longCall } from '../common/long-call.fixture.js';
import { guestOver, recordingGuest, splitGuestOver, testAtWidths } from '../common/guest.fixture.js';
import { createMappingFunctions, imageRefusal, imageSections } from './mapping.js';
import { writeImageInformation } from './section-information.js';
import { mapImage } from '../../loader/internal/image.js';
import { imageKind } from '../../loader/internal/pe.js';
import { imageWriteCopy, protectionWithin, sectionRights, viewProtection }
    from './view-rights.js';
import { createNamedObjects } from './named-objects.js';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { readIntoBy, writeAt } from './vfs.js';
import { buildExe } from '../../../../../../tools/fixtures/make-pe.mjs';
import { argBytesOf } from '../../../system/signature.js';
import { Walked } from '../../../system/walked.js';
import { liesIn } from '../../../system/buffer-now.js';

const testRun = await createMemory({ memory: { hot: 16 << 20 } });

const INVALID_HANDLE_VALUE = 0xffffffff;
const PAGE_READWRITE = 0x04;
const PAGE_READONLY = 0x02;
const FILE_MAP_COPY = 0x0001;
const FILE_MAP_WRITE = 0x0002;
const FILE_MAP_READ = 0x0004;

/**
 * @param {Record<number, string>} [names] What each name pointer spells, for
 *   the tests that are about named mappings. Every other test passes nothing
 *   and every pointer reads as the empty name, which is no name at all.
 */
/** A volume whose files are the program's own and all here. @type {any} */
const hereAlready = {
    placeOf: ()=>null,
    placeNow: ()=>null,
    /** @param {(files: any) => any} action */
    whenHere(action){
        return action({ readInto: this.readInto.bind(this),
            write: (/** @type {any} */ node, /** @type {number} */ offset,
                /** @type {Uint8Array} */ data)=>writeAt(this, node, offset, data),
            makeRoom: ()=>false, sayFull: ()=>{} });
    },
};

/** @param {Record<number, string>} [names] @param {Record<string, any>} [extra] */
function setup(names = {}, extra = {}){
    const { files: given, granted, ...others } = extra;
    const bytes = new Uint8Array(0x100000);
    /** Where a view was placed by address, so a second one there is refused. */
    const placed = new Set();
    /** Holds taken on the file and not given back. */
    let holds = 0;
    /** @type {Map<number, { type: string, object: any }>} */
    const table = new Map();
    let nextHandle = 4;
    let nextAddress = 0x1000;
    /** @type {number[]} */
    const errors = [];
    /** @type {[any, number][]} */
    const errorsFor = [];
    /** The one file a mapping can be made of, as a byte array. */
    /** @type {{ data: Uint8Array, arrives?: Promise<boolean> }} */
    const file = { data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) };

    /** @type {string[]} */
    const said = [];
    // A name the test hands reads as its text, in either width.
    const memory = recordingGuest({ names });
    memory.use(bytes);
    const fns = createMappingFunctions({
        run: testRun,
        divergence: (api, detail)=>said.push(`${api}: ${detail}`),
        guest: memory.guest,
        namedObjects: createNamedObjects(),
        setLastError: code=>{
            errors.push(code);
        },
        allocate: (size, { alignment = 8 } = {})=>{
            const address = Math.ceil(nextAddress / alignment) * alignment;
            nextAddress = address + size + 16;
            return address;
        },
        allocateAt: (address, size)=>{
            if (placed.has(address) || address + size > bytes.length)
            {
                return false;
            }
            placed.add(address);
            return true;
        },
        mapFile: ()=>false, back: ()=>true, own: ()=>{},
        release: address=>void placed.delete(address),
        zero: (address, length)=>void bytes.fill(0, address, address + length),
        handles: {
            open: (type, object, access = null)=>{
                const handle = nextHandle;
                nextHandle += 4;
                table.set(handle, { type, object });
                granted?.(handle, access);
                return handle;
            },
            resolve: (handle, type)=>{
                const entry = table.get(handle);
                if (!entry || (type && entry.type !== type))
                {
                    throw new Error('bad handle');
                }
                return entry.object;
            },
            close: handle=>table.delete(handle),
        },
        currentThread: ()=>'the-caller',
        /** @param {any} thread @param {number} code */
        setLastErrorFor: (thread, code)=>{
            errorsFor.push([thread, code]);
        },
        files: {
            ...hereAlready,
            /**
             * Through `read` as it is when called: a test may put another in its place.
             *
             * @param {any} node @param {number} offset @param {number} length
             * @param {(bytes: Uint8Array, at: number) => void} put
             * @returns {number | Promise<number>}
             */
            readInto(node, offset, length, put){
                return readIntoBy(this.read)(node, offset, length, put);
            },
            /** @type {(node: any, offset: number, length: number) => Uint8Array | Promise<Uint8Array>} */
            read: (node, offset, length)=>{
                const block = node.data.slice(offset, offset + length);
                if (node.arrives)
                {
                    return node.arrives.then((/** @type {boolean} */ ok)=>{
                        if (!ok)
                        {
                            throw new Error('the block did not arrive');
                        }
                        return block;
                    });
                }
                return block;
            },
            write: (node, offset, data)=>{
                node.data.set(data, offset);
                return data.length;
            },
            /** @param {any} node */
            size: node=>node.data.length,
            retain: ()=>{
                holds++;
            },
            close: ()=>{
                holds--;
            },
        },
        ...others, ...given ? { files: { ...hereAlready, ...given } } : {},
    });

    const fileHandle = nextHandle;
    nextHandle += 4;
    // Shaped as kernel32 keeps an open file: the volume's node is a field of
    // the record a handle resolves to, not the record itself.
    table.set(fileHandle, { type: 'file', object: { node: file, position: 0 } });
    return { fns, bytes, errors, errorsFor, file, fileHandle, said, table,
        /** How many holds on the file are taken and not given back. */
        held: ()=>holds };
}

/** @param {Uint8Array} bytes @param {number} at */
const dword = (bytes, at)=>
    (bytes[at] | bytes[at + 1] << 8 | bytes[at + 2] << 16 | bytes[at + 3] << 24) >>> 0;

test('a view starts on an allocation granule, as every view on Windows does', ()=>{
    // A program that maps a file a window at a time unmaps at the granule it
    // works out from the view's address; one mid-granule had it unmap
    // nothing and stop reading.
    const { fns } = setup();
    const mapping = fns.CreateFileMappingA.handler([INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0,
        0x100, 0]);
    const first = fns.MapViewOfFile.handler([mapping, FILE_MAP_WRITE, 0, 0, 0x100]);
    const second = fns.MapViewOfFile.handler([mapping, FILE_MAP_WRITE, 0, 0, 0x100]);
    assert.deepEqual([first % 0x10000, second % 0x10000], [0, 0]);
    assert.notEqual(first, second);
    assert.equal(fns.UnmapViewOfFile.handler([second]), 1);
});

test('a directory opened for its handle has no bytes to map', ()=>{
    const { fns, errors, table } = setup();
    table.set(0x7000, { type: 'file',
        object: { path: 'C:\\GAME', node: null, directory: true, position: 0 } });
    assert.equal(fns.CreateFileMappingA.handler([0x7000, 0, PAGE_READWRITE, 0, 0x100, 0]), 0);
    assert.equal(errors.at(-1), 5, 'ERROR_ACCESS_DENIED');
});

test('a view of a file starts as that file, and is written back when unmapped', ()=>{
    // The whole point of the copy: a read through the view sees the file, and a
    // write through it reaches the file. Skipping the write-back is a save that
    // a program believes it made and that is not there afterwards.
    const { fns, bytes, file, fileHandle } = setup();
    const mapping = fns.CreateFileMappingA.handler([fileHandle, 0, PAGE_READWRITE, 0, 8, 0]);
    const view = fns.MapViewOfFile.handler([mapping, FILE_MAP_WRITE, 0, 0, 8]);

    assert.deepEqual([...bytes.slice(view, view + 8)], [1, 2, 3, 4, 5, 6, 7, 8]);

    bytes[view + 2] = 0x99;
    assert.equal(fns.UnmapViewOfFile.handler([view]), 1);
    assert.equal(file.data[2], 0x99);
});

test('a flushed view reaches its file at once, from the address flushed on, and stays', ()=>{
    // What a program that keeps a file mapped -- a launcher's registry of
    // what it has installed -- relies on to have its writes in the file while
    // it goes on working through the view.
    const { fns, bytes, file, fileHandle, errors } = setup();
    const mapping = fns.CreateFileMappingA.handler([fileHandle, 0, PAGE_READWRITE, 0, 8, 0]);
    const view = fns.MapViewOfFile.handler([mapping, FILE_MAP_WRITE, 0, 0, 8]);
    bytes[view + 1] = 0x11;
    bytes[view + 5] = 0x55;
    bytes[view + 6] = 0x66;

    assert.equal(argBytesOf(fns.FlushViewOfFile), 8);
    assert.equal(fns.FlushViewOfFile.handler([view + 4, 2]), 1);
    assert.deepEqual([...file.data], [1, 2, 3, 4, 5, 0x55, 7, 8],
        'the two bytes from the address flushed');
    assert.equal(fns.FlushViewOfFile.handler([view + 1, 0]), 1);
    assert.deepEqual([...file.data], [1, 0x11, 3, 4, 5, 0x55, 0x66, 8],
        'and with no count, the rest of the view');
    bytes[view] = 0x99;
    assert.equal(fns.UnmapViewOfFile.handler([view]), 1, 'the view was still there');
    assert.equal(file.data[0], 0x99);

    assert.equal(fns.FlushViewOfFile.handler([view, 0]), 0, 'unmapped, there is nothing to flush');
    assert.equal(errors.at(-1), 87);
});

test('a section larger than a file can be is refused, whatever may be written', ()=>{
    // Wine's kernel32 file.c, test_MapFile: 0x8000000_00010000 bytes over an empty file.
    const { fns, errors, file, fileHandle } = setup();
    file.data = new Uint8Array(0);
    for (const [high, low] of [[0x8000000, 0x10000], [0x1000, 0], [0xfff, 0xffff0001],
        [0xffffffff, 0xffffffff]])
    {
        errors.length = 0;
        assert.equal(fns.CreateFileMappingA.handler([fileHandle, 0, PAGE_READWRITE, high, low, 0]),
            0, `${high.toString(16)}:${low.toString(16)}`);
        assert.deepEqual(errors, [8], 'ERROR_NOT_ENOUGH_MEMORY, of STATUS_SECTION_TOO_BIG');
    }
    assert.notEqual(fns.CreateFileMappingA.handler(
        [fileHandle, 0, PAGE_READWRITE, 0xfff, 0xffff0000, 0]), 0, 'as large as one can be');
});

test('a section whose file cannot be made as large is refused: the disk is full', async()=>{
    const full = ()=>Object.assign(new Error('full'), { code: 'DISK_FULL' });
    for (const grow of [()=>{
        throw full();
    }, ()=>Promise.reject(full())])
    {
        const { fns, errors, errorsFor, table, fileHandle } = setup({}, { files: { grow } });
        const before = table.size;
        assert.equal(await fns.CreateFileMappingA.handler(
            [fileHandle, 0, PAGE_READWRITE, 0, 0x10000, 0]), 0);
        assert.equal(errorsFor.at(-1)?.[1] ?? errors.at(-1), 112, 'ERROR_DISK_FULL');
        assert.equal(table.size, before, 'no handle');
    }
});

test('a section whose file\'s blocks cannot be fetched is refused, the loss said', async()=>{
    // As SetEndOfFile answers the same failure.
    /** @type {any[][]} */
    const said = [];
    const { fns, errors, errorsFor, table, fileHandle } = setup({}, {
        divergence: (/** @type {any[]} */ ...what)=>said.push(what),
        files: { grow: ()=>Promise.reject(new Error('no network')) } });
    const before = table.size;
    assert.equal(await fns.CreateFileMappingA.handler(
        [fileHandle, 0, PAGE_READWRITE, 0, 0x10000, 0]), 0);
    assert.equal(errorsFor.at(-1)?.[1] ?? errors.at(-1), 1117, 'ERROR_IO_DEVICE');
    assert.equal(table.size, before, 'no handle');
    assert.deepEqual(said.map(([api, , kind])=>[api, kind]), [['NtCreateSection', 'loss']]);
});

test('an image section asks its file for the page\'s rights; PAGE_EXECUTE is refused', ()=>{
    // A handle opened for FILE_EXECUTE alone, as a loader may open a library.
    const { fns, file, fileHandle } = setup({}, { handleAccess: ()=>0x1000a0 });
    file.data = imageAt(0x79720000);
    const create = (/** @type {number} */ page)=>Number(
        fns.CreateFileMappingW.natives.NtCreateSection.handler(
            [0x300, 0xf001f, 0, 0, page, SEC_IMAGE, fileHandle])) >>> 0;
    assert.equal(create(0x10), 0xc0000045, 'STATUS_INVALID_PAGE_PROTECTION');
    assert.equal(create(0x20), 0xc0000022, 'to be read as well');
});

test('a section\'s handle is granted what it was made or opened for, and no view asks more', ()=>{
    // Wine's security.c test_filemap_security, and virtual.c test_CreateFileMapping.
    /** @type {Map<number, number | null>} */
    const rights = new Map();
    const { fns, errors, fileHandle } = setup({ 0x500: 'shared' }, {
        handleAccess: (/** @type {number} */ handle)=>rights.get(handle) ?? null,
        granted: (/** @type {number} */ handle, /** @type {number | null} */ access)=>
            rights.set(handle, access) });
    const NOBODY = 0xffffffff;
    for (const [page, granted] of [[0x02, 0xf0005], [0x04, 0xf0007], [0x08, 0xf0005],
        [0x20, 0xf000d], [0x40, 0xf000f]])
    {
        const made = Number(fns.CreateFileMappingA.handler([fileHandle, 0, page, 0, 8, 0]));
        assert.notEqual(made, 0);
        assert.equal(rights.get(made), granted, `page ${page}`);
    }
    fns.CreateFileMappingA.handler([NOBODY, 0, PAGE_READWRITE, 0, 0x1000, 0x500]);
    const open = (/** @type {number} */ access)=>
        fns.OpenFileMappingA.handler([access, 0, 0x500]);
    for (const [asked, granted] of [[0x80000000, 0x20005], [0x40000000, 0x20002],
        [0x20000000, 0x20008], [0x10000000, null], [6, 6], [2, 2], [5, 5], [1, 4]])
    {
        assert.equal(rights.get(open(Number(asked))), granted, `asked ${asked}`);
    }
    assert.equal(open(0), 0, 'for nothing');
    assert.equal(errors.at(-1), 5);

    const query = (/** @type {number} */ handle)=>
        Number(fns.CreateFileMappingW.natives.NtQuerySection.handler(
            [handle, 0, 0x300, 0x40, 0])) >>> 0;
    const [reads, writes] = [open(FILE_MAP_READ), open(FILE_MAP_WRITE)];
    for (const [handle, may, not] of [[reads, FILE_MAP_READ, FILE_MAP_WRITE],
        [writes, FILE_MAP_WRITE, FILE_MAP_READ]])
    {
        assert.notEqual(fns.MapViewOfFile.handler([handle, may, 0, 0, 0]), 0);
        assert.equal(fns.MapViewOfFile.handler([handle, not, 0, 0, 0]), 0);
        assert.equal(errors.at(-1), 5, 'ERROR_ACCESS_DENIED');
        assert.equal(query(handle), 0xc0000022, 'opened without SECTION_QUERY');
    }
    assert.equal(query(open(FILE_MAP_READ | 1)), 0);
});

test('a view asks its handle for what its protection needs, by either call', ()=>{
    // MapViewOfFile makes a protection of its access (viewProtection) and NtMapViewOfSection is
    // given one: to write asks SECTION_MAP_WRITE alone, anything else SECTION_MAP_READ, to
    // execute SECTION_MAP_EXECUTE beside, for which FILE_MAP_EXECUTE serves (winnt.h's
    // SECTION_MAP_EXECUTE_EXPLICIT, "all access rights except" it in FILE_MAP_ALL_ACCESS).
    /** @type {Map<number, number | null>} */
    const rights = new Map();
    const { fns, errors, bytes } = setup({ 0x500: 'shared' }, {
        handleAccess: (/** @type {number} */ handle)=>rights.get(handle) ?? null,
        granted: (/** @type {number} */ handle, /** @type {number | null} */ access)=>
            rights.set(handle, access) });
    const at = new DataView(bytes.buffer);
    fns.CreateFileMappingA.handler([0xffffffff, 0, 0x40, 0, 0x1000, 0x500]);
    const { NtMapViewOfSection } = fns.CreateFileMappingW.natives;
    /** The accesses a view may ask, with the page protection each one is. */
    const VIEWS = /** @type {const} */ ([[0, 0x01], [1, 0x08], [2, 0x04], [4, 0x02], [6, 0x04],
        [0xf001f, 0x04], [0x21, 0x80], [0x22, 0x40], [0x24, 0x20], [0x26, 0x40]]);
    for (const [opened, may] of /** @type {[number, string][]} */ ([
        [2, 'write, read or write, all'], [4, 'none, copy, read'],
        [6, 'none, copy, write, read, read or write, all'],
        [0x24, 'none, copy, read, copy and run, read and run'],
        [0x0c, 'none, copy, read, copy and run, read and run'],
        [0x22, 'write, read or write, all, write and run, read, write and run'],
        [0xf001f, 'every one'], [0x10000000, 'every one']]))
    {
        const NAMES = ['none', 'copy', 'write', 'read', 'read or write', 'all', 'copy and run',
            'write and run', 'read and run', 'read, write and run'];
        const handle = fns.OpenFileMappingA.handler([opened, 0, 0x500]);
        assert.notEqual(handle, 0, `opened for ${opened}`);
        const mapped = VIEWS.map(([access])=>{
            errors.length = 0;
            const view = fns.MapViewOfFile.handler([handle, access, 0, 0, 0]);
            assert.ok(view !== 0 || errors.at(-1) === 5, 'ERROR_ACCESS_DENIED');
            return view !== 0;
        });
        assert.equal(mapped.every(Boolean) ? 'every one'
            : NAMES.filter((_, k)=>mapped[k]).join(', '), may, `opened for ${opened}`);
        const native = VIEWS.map(([, page])=>{
            at.setUint32(0x300, 0, true);
            at.setUint32(0x310, 0, true);
            const status = Number(NtMapViewOfSection.handler([handle, 0xffffffff, 0x300, 0, 0, 0,
                0x310, 1, 0, page])) >>> 0;
            assert.ok(status === 0 || status === 0xc0000022, 'STATUS_ACCESS_DENIED');
            return status === 0;
        });
        assert.deepEqual(native, mapped, `opened for ${opened}, by NtMapViewOfSection`);
    }
});

// Microsoft's MapViewOfFile page: the offset is a multiple of the allocation granularity, and
// every byte lies within the section. What a refusal answers is Wine's tests' to say:
// ntdll:virtual maps at offset 1 (STATUS_MAPPED_ALIGNMENT), kernel32:virtual a view one byte
// longer than its section (STATUS_INVALID_VIEW_SIZE), and ntdll:error has both as Win32 errors.
test('a view starts on a granule of its file and ends within it', ()=>{
    const { fns, bytes, errors, file, fileHandle } = setup();
    file.data = new Uint8Array(0x20010);
    const mapping = fns.CreateFileMappingA.handler([fileHandle, 0, PAGE_READWRITE, 0, 0, 0]);
    const map = (/** @type {number[]} */ ...at)=>{
        errors.length = 0;
        const view = fns.MapViewOfFile.handler([mapping, FILE_MAP_READ, ...at]);
        return view === 0 ? errors.at(-1) : 'mapped';
    };
    assert.equal(map(0, 0x10000, 0x10010), 'mapped', 'to the last byte');
    assert.equal(map(0, 0x20000, 0), 'mapped', 'the rest of it');
    assert.equal(map(0, 0x1000, 0x1000), 1132, 'ERROR_MAPPED_ALIGNMENT');
    assert.equal(map(0, 0x10000, 0x10011), 5, 'a byte past: ERROR_ACCESS_DENIED');
    assert.equal(map(0, 0x30000, 0), 5, 'nothing there');
    assert.equal(map(1, 0, 0x1000), 5, 'past 4 GiB, and the file is not');
    // The native call says the same in its own words, and maps nothing.
    const { NtMapViewOfSection } = fns.CreateFileMappingW.natives;
    const native = (/** @type {number} */ offset, /** @type {number} */ size)=>{
        const at = new DataView(bytes.buffer);
        at.setUint32(0x100, 0, true);
        at.setUint32(0x108, offset, true);
        at.setUint32(0x10c, 0, true);
        at.setUint32(0x110, size, true);
        return Number(NtMapViewOfSection.handler([mapping, 0xffffffff, 0x100, 0, 0, 0x108,
            0x110, 2, 0, PAGE_READONLY])) >>> 0;
    };
    assert.equal(native(0x1000, 0x1000), 0xc0000220, 'STATUS_MAPPED_ALIGNMENT');
    assert.equal(native(0x10000, 0x10011), 0xc000001f, 'STATUS_INVALID_VIEW_SIZE');
    assert.equal(native(0x10000, 0x10010), 0);
});

testAtWidths('the native section calls read and write handles, addresses and sizes at the'
    + ' pointer\'s width', width=>{
    const memory = recordingGuest({ pointerSize: width,
        names: { 0x900: 'Local\\Survey' } });
    const output = new Uint8Array(0x100000);
    memory.use(output);
    const { fns, fileHandle } = setup({}, { guest: memory.guest, pointerSize: width });
    const { NtCreateSection, NtMapViewOfSection, NtOpenSection } = fns.CreateFileMappingW.natives;
    const at = new DataView(output.buffer);
    const wide = width === 8;
    /** @param {number} where */
    const word = where=>(wide ? at.getBigUint64(where, true) : BigInt(at.getUint32(where, true)));
    const [HANDLE, BASE, SIZE] = [0x200, 0x220, 0x240];
    // Past a field of the narrow width, what a 32-bit program keeps there stays.
    output.fill(0xcc, HANDLE, HANDLE + 0x60);
    assert.equal(NtCreateSection.handler(
        [HANDLE, 0, 0, 0, PAGE_READONLY, SEC_COMMIT, fileHandle]), 0);
    const section = Number(word(HANDLE));
    /** @param {number} size @param {number} high  the dword past a size's low one */
    const map = (size, high)=>{
        output.fill(0xcc, BASE, SIZE + 0x20);
        output.fill(0, BASE, BASE + width);
        at.setUint32(SIZE, size, true);
        at.setUint32(SIZE + 4, high, true);
        return Number(NtMapViewOfSection.handler([section, CURRENT_PROCESS, BASE, 0, 0, 0, SIZE,
            1, 0, PAGE_READONLY])) >>> 0;
    };
    // 4 GiB and 6 bytes of an 8-byte file: only a 32-bit program's next dword may hold the 1.
    assert.equal(map(6, 1), wide ? 0xc000001f : 0, 'the size is a SIZE_T');
    assert.equal(map(6, 0), 0);
    const view = Number(word(BASE));
    assert.deepEqual([...output.slice(view, view + 6)], [1, 2, 3, 4, 5, 6]);
    assert.equal(word(SIZE), 0x1000n, 'and written back as one');
    assert.deepEqual([output[HANDLE + width], output[BASE + width]], [0xcc, 0xcc],
        'nothing past them');

    // OBJECT_ATTRIBUTES and its UNICODE_STRING, laid out at the width too.
    assert.notEqual(fns.CreateFileMappingA.handler(
        [INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, 0x1000, 0x900]), 0);
    const [OBJECT, NAME, TEXT] = [0x400, 0x440, 0x460];
    const path = '\\BaseNamedObjects\\Survey';
    output.set(new Uint8Array(Buffer.from(path, 'utf16le')), TEXT);
    at.setUint16(NAME, path.length * 2, true);
    at.setUint16(NAME + 2, path.length * 2, true);
    at.setUint32(NAME + width, TEXT, true);
    at.setUint32(OBJECT, 6 * width, true);
    at.setUint32(OBJECT + 2 * width, NAME, true);
    output.fill(0xcc, HANDLE, HANDLE + 0x10);
    assert.equal(NtOpenSection.handler([HANDLE, 4, OBJECT]), 0);
    assert.ok(word(HANDLE) !== 0n && word(HANDLE) < 0x10000n, 'a handle, whole');
});

test('MapViewOfFileEx puts a view where it is asked, on a granule, unless that is taken', ()=>{
    // A heap library's shared pool and a debugging library's image maps ask
    // for an address; a null one is anywhere, as MapViewOfFile.
    const { fns, bytes, fileHandle, errors } = setup();
    const mapping = fns.CreateFileMappingA.handler([fileHandle, 0, PAGE_READWRITE, 0, 8, 0]);
    assert.equal(argBytesOf(fns.MapViewOfFileEx), 24);

    assert.equal(fns.MapViewOfFileEx.handler([mapping, FILE_MAP_WRITE, 0, 0, 8, 0x20000]), 0x20000);
    assert.deepEqual([...bytes.slice(0x20000, 0x20008)], [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(fns.MapViewOfFileEx.handler([mapping, FILE_MAP_WRITE, 0, 0, 8, 0x20000]), 0,
        'the range is taken');
    assert.equal(errors.at(-1), 487, 'ERROR_INVALID_ADDRESS');
    assert.equal(fns.MapViewOfFileEx.handler([mapping, FILE_MAP_WRITE, 0, 0, 8, 0x10100]), 0,
        'not on a granule');
    assert.equal(errors.at(-1), 1132, 'ERROR_MAPPED_ALIGNMENT');
    const anywhere = fns.MapViewOfFileEx.handler([mapping, FILE_MAP_WRITE, 0, 0, 8, 0]);
    assert.ok(anywhere !== 0 && anywhere !== 0x20000, 'a null address is anywhere');
    assert.equal(fns.UnmapViewOfFile.handler([0x20000]), 1, 'a view like any other');
});

test('a read-only view is not written back', ()=>{
    const { fns, bytes, file, fileHandle } = setup();
    const mapping = fns.CreateFileMappingA.handler([fileHandle, 0, PAGE_READONLY, 0, 8, 0]);
    const view = fns.MapViewOfFile.handler([mapping, FILE_MAP_READ, 0, 0, 8]);

    bytes[view] = 0x77;
    fns.UnmapViewOfFile.handler([view]);
    assert.equal(file.data[0], 1, 'the file kept what it had');
});

test('a view asks no more of its section than the section\'s protection allows', ()=>{
    // Wine's kernel32:virtual (test_mapping): writing needs a read-write
    // section, executing an executable one, and anything else reads; a view
    // past that is ERROR_ACCESS_DENIED. Its pages start with the protection
    // its access names, and VirtualProtect gives them one within the
    // section's (heap.js).
    assert.deepEqual([0x02, 0x04, 0x08, 0x20, 0x40, 0x80].map(sectionRights),
        [0x05, 0x07, 0x05, 0x2d, 0x2f, 0x2d]);
    assert.equal(sectionRights(0x01), 0, 'PAGE_NOACCESS allows nothing');
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 0x20, 0x21, 0x22, 0x24].map(viewProtection),
        [0x01, 0x08, 0x04, 0x04, 0x02, 0x02, 0x04, 0x01, 0x80, 0x40, 0x20]);
    // A page takes no access its view's protection lacks: a read-only view's
    // pages read or copy; an image's (PAGE_EXECUTE_WRITECOPY) take any, its
    // writable ones as their copy-on-write forms.
    const pages = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80];
    assert.deepEqual(pages.filter(page=>protectionWithin(0x02, page)), [0x01, 0x02, 0x08]);
    assert.deepEqual(pages.filter(page=>protectionWithin(0x01, page)), [0x01]);
    assert.deepEqual(pages.map(imageWriteCopy),
        [0x01, 0x02, 0x08, 0x08, 0x10, 0x20, 0x80, 0x80]);
    assert.ok(pages.map(imageWriteCopy).every(page=>protectionWithin(0x80, page)));

    const { fns, errors, fileHandle } = setup();
    const readOnly = fns.CreateFileMappingA.handler([fileHandle, 0, 0x02, 0, 8, 0]);
    assert.equal(fns.MapViewOfFile.handler([readOnly, FILE_MAP_WRITE, 0, 0, 8]), 0);
    assert.equal(errors.at(-1), 5, 'ERROR_ACCESS_DENIED');
    assert.equal(fns.MapViewOfFile.handler([readOnly, 0x20 | 4, 0, 0, 8]), 0, 'not executable');
    assert.notEqual(fns.MapViewOfFile.handler([readOnly, 0, 0, 0, 8]), 0, 'nothing asked reads');
    assert.notEqual(fns.MapViewOfFile.handler([readOnly, FILE_MAP_COPY, 0, 0, 8]), 0);
    for (const refused of [0x01, 0x10, 0])
    {
        assert.equal(fns.CreateFileMappingA.handler([fileHandle, 0, refused, 0, 8, 0]), 0);
        assert.equal(errors.at(-1), 87, `ERROR_INVALID_PARAMETER for 0x${refused.toString(16)}`);
    }
});

test('a copy-on-write view is written in memory and never reaches its file', ()=>{
    // PAGE_WRITECOPY and PAGE_EXECUTE_WRITECOPY give the process its own copy
    // of each page it writes; the file, which may be open for reading alone,
    // keeps what it had through the unmap and any flush.
    for (const page of [0x08, 0x80])
    {
        const { fns, bytes, file, fileHandle } = setup();
        const mapping = fns.CreateFileMappingA.handler([fileHandle, 0, page, 0, 8, 0]);
        assert.equal(fns.MapViewOfFile.handler([mapping, FILE_MAP_WRITE, 0, 0, 8]), 0,
            'a copy-on-write section is never written through');
        const view = fns.MapViewOfFile.handler([mapping, FILE_MAP_COPY, 0, 0, 8]);
        assert.notEqual(view, 0);
        bytes[view] = 0x77;
        assert.equal(fns.FlushViewOfFile.handler([view, 0]), 1);
        assert.equal(fns.UnmapViewOfFile.handler([view]), 1);
        assert.equal(file.data[0], 1, `the file kept what it had (0x${page.toString(16)})`);
    }
});

test('a mapping of a file with no size given is as large as the file', ()=>{
    // The usual way a program maps a file whole: neither the mapping nor the
    // view names a size, and both mean "all of it".
    const { fns, bytes, file, fileHandle } = setup();
    const mapping = fns.CreateFileMappingA.handler([fileHandle, 0, PAGE_READONLY, 0, 0, 0]);
    assert.notEqual(mapping, 0);
    const view = fns.MapViewOfFile.handler([mapping, FILE_MAP_READ, 0, 0, 0]);
    assert.notEqual(view, 0);
    assert.deepEqual([...bytes.slice(view, view + file.data.length)], [...file.data]);
    assert.equal(fns.UnmapViewOfFile.handler([view]), 1);

    file.data = new Uint8Array(0);
    assert.equal(fns.CreateFileMappingA.handler([fileHandle, 0, PAGE_READONLY, 0, 0, 0]), 0,
        'an empty file cannot be mapped');
});

test('a mapping with no file must be told its size', ()=>{
    // There is nothing else to derive one from, and a zero-length view would be
    // a pointer into nothing that a caller goes on to write through.
    const { fns } = setup();
    assert.equal(
        fns.CreateFileMappingA.handler([INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, 0, 0]),
        0);
    assert.notEqual(
        fns.CreateFileMappingA.handler([INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, 64, 0]),
        0);
});

test('a second CreateFileMapping by the same name finds the first, wide or ansi', ()=>{
    const ERROR_ALREADY_EXISTS = 183;
    const NAME = 0x900;
    const { fns, errors, fileHandle } = setup({ [NAME]: 'MyShmem' });

    const first = fns.CreateFileMappingA.handler([fileHandle, 0, PAGE_READWRITE, 0, 8, NAME]);
    assert.notEqual(first, 0);
    assert.equal(errors.at(-1), 0, 'a fresh create is not an error');

    const second = fns.CreateFileMappingW.handler(
        [INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, 4, NAME]);
    assert.equal(errors.at(-1), ERROR_ALREADY_EXISTS,
        'the size and file of the second create are ignored -- the name found the first');

    const firstView = fns.MapViewOfFile.handler([first, FILE_MAP_WRITE, 0, 0, 8]);
    const secondView = fns.MapViewOfFile.handler([second, FILE_MAP_WRITE, 0, 0, 8]);
    assert.notEqual(firstView, 0);
    assert.notEqual(secondView, 0,
        'the second handle names a real mapping, not an anonymous fallback');
});

test('CreateFileMappingA argBytes accounts for the name', ()=>{
    const { fns } = setup();
    assert.equal(argBytesOf(fns.CreateFileMappingA), 24);
    assert.equal(argBytesOf(fns.CreateFileMappingW), 24);
});

test('unmapping an address nobody was given fails', ()=>{
    const { fns, errors } = setup();
    assert.equal(fns.UnmapViewOfFile.handler([0x1234]), 0);
    assert.equal(errors.at(-1), 487, 'ERROR_INVALID_ADDRESS (Wine\'s virtual.c)');
});

test('a view of a file whose bytes are not here yet is answered when they are', async()=>{
    // A volume backed by a bundle answers a read with a promise while the
    // block is still arriving. A program that maps an archive it has just
    // opened used to be told it had run out of memory; it is parked instead,
    // as a read parks it, and gets its view once the bytes are there.
    const { fns, bytes, file, fileHandle, errors } = setup();
    /** @type {(ok: boolean) => void} */
    let arrive = ()=>{};
    file.arrives = new Promise(resolve=>{
        arrive = resolve;
    });
    const mapping = fns.CreateFileMappingA.handler([fileHandle, 0, PAGE_READWRITE, 0, 8, 0]);
    const answer = fns.MapViewOfFile.handler([mapping, FILE_MAP_READ, 0, 0, 8]);
    assert.equal(typeof answer.then, 'function', 'the caller is parked on the bytes');
    arrive(true);
    const view = await answer;
    assert.notEqual(view, 0);
    assert.deepEqual([...bytes.slice(view, view + 8)], [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(errors, [0],
        'the create cleared the last error; nothing after it went wrong');
    assert.equal(fns.UnmapViewOfFile.handler([view]), 1);
});

test('a view whose bytes never arrive fails on the caller, not on whoever runs then', async()=>{
    const { fns, file, fileHandle, errorsFor } = setup();
    file.arrives = Promise.resolve(false);
    const mapping = fns.CreateFileMappingA.handler([fileHandle, 0, PAGE_READWRITE, 0, 8, 0]);
    const view = await fns.MapViewOfFile.handler([mapping, FILE_MAP_READ, 0, 0, 8]);
    assert.equal(view, 0);
    assert.deepEqual(errorsFor, [['the-caller', 1117]],
        'ERROR_IO_DEVICE, on the thread that asked');
});

test('OpenFileMapping finds a named mapping, and says why when it cannot', ()=>{
    const NAME = 0x900;
    const OTHER = 0x940;
    const { fns, errors } = setup({ [NAME]: 'Local\\Foo', [OTHER]: 'Nothing' });
    const made = fns.CreateFileMappingA.handler(
        [INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, 0x1000, NAME]);
    assert.notEqual(made, 0);

    const opened = fns.OpenFileMappingW.handler([FILE_MAP_WRITE, 0, NAME]);
    assert.notEqual(opened, 0);
    assert.notEqual(opened, made, 'a handle of its own onto the same mapping');
    const view = fns.MapViewOfFile.handler([opened, FILE_MAP_WRITE, 0, 0, 0]);
    assert.notEqual(view, 0);

    errors.length = 0;
    assert.equal(fns.OpenFileMappingA.handler([FILE_MAP_WRITE, 0, OTHER]), 0);
    assert.equal(fns.OpenFileMappingA.handler([FILE_MAP_WRITE, 0, 0]), 0);
    assert.deepEqual(errors, [2, 87], 'no such name, and no name at all');
    assert.equal(argBytesOf(fns.OpenFileMappingA), 12);
    assert.equal(argBytesOf(fns.OpenFileMappingW), 12);
});

test('a section in the global namespace is made with SeCreateGlobalPrivilege enabled', ()=>{
    // Microsoft's CreateFileMapping: creating one asks for the privilege, opening does not.
    const GLOBAL = 0x900;
    const LOCAL = 0x940;
    let privilege = 'held';
    const { fns, errors } = setup({ [GLOBAL]: 'Global\\winetest_section', [LOCAL]: 'Local\\Foo' },
        { globalPrivilege: ()=>privilege });
    const make = (/** @type {number} */ name)=>fns.CreateFileMappingW.handler(
        [INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, 0x1000, name]);
    errors.length = 0;
    assert.equal(make(GLOBAL), 0);
    assert.deepEqual(errors, [5], 'ERROR_ACCESS_DENIED');
    assert.notEqual(make(LOCAL), 0);
    privilege = 'enabled';
    assert.notEqual(make(GLOBAL), 0);
    privilege = 'held';
    assert.notEqual(make(GLOBAL), 0, 'one that is there is opened');
});

const SEC_FILE = 0x800000;
const SEC_IMAGE = 0x1000000;
const SEC_RESERVE = 0x4000000;
const SEC_COMMIT = 0x8000000;
const SEC_NOCACHE = 0x10000000;
const SEC_LARGE_PAGES = 0x80000000;
const CURRENT_PROCESS = 0xffffffff;

/**
 * NtQuerySection's basic information for a handle, read back.
 *
 * @param {ReturnType<typeof setup>} at @param {number} handle
 */
const basicInformation = ({ fns, bytes }, handle)=>{
    const status = fns.CreateFileMappingW.natives.NtQuerySection.handler(
        [handle, 0, 0x300, 16, 0x320]);
    return { status, base: dword(bytes, 0x300), attributes: dword(bytes, 0x304),
        size: dword(bytes, 0x308), high: dword(bytes, 0x30c), returned: dword(bytes, 0x320) };
};

test('a file\'s section is SEC_FILE; the page file\'s keeps what was asked, in whole pages', ()=>{
    // What NtQuerySection reports is what CreateFileMapping made: kernel32's
    // tests pin it for every combination of the SEC_* half of flProtect.
    const at = setup();
    const { fns, fileHandle } = at;
    const reserved = fns.CreateFileMappingA.handler(
        [INVALID_HANDLE_VALUE, 0, PAGE_READWRITE | SEC_RESERVE, 0, 4090, 0]);
    assert.deepEqual(basicInformation(at, reserved),
        { status: 0, base: 0, attributes: SEC_RESERVE, size: 0x1000, high: 0, returned: 16 });
    const plain = fns.CreateFileMappingA.handler(
        [INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, 64, 0]);
    assert.equal(basicInformation(at, plain).attributes, SEC_COMMIT, 'nothing asked is SEC_COMMIT');
    const overFile = fns.CreateFileMappingA.handler(
        [fileHandle, 0, PAGE_READWRITE | SEC_COMMIT | SEC_NOCACHE, 0, 0, 0]);
    assert.deepEqual(basicInformation(at, overFile),
        { status: 0, base: 0, attributes: SEC_FILE | SEC_NOCACHE, size: 8, high: 0, returned: 16 },
        'the commit is dropped, the caching kept, and the size is the file\'s own');
});

test('the SEC_* combinations Windows refuses are refused, each with its own error', ()=>{
    const { fns, fileHandle, errors } = setup();
    const ERROR_NOT_ENOUGH_MEMORY = 8;
    const ERROR_INVALID_PARAMETER = 87;
    const ERROR_BAD_EXE_FORMAT = 193;
    for (const [file, protect, error] of [
        [INVALID_HANDLE_VALUE, PAGE_READWRITE | SEC_RESERVE | SEC_COMMIT, ERROR_INVALID_PARAMETER],
        [INVALID_HANDLE_VALUE, PAGE_READWRITE | SEC_NOCACHE, ERROR_INVALID_PARAMETER],
        [INVALID_HANDLE_VALUE, PAGE_READWRITE | SEC_RESERVE | SEC_LARGE_PAGES,
            ERROR_INVALID_PARAMETER],
        [INVALID_HANDLE_VALUE, PAGE_READWRITE | SEC_FILE, ERROR_INVALID_PARAMETER],
        [INVALID_HANDLE_VALUE, PAGE_READONLY | SEC_IMAGE, ERROR_BAD_EXE_FORMAT],
        [fileHandle, PAGE_READONLY | SEC_IMAGE, ERROR_BAD_EXE_FORMAT],
        [fileHandle, PAGE_READONLY | SEC_IMAGE | SEC_COMMIT, ERROR_INVALID_PARAMETER],
    ])
    {
        assert.equal(fns.CreateFileMappingA.handler([file, 0, protect, 0, 0x10, 0]), 0,
            `0x${(protect >>> 0).toString(16)} is refused`);
        assert.equal(errors.at(-1), error, `0x${(protect >>> 0).toString(16)}'s error`);
    }
    // Larger than its file: only a section that may be written grows the file.
    assert.equal(fns.CreateFileMappingA.handler([fileHandle, 0, PAGE_READONLY, 0, 9, 0]), 0);
    assert.equal(errors.at(-1), ERROR_NOT_ENOUGH_MEMORY);
    assert.notEqual(fns.CreateFileMappingA.handler([fileHandle, 0, PAGE_READWRITE, 0, 9, 0]), 0);
});

/**
 * A library linked for `base`, whose data's first dword is the address of
 * its code, with a fixup for it when `relocatable`, for ASLR when
 * `dynamicBase`; its code is 9 8 7 6.
 *
 * @param {number} base @param {boolean} [relocatable] @param {boolean} [dynamicBase]
 */
const imageAt = (base, relocatable = true, dynamicBase = false)=>buildExe({
    dll: true,
    imageBase: base,
    dynamicBase,
    imports: {},
    data: { pointer: [0, 0x10, 0, 0].map((byte, index)=>(index === 3 ? base >>> 24
        : index === 2 ? base >>> 16 & 0xff : byte)) },
    codeSize: 0x10,
    code: ()=>[9, 8, 7, 6],
    ...relocatable ? { relocations: { pointer: [0] } } : {},
});

/** Where the image's data dword is (codeSize 0x10, the section at 0x1000). @param {number} view */
const pointerAt = view=>view + 0x1010;

/** @param {Uint8Array} bytes @param {number} view */
const imageBaseOf = (bytes, view)=>dword(bytes, view + dword(bytes, view + 0x3c) + 24 + 28);

test('a SEC_IMAGE view is the file laid out as its image: each section at its address', ()=>{
    // fusion maps a managed library so and reads its manifest by RVA; a view
    // of the file as it lies put the metadata elsewhere, and the .NET
    // Framework's setup could not put one assembly into the cache.
    const at = setup();
    const { fns, bytes, file, fileHandle } = at;
    file.data = imageAt(0x40000);
    const mapping = fns.CreateFileMappingA.handler(
        [fileHandle, 0, PAGE_READONLY | SEC_IMAGE, 0, 0, 0]);
    assert.notEqual(mapping, 0);
    assert.equal(basicInformation(at, mapping).size, dword(file.data, dword(file.data, 0x3c) + 80),
        'the size of the image, not of the file');
    const before = at.held();
    const view = fns.MapViewOfFile.handler([mapping, FILE_MAP_READ, 0, 0, 0]);
    assert.equal(view, 0x40000, 'at its own base, which is free');
    assert.deepEqual([...bytes.subarray(view, view + 2)], [0x4d, 0x5a], 'the headers at the start');
    assert.deepEqual([...bytes.subarray(view + 0x1000, view + 0x1004)], [9, 8, 7, 6],
        'the section at its virtual address');
    assert.equal(dword(bytes, pointerAt(view)), 0x41000, 'nothing moved');
    assert.equal(fns.UnmapViewOfFile.handler([view]), 1);
    assert.equal(at.held(), before, 'the view gave back the hold it took on the file');
});

test('an image view away from its base is moved there, each view for its own address', ()=>{
    // The CLR maps an assembly with SEC_IMAGE and reads it where it lands;
    // Windows applies the image's fixups and writes the new base into its
    // header, and NtMapViewOfSection answers STATUS_IMAGE_NOT_AT_BASE.
    const at = setup();
    const { fns, bytes, file, fileHandle } = at;
    const STATUS_IMAGE_NOT_AT_BASE = 0x40000003;
    file.data = imageAt(0x79720000);
    const mapping = fns.CreateFileMappingA.handler(
        [fileHandle, 0, PAGE_READONLY | SEC_IMAGE, 0, 0, 0]);
    const views = [0x200, 0x204].map(out=>{
        at.bytes.fill(0, out, out + 4);
        at.bytes.fill(0, 0x210, 0x214);
        const status = fns.CreateFileMappingW.natives.NtMapViewOfSection.handler(
            [mapping, CURRENT_PROCESS, out, 0, 0, 0, 0x210, 1, 0, PAGE_READONLY]);
        assert.equal(status, STATUS_IMAGE_NOT_AT_BASE);
        return dword(bytes, out);
    });
    assert.notEqual(views[0], views[1]);
    for (const view of views)
    {
        assert.equal(dword(bytes, pointerAt(view)), view + 0x1000, 'the fixup applied');
        assert.equal(imageBaseOf(bytes, view), view, 'the header names where it is');
        assert.deepEqual([...bytes.subarray(view + 0x1000, view + 0x1004)], [9, 8, 7, 6]);
    }
});

test('an image linked for ASLR is moved even where its base is free, as Windows moves it', ()=>{
    // The CLR maps an assembly so and then reserves the assembly's base for
    // the native image it compiles of it.
    const at = setup();
    const { fns, bytes, file, fileHandle } = at;
    file.data = imageAt(0x40000, true, true);
    const mapping = fns.CreateFileMappingA.handler(
        [fileHandle, 0, PAGE_READONLY | SEC_IMAGE, 0, 0, 0]);
    const view = fns.MapViewOfFile.handler([mapping, FILE_MAP_READ, 0, 0, 0]);
    assert.notEqual(view, 0x40000);
    assert.equal(dword(bytes, pointerAt(view)), view + 0x1000, 'moved there');
    assert.equal(imageBaseOf(bytes, view), view);
});

test('an image without fixups whose base is taken is mapped elsewhere as it lies', ()=>{
    // Windows maps the view where there is room, nothing fixed up, and
    // NtMapViewOfSection answers STATUS_IMAGE_NOT_AT_BASE (Wine's
    // kernel32:loader test_image_mapping); MapViewOfFile takes that as success.
    const at = setup();
    const { fns, bytes, file, fileHandle } = at;
    const STATUS_IMAGE_NOT_AT_BASE = 0x40000003;
    file.data = imageAt(0x79720000, false);
    const mapping = fns.CreateFileMappingA.handler(
        [fileHandle, 0, PAGE_READONLY | SEC_IMAGE, 0, 0, 0]);
    const view = fns.MapViewOfFile.handler([mapping, FILE_MAP_READ, 0, 0, 0]);
    assert.notEqual(view, 0);
    assert.notEqual(view, 0x79720000);
    assert.equal(dword(bytes, pointerAt(view)), 0x79720000 + 0x1000, 'nothing fixed up');
    assert.equal(imageBaseOf(bytes, view), 0x79720000, 'the header names its own base');
    at.bytes.fill(0, 0x200, 0x204);
    at.bytes.fill(0, 0x210, 0x214);
    assert.equal(fns.CreateFileMappingW.natives.NtMapViewOfSection.handler(
        [mapping, CURRENT_PROCESS, 0x200, 0, 0, 0, 0x210, 1, 0, PAGE_READONLY]),
    STATUS_IMAGE_NOT_AT_BASE);
    assert.notEqual(dword(bytes, 0x200), 0);
});

test('a fresh page-file view reads zeroes, whatever the memory it is given held before', ()=>{
    // Memory an unmapped view gave back is handed out again as it was left; the
    // CLR's shared code-page table read an unmapped image's bytes and took them
    // for a table already filled.
    const { fns, bytes } = setup();
    bytes.fill(0xcc, 0x1000);
    const mapping = fns.CreateFileMappingA.handler(
        [INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, 0x2004, 0]);
    const view = fns.MapViewOfFile.handler([mapping, FILE_MAP_WRITE, 0, 0, 0]);
    assert.notEqual(view, 0);
    assert.ok(bytes.subarray(view, view + 0x3000).every(byte=>byte === 0),
        'zero, to its last page');
});

test('a read-write mapping that names its commit is still written back to its file', ()=>{
    // PAGE_READWRITE | SEC_COMMIT is how many programs spell an ordinary
    // read-write mapping; read as one number it is no PAGE_* at all, and the
    // view's writes never reached the file.
    const { fns, bytes, file, fileHandle } = setup();
    const mapping = fns.CreateFileMappingA.handler(
        [fileHandle, 0, PAGE_READWRITE | SEC_COMMIT, 0, 8, 0]);
    const view = fns.MapViewOfFile.handler([mapping, FILE_MAP_WRITE, 0, 0, 8]);
    bytes[view + 2] = 0x77;
    assert.equal(fns.UnmapViewOfFile.handler([view]), 1);
    assert.equal(file.data[2], 0x77);
});

test('a SEC_IMAGE section refuses each kind of file as Windows answers it', ()=>{
    // Wine's kernel32:loader NtCreateSection cases, by what the headers say.
    const image = imageAt(0x10000000);
    const lfanew = dword(image, 0x3c);
    /** @param {(view: DataView) => void} edit */
    const kind = edit=>{
        const copy = image.slice();
        edit(new DataView(copy.buffer));
        return imageRefusal(imageKind(copy), false);
    };
    assert.equal(kind(()=>{}), null, 'a 32-bit PE image is taken');
    assert.equal(kind(view=>view.setUint16(0, 0, true)), 0xc000012f, 'no MZ: NOT_MZ');
    assert.equal(kind(view=>view.setUint32(0x3c, 0x98760000, true)), 0xc0000130,
        'a new header past the file: PROTECT');
    assert.equal(kind(view=>view.setUint32(lfanew, 0xdeadbeef, true)), 0xc0000130,
        'a signature of no kind: PROTECT');
    /** @param {number} system */
    const ne = system=>kind(view=>{
        view.setUint16(lfanew, 0x454e, true);
        view.setUint8(lfanew + 0x36, system);
    });
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map(ne), [0xc000011b, 0xc000011b, 0xc0000131,
        0xc000011b, 0xc000011b, 0xc0000130, 0xc000011b], 'NE: Windows 16-bit, a VxD, the rest');
    assert.equal(kind(view=>view.setUint16(lfanew + 24, 0xdead, true)), 0xc000007b,
        'an optional header of no magic: FORMAT');
    assert.equal(kind(view=>view.setUint16(lfanew + 4, 0x8664, true)), 0xc000007b,
        'a PE32 of the other machine: FORMAT');
    /** @param {boolean} machine64 */
    const pe64 = machine64=>{
        const copy = image.slice();
        const view = new DataView(copy.buffer);
        view.setUint16(lfanew + 24, 0x20b, true);
        view.setUint16(lfanew + 4, 0x8664, true);
        return imageRefusal(imageKind(copy), machine64);
    };
    assert.equal(pe64(false), 0xc000035a, 'PE32+ on a 32-bit Windows: WIN_64');
    assert.equal(pe64(true), null, 'and taken where x86-64 runs');
});

test('an image section answers its image information and keeps the size it was made with', ()=>{
    const at = setup();
    const { fns, bytes, file, fileHandle, errors } = at;
    file.data = imageAt(0x10000000, true, true);
    const mapping = fns.CreateFileMappingA.handler(
        [fileHandle, 0, PAGE_READONLY | SEC_IMAGE, 0, 0, 0]);
    const query = fns.CreateFileMappingW.natives.NtQuerySection.handler;
    assert.equal(query([mapping, 1, 0x300, 48, 0]), 0);
    const lfanew = dword(file.data, 0x3c);
    const optional = lfanew + 24;
    assert.equal(dword(bytes, 0x300), 0x10000000 + dword(file.data, optional + 16),
        'TransferAddress: the base and the entry point');
    assert.equal(dword(bytes, 0x308), dword(file.data, optional + 72), 'MaximumStackSize');
    assert.equal(dword(bytes, 0x310) & 0xffff, file.data[optional + 68], 'SubSystemType');
    assert.equal(bytes[0x300 + 32] | bytes[0x300 + 33] << 8, 0x14c, 'Machine');
    assert.equal(bytes[0x300 + 34], 1, 'ImageContainsCode');
    assert.equal(bytes[0x300 + 35] & 0x0c, 0x04, 'dynamically relocated, not flat');
    assert.equal(dword(bytes, 0x300 + 40), file.data.length, 'ImageFileSize');

    // A maximum size up to the image's is the section's; past it, refused.
    const size = basicInformation(at, mapping).size;
    const small = fns.CreateFileMappingA.handler(
        [fileHandle, 0, PAGE_READONLY | SEC_IMAGE, 0, 1, 0]);
    assert.equal(basicInformation(at, small).size, 1);
    assert.equal(fns.CreateFileMappingA.handler(
        [fileHandle, 0, PAGE_READONLY | SEC_IMAGE, 0, size + 1, 0]), 0);
    assert.equal(errors.at(-1), 8, 'STATUS_SECTION_TOO_BIG, ERROR_NOT_ENOUGH_MEMORY');
});

test('NtQuerySection refuses a short buffer, a plain section\'s image class, a non-section', ()=>{
    const at = setup();
    const { fns, fileHandle } = at;
    const query = fns.CreateFileMappingW.natives.NtQuerySection.handler;
    const STATUS_INVALID_INFO_CLASS = 0xc0000003;
    const STATUS_INFO_LENGTH_MISMATCH = 0xc0000004;
    const STATUS_INVALID_HANDLE = 0xc0000008;
    const STATUS_OBJECT_TYPE_MISMATCH = 0xc0000024;
    const STATUS_SECTION_NOT_IMAGE = 0xc0000049;
    const mapping = fns.CreateFileMappingA.handler(
        [INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, 64, 0]);
    assert.equal(query([mapping, 0, 0x300, 15, 0]), STATUS_INFO_LENGTH_MISMATCH);
    assert.equal(query([mapping, 0, 0x300, 17, 0]), 0, 'a longer buffer is fine');
    assert.equal(query([mapping, 1, 0x300, 47, 0]), STATUS_INFO_LENGTH_MISMATCH,
        'the length is checked before the kind of section');
    assert.equal(query([mapping, 1, 0x300, 48, 0]), STATUS_SECTION_NOT_IMAGE);
    assert.equal(query([mapping, 2, 0x300, 64, 0]), STATUS_INVALID_INFO_CLASS);
    assert.equal(query([fileHandle, 0, 0x300, 16, 0]), STATUS_OBJECT_TYPE_MISMATCH);
    assert.equal(query([0x999, 0, 0x300, 16, 0]), STATUS_INVALID_HANDLE);
});

test('a native section maps a view that must fit inside it, and unmaps it once', ()=>{
    const at = setup();
    const { fns, bytes, fileHandle } = at;
    const { NtCreateSection, NtMapViewOfSection, NtUnmapViewOfSection } =
        fns.CreateFileMappingW.natives;
    const STATUS_INVALID_VIEW_SIZE = 0xc000001f;
    const STATUS_SECTION_TOO_BIG = 0xc0000040;
    const STATUS_NOT_MAPPED_VIEW = 0xc0000019;
    /** @param {number} size */
    const create = (size, file = fileHandle)=>{
        bytes.set([size & 0xff, size >>> 8, 0, 0, 0, 0, 0, 0], 0x210);
        return NtCreateSection.handler([0x200, 0, 0, 0x210, PAGE_READONLY, SEC_COMMIT, file]);
    };
    assert.equal(create(9), STATUS_SECTION_TOO_BIG, 'past the end of a read-only file');
    assert.equal(create(6), 0);
    const section = dword(bytes, 0x200);
    assert.deepEqual(basicInformation(at, section),
        { status: 0, base: 0, attributes: SEC_FILE, size: 6, high: 0, returned: 16 });

    /** @param {number} size */
    const map = size=>{
        bytes.set([0, 0, 0, 0, size, 0, 0, 0], 0x220);
        return NtMapViewOfSection.handler(
            [section, CURRENT_PROCESS, 0x220, 0, 0, 0, 0x224, 1, 0, PAGE_READONLY]);
    };
    assert.equal(map(7), STATUS_INVALID_VIEW_SIZE, 'a view past the section is refused');
    assert.equal(map(6), 0);
    const view = dword(bytes, 0x220);
    assert.deepEqual([...bytes.slice(view, view + 6)], [1, 2, 3, 4, 5, 6]);
    assert.equal(dword(bytes, 0x224), 0x1000, 'the view\'s size is whole pages');
    assert.equal(NtUnmapViewOfSection.handler([CURRENT_PROCESS, view]), 0);
    assert.equal(NtUnmapViewOfSection.handler([CURRENT_PROCESS, view]), STATUS_NOT_MAPPED_VIEW);

    assert.equal(create(0x3452, 0), 0);
    assert.equal(basicInformation(at, dword(bytes, 0x200)).size, 0x4000,
        'the page file\'s section is whole pages');
});

test('a native unmap names a view by any address in it, through a handle to this process'
    + ' or in a child where the child runs', async()=>{
    const SELF = 0x80;
    const CHILD = 0x84;
    const DENIED = 0x88;
    /** @type {any[]} */
    const asked = [];
    const child = { id: 0x700 };
    const at = setup({}, {
        /** @param {number} handle @param {number} right */
        processTarget: (handle, right)=>{
            assert.equal(right, 0x0008, 'PROCESS_VM_OPERATION');
            return handle === CURRENT_PROCESS || handle === SELF ? { here: true }
                : handle === CHILD ? { child } : handle === DENIED ? { error: 5 } : { error: 6 };
        },
        /** @param {any} record @param {any} call */
        askChild: (record, call)=>{
            asked.push([record, call]);
            return Promise.resolve({ result: 0, error: null, outs: [] });
        },
    });
    const { fns, bytes } = at;
    const { NtCreateSection, NtMapViewOfSection, NtUnmapViewOfSection } =
        fns.CreateFileMappingW.natives;
    bytes.set([0, 0x20, 0, 0, 0, 0, 0, 0], 0x210);
    assert.equal(NtCreateSection.handler([0x200, 0, 0, 0x210, PAGE_READWRITE, SEC_COMMIT, 0]), 0);
    const section = dword(bytes, 0x200);
    /** @param {number} process */
    const map = process=>{
        bytes.fill(0, 0x220, 0x228);
        return NtMapViewOfSection.handler(
            [section, process, 0x220, 0, 0, 0, 0x224, 1, 0, PAGE_READWRITE]);
    };
    assert.equal(map(SELF), 0, 'a handle OpenProcess gave for this process maps here');
    const view = dword(bytes, 0x220);
    assert.equal(NtUnmapViewOfSection.handler([SELF, view + 0x1050]), 0,
        'an address inside the view names it');
    assert.equal(NtUnmapViewOfSection.handler([SELF, view]), 0xc0000019, 'and it is gone');
    assert.equal(map(DENIED), 0xc0000022, 'a handle without the right is refused');
    assert.equal(map(0x99), 0xc0000008, 'a handle naming no process');
    assert.equal(NtUnmapViewOfSection.handler([DENIED, view]), 0xc0000022);
    assert.equal(await NtUnmapViewOfSection.handler([CHILD, 0x5000]), 0, 'the child answers');
    assert.deepEqual(asked, [[child, { call: 'NtUnmapViewOfSection',
        args: [CURRENT_PROCESS, 0x5000] }]]);
});

test('NtOpenSection opens a section by its object name, and refuses physical memory', ()=>{
    const NAME = 0x900;
    const { fns, bytes } = setup({ [NAME]: 'Local\\Survey' });
    const { NtOpenSection } = fns.CreateFileMappingW.natives;
    const STATUS_ACCESS_DENIED = 0xc0000022;
    const STATUS_OBJECT_NAME_NOT_FOUND = 0xc0000034;
    const STATUS_ACCESS_VIOLATION = 0xc0000005;
    const made = fns.CreateFileMappingA.handler(
        [INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, 0x1000, NAME]);
    assert.notEqual(made, 0);
    /**
     * OBJECT_ATTRIBUTES at 0x400 naming `path` (a UNICODE_STRING at 0x420, its
     * characters at 0x440), with `root` as its directory; the section's
     * handle written at 0x200.
     *
     * @param {string} path @param {number} [root]
     */
    const open = (path, root = 0)=>{
        bytes.fill(0, 0x200, 0x600);
        const units = [...path].flatMap(c=>[c.charCodeAt(0) & 0xff, c.charCodeAt(0) >> 8]);
        bytes.set(units, 0x440);
        bytes.set([units.length, 0, units.length, 0, 0x40, 0x04, 0, 0], 0x420);
        bytes.set([24, 0, 0, 0, root & 0xff, root >> 8, 0, 0, 0x20, 0x04, 0, 0], 0x400);
        return NtOpenSection.handler([0x200, 0x4, 0x400]);
    };
    for (const path of ['\\Sessions\\1\\BaseNamedObjects\\Survey', '\\BaseNamedObjects\\Survey'])
    {
        assert.equal(open(path), 0, path);
        const handle = dword(bytes, 0x200);
        assert.ok(handle !== 0 && handle !== made, `${path}: a handle of its own`);
        assert.notEqual(fns.MapViewOfFile.handler([handle, FILE_MAP_WRITE, 0, 0, 0]), 0,
            `${path}: onto the same section`);
    }
    assert.equal(open('\\Device\\PhysicalMemory'), STATUS_ACCESS_DENIED,
        'refused to user mode since Windows Server 2003 SP1');
    assert.equal(dword(bytes, 0x200), 0, 'and no handle written');
    assert.equal(open('\\BaseNamedObjects\\Nothing'), STATUS_OBJECT_NAME_NOT_FOUND);
    assert.equal(NtOpenSection.handler([0, 0x4, 0x400]), STATUS_ACCESS_VIOLATION);
    assert.equal(argBytesOf(NtOpenSection), 12);
});

test('an image view\'s sections take the protection a loaded image\'s do', ()=>{
    // Wine's kernel32:loader (test_image_mapping): a section only executed is
    // PAGE_EXECUTE, not PAGE_EXECUTE_READ, mapped as a view as loaded.
    /** @param {number} characteristics */
    const of = characteristics=>imageSections(/** @type {any} */ ({ sectionAlignment: 0x1000,
        sections: [{ virtualAddress: 0x1000, virtualSize: 0x10, rawSize: 0x200,
            characteristics }] }))[0].protect;
    assert.equal(of(0x20000000), 0x10, 'executed only');
    assert.equal(of(0x60000020), 0x20, 'read and executed');
    assert.equal(of(0xc0000040), 0x08, 'written: copy-on-write');
    assert.equal(of(0xd0000040), 0x04, 'shared: written through');
    assert.equal(of(0x00000040), 0x01, 'none');
});

test('a partial image view uses the original section snapshot even across a fixup', ()=>{
    const { fns, bytes, file, fileHandle } = setup();
    file.data = imageAt(0x79720000);
    const original = mapImage(file.data, undefined, { wide: true });
    const mapping = fns.CreateFileMappingA.handler(
        [fileHandle, 0, PAGE_READONLY | SEC_IMAGE, 0, 0, 0]);
    file.data.fill(0);
    const length = 0x1012;
    const view = fns.MapViewOfFile.handler([mapping, FILE_MAP_READ, 0, 0, length]);
    assert.ok(view);
    const expected = mapImage(imageAt(0x79720000), view, { wide: true });
    assert.deepEqual(bytes.slice(view, view + length), expected.bytes.slice(0, length));
    bytes[view + 0x1000] = 0x55;
    const second = fns.MapViewOfFile.handler([mapping, FILE_MAP_READ, 0, 0, 0]);
    assert.equal(bytes[second + 0x1000], original.bytes[0x1000]);
    assert.equal(dword(bytes, pointerAt(second)), second + 0x1000);
});

/** @param {import('./section-information.js').ImageSource} source */
function sectionImageInformation(source){
    const bytes = new Uint8Array(48);
    writeImageInformation(guestOver(bytes), 0, source);
    return bytes;
}

test('an image information is read from the headers in its mapping, as from its file', ()=>{
    const file = buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] },
        code: ()=>[0x90] });
    const laid = mapImage(file, undefined, { wide: true });
    const read = (/** @type {number} */ rva, /** @type {number} */ length)=>
        laid.bytes.subarray(rva, rva + length);
    const whole = sectionImageInformation({ headers: file, size: file.length,
        image: laid.image, read });
    // What the mapping holds of the file: its first page, and no more.
    const held = sectionImageInformation({ headers: laid.bytes.slice(0, laid.image.sizeOfHeaders),
        size: file.length, image: laid.image, read });
    assert.deepEqual(held, whole);
    const view = new DataView(held.buffer);
    assert.equal(view.getUint32(0, true), laid.base + laid.image.entryPointRva, 'entry');
    assert.equal(view.getUint32(40, true), file.length, 'ImageFileSize');
    assert.equal(view.getUint16(32, true), 0x014c, 'Machine');
});

test('a section says of its image what the file\'s headers do, however few SizeOfHeaders counts',
    ()=>{
        // Wine's kernel32:loader maps files whose SizeOfHeaders ends inside their headers.
        /** @param {number | null} counted */
        const informationOf = counted=>{
            const { fns, bytes, file, fileHandle } = setup();
            file.data = imageAt(0x79720000);
            if (counted !== null)
            {
                const pe = dword(file.data, 0x3c);
                new DataView(file.data.buffer, file.data.byteOffset)
                    .setUint32(pe + 24 + 60, counted, true);
            }
            const section = fns.CreateFileMappingA.handler(
                [fileHandle, 0, PAGE_READONLY | SEC_IMAGE, 0, 0, 0]);
            assert.notEqual(section, 0);
            assert.equal(fns.CreateFileMappingW.natives.NtQuerySection.handler(
                [section, 1, 0x300, 48, 0]), 0);
            return bytes.slice(0x300, 0x300 + 48);
        };
        const whole = informationOf(null);
        for (const counted of [0, 0x20, 0x40, 0x80, 0xa0])
        {
            assert.deepEqual(informationOf(counted), whole, `SizeOfHeaders ${counted}`);
        }
    });

test('a program\'s own image is described where its headers count fewer bytes than they are', ()=>{
    const file = buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] }, code: ()=>[0x90] });
    const laid = mapImage(file);
    const mappedAt = 0x400000;
    const guest = splitGuestOver(laid.bytes.slice(), 4, [], 0, mappedAt);
    const described = (/** @type {number} */ sizeOfHeaders)=>{
        const into = new Uint8Array(48);
        const target = guestOver(into);
        writeImageInformation(Object.assign(Object.create(guest), { set32: target.set32,
            setPtr: target.setPtr }), 0,
        { mappedAt, size: file.length, image: { ...laid.image, sizeOfHeaders } });
        return into;
    };
    const whole = described(laid.image.sizeOfHeaders);
    assert.notDeepEqual(whole, new Uint8Array(48));
    assert.deepEqual(described(0x20), whole);
});

test('process image queries read live PE and CLR fields across frames before writing', ()=>{
    const file = buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] }, code: ()=>[0x90] });
    const laid = mapImage(file);
    const { image } = laid;
    const clr = 0x1000;
    image.directories[14] = { address: clr, size: 72 };
    const view = new DataView(laid.bytes.buffer, laid.bytes.byteOffset, laid.bytes.length);
    const optional = view.getUint32(0x3c, true) + 24;
    view.setUint16(clr + 4, 2, true);
    view.setUint16(clr + 6, 5, true);
    view.setUint32(clr + 16, 1, true);
    const size = file.length + 0x800000;
    const read = (/** @type {number} */ at, /** @type {number} */ length)=>
        laid.bytes.subarray(at, at + length);
    for (const width of /** @type {const} */ ([4, 8]))
    {
        const mappedAt = width === 4 ? 0x400000 : 0x1_40000000;
        const memory = laid.bytes.slice();
        const guest = splitGuestOver(memory, width, [
            mappedAt + 0x3e, mappedAt + optional + 66, mappedAt + clr + 17,
        ], 0, mappedAt);
        guest.snapshot = ()=>assert.fail('staged image header');
        guest.view = ()=>assert.fail('joined image header');
        const source = { mappedAt, image, size };
        // Query after the application has changed its checksum. The output
        // covers the checksum itself and must not affect the value returned.
        guest.set32(mappedAt + optional + 64, 0x1234abcd);
        const expected = new Uint8Array(width === 4 ? 48 : 64);
        writeImageInformation(guestOver(expected, width), 0,
            { image, size, headers: memory, read });
        const at = optional + 48;
        writeImageInformation(guest, mappedAt + at, source);
        assert.deepEqual(memory.subarray(at, at + expected.length), expected);
        const result = new DataView(expected.buffer);
        assert.equal(result.getUint32(expected.length - 4, true), 0x1234abcd);
        assert.equal(result.getUint32(expected.length - 8, true), size);
        assert.ok(result.getUint8(expected.length - 13) & 2, 'IL-only from the CLR header');
    }
});

test('the last anonymous view can be unmapped and mapped again through its handle', ()=>{
    const shared = createSharedViews(testRun);
    const { fns, bytes } = setup({}, { sharedViews: { shared, process: 1 } });
    const handle = fns.CreateFileMappingA.handler(
        [INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, 0x10000000, 0]);
    const map = ()=>fns.MapViewOfFile.handler([handle, FILE_MAP_WRITE, 0, 0x20000, 4096]);
    const first = map();
    assert.ok(first);
    bytes[first + 15] = 87;
    assert.equal(fns.UnmapViewOfFile.handler([first]), 1);
    bytes[first + 15] = 0;
    const second = map();
    assert.equal(bytes[second + 15], 87);
    assert.equal(fns.UnmapViewOfFile.handler([second]), 1);
});

test('shared mappings merge split pieces of one page without joined views', ()=>{
    const shared = createSharedViews(testRun);
    const bytes = new Uint8Array(0x100000);
    const guest = splitGuestOver(bytes, 4,
        [0x10002, 0x10007, 0x10009, 0x20001, 0x20004, 0x2000a]);
    guest.view = ()=>assert.fail('shared view synchronization must borrow individual frames');
    const { fns } = setup({}, { guest, sharedViews: { shared, process: 1 },
        zero: (/** @type {number} */ at, /** @type {number} */ size)=>guest.fill(at, 0, size) });
    const handle = fns.CreateFileMappingA.handler(
        [INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, 4096, 0]);
    const map = ()=>fns.MapViewOfFile.handler([handle, FILE_MAP_WRITE, 0, 0, 4096]);
    const first = map();
    assert.equal(first, 0x10000);
    bytes[first + 1] = 9;
    bytes[first + 8] = 7;
    const second = map();
    assert.equal(second, 0x20000);
    assert.deepEqual([bytes[second + 1], bytes[second + 8]], [9, 7]);
    bytes[first + 1] = 0;
    bytes[first + 6] = 11;
    bytes[second + 5] = 4;
    bytes[second + 10] = 21;
    shared.leave(1);
    shared.enter(1);
    const expected = [0, 0, 0, 0, 0, 4, 11, 0, 7, 0, 21];
    for (const at of [first, second])
    {
        assert.deepEqual([...bytes.subarray(at, at + expected.length)], expected);
    }
    bytes.fill(0, first, first + expected.length);
    shared.leave(1);
    shared.enter(1);
    assert.ok(bytes.subarray(second, second + expected.length).every(byte=>byte === 0));
    assert.equal(fns.UnmapViewOfFile.handler([first]), 1);
    assert.equal(fns.UnmapViewOfFile.handler([second]), 1);
});

test('a private page in an anonymous view never reaches a sibling or the next mapping', ()=>{
    const shared = createSharedViews(testRun);
    const { fns, bytes } = setup({}, { sharedViews: { shared, process: 1 } });
    const handle = fns.CreateFileMappingA.handler(
        [INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, 8192, 0]);
    const map = (/** @type {number} */ access)=>fns.MapViewOfFile.handler(
        [handle, access, 0, 0, 8192]);
    const a = map(FILE_MAP_WRITE);
    bytes[a] = 17;
    const b = map(FILE_MAP_COPY);
    assert.equal(bytes[b], 17);
    bytes[b + 1] = 77;
    bytes[a] = 18;
    bytes[a + 4096] = 88;
    shared.leave(1);
    shared.enter(1);
    assert.equal(bytes[a + 1], 0);
    assert.equal(bytes[b], 17);
    assert.equal(bytes[b + 1], 77);
    assert.equal(bytes[b + 4096], 88);
    assert.equal(fns.UnmapViewOfFile.handler([a]), 1);
    bytes[b + 4096] = 99;
    assert.equal(fns.UnmapViewOfFile.handler([b]), 1);
    const c = map(FILE_MAP_READ);
    assert.equal(bytes[c], 18);
    assert.equal(bytes[c + 1], 0);
    assert.equal(bytes[c + 4096], 88);
});

for (const cold of [false, true])
{
    test(`an image snapshot skips gaps and overlays on a ${cold ? 'cold' : 'resident'} file`,
        async()=>{
            const original = imageAt(0x40000);
            const input = new Uint8Array(8 << 20);
            const gap = 2 << 20;
            const source = new DataView(original.buffer, original.byteOffset, original.byteLength);
            const pe = source.getUint32(0x3c, true);
            const table = pe + 24 + source.getUint16(pe + 20, true);
            const header = source.getUint32(pe + 84, true);
            input.set(original.subarray(0, header));
            const view = new DataView(input.buffer);
            for (let i = 0; i < source.getUint16(pe + 6, true); i++)
            {
                const at = table + 40 * i;
                const from = source.getUint32(at + 20, true);
                const count = source.getUint32(at + 16, true);
                if (from && count)
                {
                    view.setUint32(at + 20, from + gap, true);
                    input.set(original.subarray(from, from + count), from + gap);
                }
            }
            let requested = 0;
            const run = await trackedRun();
            const { fns, bytes, fileHandle, table: handles } = setup({}, { run, files: {
                size: ()=>input.length,
                readInto: readIntoBy((node, at, n)=>{
                    requested += n;
                    const block = input.subarray(at, at + n);
                    return cold ? Promise.resolve(block) : block;
                }),
                retain(){}, close(){},
            } });
            const answer = fns.CreateFileMappingA.handler(
                [fileHandle, 0, PAGE_READONLY | SEC_IMAGE, 0, 0, 0]);
            assert.equal(answer instanceof Promise, cold);
            const handle = await answer;
            assert.ok(handle);
            assert.equal(requested, 4096 + original.length - header,
                'the first page and the one section after the gap');
            input.fill(0);
            const first = fns.MapViewOfFile.handler([handle, FILE_MAP_READ, 0, 0, 0]);
            assert.equal(first, 0x40000);
            assert.deepEqual([...bytes.subarray(first + 0x1000, first + 0x1004)], [9, 8, 7, 6]);
            const next = fns.MapViewOfFile.handler([handle, FILE_MAP_READ, 0, 0, 0]);
            assert.equal(dword(bytes, pointerAt(next)), next + 0x1000);
            assert.equal(fns.CreateFileMappingW.natives.NtQuerySection.handler(
                [handle, 1, 0x300, 48, 0x340]), 0);
            assert.equal(dword(bytes, 0x300 + 40), input.length);
            const held = handles.get(handle)?.object.image;
            assert.ok(liesIn(held.headers, run.memory));
            assert.equal(run.count(), 2);
            held.dispose();
            run.close();
        });
}

test('a late PE header and its section table are read before any section body', async()=>{
    const original = imageAt(0x40000, false);
    const input = new Uint8Array(0x20000);
    input.set(original.subarray(0, 0x40));
    const pe = 0x2000;
    const view = new DataView(input.buffer);
    view.setUint32(0x3c, pe, true);
    input.set(original.subarray(dword(original, 0x3c)), pe);
    const table = pe + 24 + view.getUint16(pe + 20, true);
    view.setUint32(pe + 84, 0x3000, true);
    const raw = view.getUint32(table + 20, true);
    input.set(original.subarray(raw), 0x10000);
    view.setUint32(table + 20, 0x10000, true);
    const { fns, file, fileHandle, bytes } = setup();
    file.data = input;
    file.arrives = Promise.resolve(true);
    const mapping = await fns.CreateFileMappingA.handler(
        [fileHandle, 0, PAGE_READONLY | SEC_IMAGE, 0, 0, 0]);
    assert.ok(mapping);
    const address = fns.MapViewOfFile.handler([mapping, FILE_MAP_READ, 0, 0, 0]);
    const expected = mapImage(input, address, { wide: true });
    assert.deepEqual(bytes.subarray(address, address + expected.bytes.length), expected.bytes);
});

test('one image section can cross the header and several file pieces without a full read', ()=>{
    const original = imageAt(0x40000, false);
    const input = new Uint8Array(3 << 20);
    input.set(original);
    const view = new DataView(input.buffer);
    const pe = dword(input, 0x3c);
    const table = pe + 24 + view.getUint16(pe + 20, true);
    const raw = dword(input, table + 20);
    const size = 0x201000;
    view.setUint32(table + 8, size, true);
    view.setUint32(table + 16, size, true);
    view.setUint32(pe + 80, size + 0x1000, true);
    for (let at = raw; at < raw + size; at++)
    {
        input[at] = at % 251;
    }
    let count = 0;
    const { fns, table: handles, fileHandle } = setup({}, { files: {
        size: ()=>input.length,
        readInto: readIntoBy((node, at, n)=>{
            count += n;
            assert.ok(n <= 1 << 20);
            return input.subarray(at, at + n);
        }),
        retain(){}, close(){},
    } });
    const handle = fns.CreateFileMappingA.handler(
        [fileHandle, 0, PAGE_READONLY | SEC_IMAGE, 0, 0, 0]);
    assert.ok(handle);
    const image = handles.get(handle)?.object.image;
    assert.equal(count, raw + size);
    for (const boundary of [0x1000, 0x101000, 0x201000])
    {
        assert.deepEqual(image.read(0x1000 + boundary - raw - 3, 10),
            input.subarray(boundary - 3, boundary + 7));
    }
});

test('NtQuerySection writes the complete record in place, including the reserved fields', ()=>{
    const memory = recordingGuest({ names: {} });
    const output = new Uint8Array(0x2000).fill(0xcc);
    memory.use(output);
    memory.guest.setBytes = ()=>assert.fail('staged a query response');
    const { fns, file, fileHandle, table } = setup({}, { guest: memory.guest });
    file.data = imageAt(0x40000, true, true);
    const handle = fns.CreateFileMappingA.handler(
        [fileHandle, 0, PAGE_READONLY | SEC_IMAGE, 0, 0, 0]);
    const query = fns.CreateFileMappingW.natives.NtQuerySection.handler;
    const at = 0xff5;
    const expected = sectionImageInformation(table.get(handle)?.object.image);
    assert.equal(query([handle, 1, at, 47, 0x300]), 0xc0000004);
    assert.ok(output.every(byte=>byte === 0xcc));
    for (const bad of [at + 47, 0x303])
    {
        memory.guest.assertRange = (start, size, mode)=>{
            assert.equal(mode, 'write');
            if (start <= bad && bad < start + size)
            {
                throw new Error('test page fault');
            }
        };
        assert.throws(()=>query([handle, 1, at, 48, 0x300]), /test page fault/);
        assert.ok(output.every(byte=>byte === 0xcc));
    }
    memory.guest.assertRange = undefined;
    assert.equal(query([handle, 1, at, 48, 0x300]), 0);
    assert.deepEqual(output.subarray(at, at + 48), expected);
    assert.equal(output[at - 1], 0xcc);
    assert.equal(output[at + 48], 0xcc);
    assert.equal(dword(output, 0x300), 48);
    output.fill(0xcc);
    assert.equal(query([handle, 0, at, 16, 0x300]), 0);
    assert.equal(dword(output, at), 0);
    assert.equal(dword(output, at + 4), SEC_FILE | SEC_IMAGE);
    assert.equal(dword(output, at + 8), table.get(handle)?.object.size);
    assert.equal(dword(output, at + 12), 0);
    assert.equal(dword(output, 0x300), 16);
    assert.equal(output[at + 16], 0xcc);
});

test('a refused second frame releases the requested address and its service watch', ()=>{
    const size = 2 * 65536;
    let left = 1;
    const shared = createSharedViews({ memory: testRun.memory, give: testRun.give,
        place: bytes=>{
            if (left-- <= 0)
            {
                throw new RoomRefused('test full', 'none');
            }
            return testRun.place(bytes);
        } });
    const regions = new Walked();
    const { fns, bytes, errors, table } = setup({}, { viewRegions: regions,
        sharedViews: { shared, process: 1 } });
    const handle = fns.CreateFileMappingA.handler(
        [INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, size, 0]);
    const mapping = table.get(handle)?.object;
    let watches = 0;
    mapping.watch = ()=>{
        watches++;
        return ()=>watches--;
    };
    const map = (/** @type {number} */ at)=>fns.MapViewOfFileEx.handler(
        [handle, FILE_MAP_WRITE, 0, 0, size, at]);
    const a = map(0x10000);
    assert.equal(a, 0x10000);
    bytes.fill(33, a, a + size);
    const b = 0x40000;
    assert.equal(map(b), 0);
    assert.equal(errors.at(-1), 8);
    assert.equal(regions.list.some(view=>view.base === b), false);
    assert.equal(watches, 1);
    assert.equal(fns.UnmapViewOfFile.handler([b]), 0);
    assert.equal(shared.diagnostics().reservedBytes, 0);
    left = 2;
    bytes[a + 65536] = 66;
    assert.equal(map(b), b);
    assert.deepEqual(bytes.subarray(b, b + size), bytes.subarray(a, a + size));
    shared.close(mapping);
    assert.equal(fns.UnmapViewOfFile.handler([b]), 1);
    assert.equal(fns.UnmapViewOfFile.handler([a]), 1);
    assert.equal(watches, 0);
    assert.equal(shared.diagnostics().reservedBytes, 0);
});

test('a failed file view gives back its hold and reports refusal to the waiting caller', async()=>{
    const { fns, table, file, fileHandle, errorsFor, held, said } = setup();
    const handle = fns.CreateFileMappingA.handler([fileHandle, 0, PAGE_READWRITE, 0, 8, 0]);
    const mapping = table.get(handle)?.object;
    const before = held();
    const map = ()=>fns.MapViewOfFileEx.handler([handle, FILE_MAP_READ, 0, 0, 8, 0x10000]);
    mapping.watch = ()=>{
        throw new Error('test watch');
    };
    assert.throws(map, /test watch/);
    assert.equal(held(), before);
    file.arrives = Promise.resolve(true);
    mapping.watch = ()=>{
        throw new RoomRefused('test full', 'none');
    };
    assert.equal(await map(), 0);
    assert.deepEqual(errorsFor, [['the-caller', 8]]);
    assert.ok(said.some(line=>line.startsWith('MapViewOfFile:')));
    assert.equal(held(), before);
    mapping.watch = undefined;
    assert.equal(await map(), 0x10000);
    assert.equal(fns.UnmapViewOfFile.handler([0x10000]), 1);
    assert.equal(held(), before);
});

test('a refused unmap keeps both frames writable until a successful retry', ()=>{
    const size = 2 * 65536;
    let left = 1;
    const shared = createSharedViews({ memory: testRun.memory, give: testRun.give,
        place: bytes=>{
            if (left-- <= 0)
            {
                throw new RoomRefused('test full', 'none');
            }
            return testRun.place(bytes);
        } });
    const regions = new Walked();
    const { fns, bytes, errors, table, said } = setup({}, { viewRegions: regions,
        sharedViews: { shared, process: 1 } });
    const handle = fns.CreateFileMappingA.handler(
        [INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, size, 0]);
    const map = ()=>fns.MapViewOfFileEx.handler([handle, FILE_MAP_WRITE, 0, 0, size, 0x10000]);
    const a = map();
    assert.equal(a, 0x10000);
    bytes.fill(33, a, a + size);
    assert.equal(fns.UnmapViewOfFile.handler([a]), 0);
    assert.equal(errors.at(-1), 8);
    assert.ok(said.some(line=>line.startsWith('UnmapViewOfFile:')));
    assert.equal(regions.list.some(view=>view.base === a), true);
    assert.equal(shared.diagnostics().reservedBytes, 0);
    assert.equal(map(), 0);
    bytes[a] = 77;
    bytes[a + 65536] = 66;
    left = 2;
    assert.equal(fns.UnmapViewOfFile.handler([a]), 1);
    assert.equal(regions.list.some(view=>view.base === a), false);
    bytes.fill(0, a, a + size);
    assert.equal(map(), a);
    assert.equal(bytes[a], 77);
    assert.equal(bytes[a + 65536], 66);
    assert.equal(bytes[a + size - 1], 33);
    shared.close(table.get(handle)?.object);
    assert.equal(fns.UnmapViewOfFile.handler([a]), 1);
    assert.equal(shared.diagnostics().reservedBytes, 0);
});

test('invalid images and failed cold reads return section reservations', async()=>{
    const run = await trackedRun();
    const { fns, file, fileHandle, said } = setup({}, { run });
    const map = ()=>fns.CreateFileMappingA.handler(
        [fileHandle, 0, PAGE_READONLY | SEC_IMAGE, 0, 0, 0]);
    assert.equal(map(), 0);
    assert.equal(run.count(), 0);
    file.data = imageAt(0x40000);
    file.arrives = Promise.resolve(false);
    await assert.rejects(map(), /block did not arrive/);
    assert.equal(run.count(), 0);
    run.place = ()=>{ throw new RoomRefused('image', 'none'); };
    assert.equal(map(), 0);
    assert.ok(said.some(line=>line.startsWith('NtCreateSection:')));
    run.close();
});

test('a 64-bit view of more than 4 GiB of a small section is refused, not mapped short',
    async()=>{
        const memory = recordingGuest({ pointerSize: 8 });
        memory.use(new Uint8Array(0x20000));
        const { fns, fileHandle } = setup({}, { guest: memory.guest, pointerSize: 8 });
        const mapping = fns.CreateFileMappingA.handler(
            [fileHandle, 0, PAGE_READONLY, 0, 0x2000, 0]);
        assert.equal(await longCall(fns.MapViewOfFile,
            [mapping, FILE_MAP_READ, 0, 0, 2 ** 32 + 0x1000]), 0n);
        assert.equal(await longCall(fns.MapViewOfFileEx,
            [mapping, FILE_MAP_READ, 0, 0, 2 ** 32 + 0x1000, 0]), 0n);
    });

test('NtQuerySection uses the caller width for the record and SIZE_T even for a PE32 file', ()=>{
    const memory = recordingGuest({ pointerSize: 8 });
    const output = new Uint8Array(0x2000).fill(0xcc);
    memory.use(output);
    const { guest } = memory;
    guest.setBytes = ()=>assert.fail('staged a query response');
    const { fns, file, fileHandle, table } = setup({}, { guest, pointerSize: 8 });
    file.data = imageAt(0x40000, true, true);
    const handle = fns.CreateFileMappingA.handler(
        [fileHandle, 0, PAGE_READONLY | SEC_IMAGE, 0, 0, 0]);
    const query = fns.CreateFileMappingW.natives.NtQuerySection.handler;
    const at = 0xff5;
    const length = 0x300;
    const section = table.get(handle)?.object;
    const image = section.image.image;
    for (const [kind, size] of [[0, 24], [1, 64]])
    {
        assert.equal(query([handle, kind, at, size - 1, length]), 0xc0000004);
        guest.assertRange = (start, bytes)=>{
            if (start === length && bytes === 8)
            {
                throw new Error('last byte unavailable');
            }
        };
        assert.throws(()=>query([handle, kind, at, size, length]), /last byte unavailable/);
        guest.assertRange = undefined;
        assert.ok(output.every(byte=>byte === 0xcc));
    }
    assert.equal(query([handle, 1, at, 64, length]), 0);
    const view = new DataView(output.buffer);
    assert.equal(view.getBigUint64(length, true), 64n);
    assert.equal(view.getBigUint64(at, true), BigInt(image.imageBase + image.entryPointRva));
    assert.equal(view.getBigUint64(at + 8, true), 0n);
    assert.equal(view.getBigUint64(at + 16, true), BigInt(image.stackReserve));
    assert.equal(view.getBigUint64(at + 24, true), BigInt(image.stackCommit));
    assert.equal(view.getUint16(at + 48, true), 0x14c);
    assert.equal(view.getUint32(at + 56, true), file.data.length);
    assert.equal(output[at + 64], 0xcc);
    output.fill(0xcc);
    section.maximum = 0x2_00001234;
    assert.equal(query([handle, 0, at, 24, length]), 0);
    assert.equal(view.getBigUint64(length, true), 24n);
    assert.equal(view.getBigUint64(at, true), 0n);
    assert.equal(view.getUint32(at + 8, true), SEC_FILE | SEC_IMAGE);
    assert.equal(view.getUint32(at + 12, true), 0);
    assert.equal(view.getBigUint64(at + 16, true), 0x2_00001234n);
    assert.equal(output[at + 24], 0xcc);
});

test('the last view gives its frames to the live section with no free RAM', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 }, threads: 2 });
    t.after(()=>run.close());
    const F = 65536;
    const size = 2 * F;
    const nullFrame = run.place(F);
    const entries = new Uint32Array(run.memory.buffer, run.place(20), 5);
    for (let i = 0; i < entries.length; i++)
    {
        mapFrame(entries, nullFrame, i, -1);
    }
    const quiet = openQuiet({ memory: run.memory, at: run.place(quietBytes({ slots: 4 })), slots: 4,
        identity: run.identity });
    const space = openFrames({ memory: run.memory, table: entries, nullFrame, pages: run.pages,
        quiet, at: run.place(framesBytes({ count: 5, pageCount: run.pages.count })) });
    // The later reader already has its own blank range.
    assert.equal(space.map(F, 2 * size), 'ok');
    const shared = createSharedViews({ memory: run.memory, pages: run.pages, give: run.give,
        place: ()=>assert.fail('staged a second frame') });
    const { guest } = recordingGuest();
    /** @param {number} at @param {number} count */
    const view = (at, count)=>new Uint8Array(run.memory.buffer, placeOf(entries, at), count);
    let transferring = false;
    guest.view = (at, count)=>{
        assert.equal(transferring, false, 'read guest bytes during frame transfer');
        return view(at, count);
    };
    guest.setBytes = (at, data)=>view(at, data.length).set(data);
    const { fns, table } = setup({}, { guest,
        zero: ()=>{}, release: (/** @type {number} */ at)=>assert.ok(space.unmap(at, size)),
        sharedViews: { shared, process: 1, share: space.share, take: space.takeResident } });
    const handle = fns.CreateFileMappingA.handler(
        [INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, 3 * F, 0]);
    const map = (/** @type {number} */ at)=>
        fns.MapViewOfFileEx.handler([handle, FILE_MAP_WRITE, 0, F, size, at]);
    assert.equal(map(F), F);
    view(F, 1)[0] = 45;
    view(3 * F - 1, 1)[0] = 89;
    const held = [];
    while (run.pages.free())
    {
        const page = run.pages.take();
        assert.ok(page);
        held.push(page.page);
    }
    transferring = true;
    assert.equal(fns.UnmapViewOfFile.handler([F]), 1);
    transferring = false;
    assert.equal(run.pages.free(), 0);
    assert.equal(shared.diagnostics().storedBytes, 8192);
    assert.equal(shared.diagnostics().reservedBytes, size);
    const { capture } = shared.diagnostics();
    assert.equal(capture.tried, 1);
    assert.equal(capture.taken, 1);
    assert.equal(capture.takenBytes, size);
    assert.equal(capture.byFill[1], 2);
    assert.deepEqual(capture.refused, {});
    assert.equal(map(3 * F), 3 * F);
    assert.equal(view(3 * F, 1)[0], 45);
    assert.equal(view(5 * F - 1, 1)[0], 89);
    assert.equal(shared.diagnostics().reservedBytes, 0);
    assert.equal(run.pages.free(), 2);
    shared.close(table.get(handle)?.object);
    assert.equal(fns.UnmapViewOfFile.handler([3 * F]), 1);
    assert.equal(run.pages.free(), 4);
    for (const page of held)
    {
        run.pages.give(page);
    }
    space.close({ end: true });
});

test('a refused flush or unmap keeps the writable view held for a retry', ()=>{
    let attempts = 0;
    let holds = 0;
    /** @type {string[]} */
    const losses = [];
    /** @param {string} api @param {string} detail @param {string} kind */
    const divergence = (api, detail, kind)=>losses.push([kind, api, detail].join(' '));
    const { fns, fileHandle, file, bytes, errors } = setup({}, { divergence, files: {
        retain: ()=>holds++, close: ()=>holds--,
        /** @param {any} node */
        size: node=>node.data.length,
        /** @param {any} node @param {number} at @param {number} size */
        readInto: readIntoBy((node, at, size)=>node.data.subarray(at, at + size)),
        /** @param {any} node @param {number} at @param {Uint8Array} data */
        write(node, at, data){
            if (++attempts === 1)
            {
                throw Object.assign(new Error('full'), { code: 'DISK_FULL' });
            }
            if (attempts <= 3)
            {
                return 0;
            }
            node.data.set(data, at);
            return data.length;
        },
    } });
    const map = fns.CreateFileMappingA.handler([fileHandle, 0, PAGE_READWRITE, 0, 8, 0]);
    const view = fns.MapViewOfFile.handler([map, FILE_MAP_WRITE, 0, 0, 8]);
    const before = holds;
    bytes[view + 1] = 0x99;
    assert.equal(fns.FlushViewOfFile.handler([view, 0]), 0);
    assert.equal(fns.UnmapViewOfFile.handler([view]), 0);
    assert.deepEqual(errors.slice(-2), [112, 112]);
    assert.equal(losses.length, 1);
    assert.match(losses[0], /^loss UnmapViewOfFile .*still mapped/);
    const previous = errors.length;
    const nt = fns.CreateFileMappingW.natives.NtUnmapViewOfSection;
    assert.equal(nt.handler([CURRENT_PROCESS, view + 1]), 0xc000007f);
    assert.equal(errors.length, previous, 'the native failure leaves last error alone');
    assert.equal(losses.length, 2);
    assert.equal(holds, before);
    assert.equal(fns.UnmapViewOfFile.handler([view]), 1);
    assert.equal(holds, before - 1);
    assert.equal(file.data[1], 0x99);
});

for (const name of ['mapFile', 'back', 'own'])
{
    test(`a system without ${name} is not built, rather than one that reads every view whole`, ()=>{
        assert.throws(()=>setup({}, { [name]: undefined }), { message: new RegExp(`no ${name}`) });
    });
}

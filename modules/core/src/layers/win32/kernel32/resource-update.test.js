/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * BeginUpdateResource, UpdateResource and EndUpdateResource on the images
 * kernel32's resource tests build: what the section table looks like after
 * each kind of update, and that the loader's own resource reader finds what
 * was written.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { heapGuest, heapOver, readIntoPieces } from '../common/guest.fixture.js';
import { createResourceUpdates, peChecksum, rewriteResources } from './resource-update.js';
import { parsePe, rvaToFileOffset } from '../../loader/internal/pe.js';
import { findResource, listResources } from '../../loader/internal/resources.js';
import { argBytesOf } from '../../../system/signature.js';

const PAGE = 0x1000;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_BAD_EXE_FORMAT = 193;
const ERROR_FILE_INVALID = 1006;

/** IMAGE_SCN_CNT_INITIALIZED_DATA | IMAGE_SCN_MEM_READ. */
const DATA = 0x40000040;

/**
 * @typedef {{ name: string, va: number, vsize: number, raw: number, rawSize: number }} Section
 */

/**
 * An image as the tests build one: the headers in the first page, one data
 * directory -- the resources, at 0x3000 for a page -- and zero pages for the
 * sections.
 *
 * @param {Section[]} sections
 * @param {{ checksum?: number, overlay?: number[], directories?: Record<number, number>,
 *     resources?: number, wide?: boolean }} [extra]  `wide`: a 64-bit image's optional header
 */
function image(sections, extra = {}){
    const { checksum = 0, overlay = [], directories = {}, resources = 3 * PAGE,
        wide = false } = extra;
    const headerBytes = wide ? 0xf0 : 0xe0;
    const counts = wide ? 108 : 92;
    const size = Math.max(PAGE, ...sections.map(section=>section.raw + section.rawSize));
    const bytes = new Uint8Array(size + overlay.length);
    bytes.set(overlay, size);
    const view = new DataView(bytes.buffer);
    view.setUint16(0, 0x5a4d, true);
    view.setUint32(0x3c, 0x40, true);
    view.setUint32(0x40, 0x4550, true);
    view.setUint16(0x44, wide ? 0x8664 : 0x14c, true);
    view.setUint16(0x46, sections.length, true);
    view.setUint16(0x54, headerBytes, true);
    view.setUint16(0x56, 0x2102, true);
    const optional = 0x58;
    view.setUint16(optional, wide ? 0x20b : 0x10b, true);
    view.setUint32(optional + (wide ? 24 : 28), 0x10000000, true);
    view.setUint32(optional + 32, PAGE, true);
    view.setUint32(optional + 36, PAGE, true);
    view.setUint32(optional + 56, Math.max(PAGE, ...sections.map(section=>
        section.va + section.vsize)), true);
    view.setUint32(optional + 60, 0x200, true);
    view.setUint32(optional + 64, checksum, true);
    view.setUint32(optional + counts, 16, true);
    view.setUint32(optional + counts + 4 + 2 * 8, resources, true);
    view.setUint32(optional + counts + 4 + 2 * 8 + 4, PAGE, true);
    for (const [at, rva] of Object.entries(directories))
    {
        view.setUint32(optional + counts + 4 + Number(at) * 8, rva, true);
        view.setUint32(optional + counts + 4 + Number(at) * 8 + 4, 0x10, true);
    }
    sections.forEach((section, at)=>{
        const header = optional + headerBytes + at * 40;
        bytes.set([...section.name].map(c=>c.charCodeAt(0)), header);
        view.setUint32(header + 8, section.vsize, true);
        view.setUint32(header + 12, section.va, true);
        view.setUint32(header + 16, section.rawSize, true);
        view.setUint32(header + 20, section.raw, true);
        view.setUint32(header + 36, DATA, true);
    });
    return bytes;
}

/** @param {string} name @param {number} at @param {number} pages @param {number} [rawSize] */
const section = (name, at, pages, rawSize = pages * PAGE)=>({
    name, va: at, vsize: pages * PAGE, raw: at, rawSize,
});

function setup(full = false, absent = ''){
    /** @type {Map<string, Uint8Array>} */
    const disk = new Map();
    const memory = new Uint8Array(8 << 20);
    const heap = heapOver(0x20000, memory.length);
    /** @type {number[]} */
    const errors = [];
    /** Files open now, how often: as on the volume, one that is open is not opened to be written. */
    /** @type {Map<string, number>} */
    const opens = new Map();
    const fns = /** @type {any} */ (createResourceUpdates({
        files: /** @type {any} */ ({
            stat: (/** @type {string} */ path)=>(disk.has(path)
                ? { exists: true, isDirectory: false,
                    size: /** @type {Uint8Array} */ (disk.get(path)).length }
                : null),
            open: (/** @type {string} */ path, /** @type {any} */ mode)=>{
                if ((!disk.has(path) && !mode.create) || (mode.write && opens.has(path)))
                {
                    return null;
                }
                if (mode.truncate || !disk.has(path))
                {
                    disk.set(path, new Uint8Array(0));
                }
                opens.set(path, (opens.get(path) ?? 0) + 1);
                return { path };
            },
            readInto: readIntoPieces(node=>/** @type {Uint8Array} */ (disk.get(node.path))),
            /** @param {any} node @param {number} at @param {Uint8Array} data */
            write: (node, at, data)=>{
                if (full)
                {
                    throw Object.assign(new Error('full'), { code: 'DISK_FULL' });
                }
                if (node.path === absent)
                {
                    throw Object.assign(new Error('absent'), { code: 'BLOCK_MISS', blocks: [] });
                }
                const old = /** @type {Uint8Array} */ (disk.get(node.path));
                const grown = new Uint8Array(Math.max(old.length, at + data.length));
                grown.set(old);
                grown.set(data, at);
                disk.set(node.path, grown);
                return data.length;
            },
            /** @param {any} node @param {number} size */
            truncate: (node, size)=>disk.set(node.path, disk.get(node.path)?.slice(0, size)
                ?? new Uint8Array(0)),
            close: (/** @type {any} */ node)=>{
                const left = /** @type {number} */ (opens.get(node.path)) - 1;
                if (left > 0)
                {
                    opens.set(node.path, left);
                }
                else
                {
                    opens.delete(node.path);
                }
            },
            remove: (/** @type {string} */ path)=>disk.delete(path),
            rename: (/** @type {string} */ from, /** @type {string} */ to)=>{
                disk.set(to, /** @type {Uint8Array} */ (disk.get(from)));
                return disk.delete(from);
            },
        }),
        fullPath: name=>(name.includes('\\') ? name : `C:\\WORK\\${name}`),
        guest: heapGuest(memory),
        heap,
        setLastError: code=>errors.push(code),
        // Every block its own handle.
        globalMemory: ()=>/** @type {any} */ ({ pointer: (/** @type {number} */ at)=>at,
            global: { free: heap.free, allocate: (/** @type {number} */ flags,
                /** @type {number} */ bytes)=>heap.allocate(bytes) } }),
    }));
    /** @param {number} at @param {string} text */
    const ansi = (at, text)=>{
        memory.set([...text].map(c=>c.charCodeAt(0)).concat(0), at);
        return at;
    };
    /** @param {number} at @param {number[]} data */
    const put = (at, data)=>{
        memory.set(data, at);
        return at;
    };
    const NAME = ansi(0x100, 'test_.exe');
    const PATH = 'C:\\WORK\\test_.exe';
    /** The image on the disk, read the way the loader reads one. */
    const onDisk = ()=>{
        const bytes = /** @type {Uint8Array} */ (disk.get(PATH));
        return { bytes, pe: parsePe(bytes, { wide: true }), view: new DataView(bytes.buffer) };
    };
    return { fns, disk, errors, ansi, put, NAME, PATH, onDisk, memory, heap };
}

/** @param {any} pe @param {Uint8Array} bytes */
const rootCounts = (pe, bytes)=>{
    const view = new DataView(bytes.buffer);
    const rsrc = pe.directories[2].address;
    const owner = pe.sections.find((/** @type {any} */ s)=>
        rsrc >= s.virtualAddress && rsrc < s.virtualAddress + s.rawSize);
    const at = owner.rawOffset + rsrc - owner.virtualAddress;
    return {
        version: [view.getUint16(at + 8, true), view.getUint16(at + 10, true)],
        stamp: view.getUint32(at + 4, true),
        named: view.getUint16(at + 12, true),
        ids: view.getUint16(at + 14, true),
    };
};

test('a resource added to the last section is found by the loader, the section grown in place',
    ()=>{
        const { fns, disk, PATH, NAME, put, onDisk } = setup();
        disk.set(PATH, image([section('.rodata', PAGE, 2), section('.rsrc', 3 * PAGE, 1)]));
        const handle = fns.BeginUpdateResourceA.handler([NAME, 1]);
        assert.ok(handle > 0);
        const text = put(0x400, [...'red and white'].map(c=>c.charCodeAt(0)).concat(0));
        assert.equal(fns.UpdateResourceA.handler([handle, 0x1230, 0x4567, 0xabcd, text, 14]), 1);
        assert.equal(fns.EndUpdateResourceA.handler([handle, 0]), 1);

        let { bytes, pe } = onDisk();
        assert.deepEqual(pe.sections.map((/** @type {any} */ s)=>[s.name, s.virtualAddress,
            s.rawOffset]), [['.rodata', PAGE, PAGE], ['.rsrc', 3 * PAGE, 3 * PAGE]]);
        assert.equal(pe.directories[2].address, 3 * PAGE, 'the directory at the section');
        assert.deepEqual(rootCounts(pe, bytes), { version: [4, 0], stamp: 0, named: 0, ids: 1 });
        const found = findResource(bytes, pe, 0x1230, 0x4567, 0xabcd);
        assert.ok(found);
        assert.equal(found.size, 14);

        // Big data grows the section, and the image with it.
        const big = setup();
        big.disk.set(big.PATH, bytes);
        const again = big.fns.BeginUpdateResourceA.handler([big.NAME, 1]);
        big.put(0x1000, new Array(2 * PAGE).fill(7));
        big.fns.UpdateResourceA.handler([again, 0x3012, 0x5647, 0xcdba, 0x1000, 2 * PAGE]);
        assert.equal(big.fns.EndUpdateResourceA.handler([again, 0]), 1);
        ({ bytes, pe } = big.onDisk());
        assert.equal(pe.sections[1].virtualAddress, 3 * PAGE);
        assert.equal(pe.sections[1].rawSize, 3 * PAGE, 'grown to whole pages');
        assert.equal(pe.sizeOfImage, 6 * PAGE);
        assert.ok(bytes.length >= 6 * PAGE);
        assert.equal(findResource(bytes, pe, 0x1230, 0x4567, 0xabcd), null,
            'the old ones were dropped as asked');
    });

test('a directory pointing at the section\'s end is moved to its start', ()=>{
    const { fns, disk, PATH, NAME, onDisk } = setup();
    disk.set(PATH, image([section('.rodata', PAGE, 1), section('.rsrc', 2 * PAGE, 2)]));
    const handle = fns.BeginUpdateResourceA.handler([NAME, 1]);
    assert.equal(fns.EndUpdateResourceA.handler([handle, 0]), 1);
    const { bytes, pe } = onDisk();
    assert.equal(pe.directories[2].address, 2 * PAGE);
    assert.equal(pe.sections[1].virtualAddress, 2 * PAGE);
    assert.deepEqual(rootCounts(pe, bytes).ids, 0, 'an empty directory, written');
});

test('a section after the resource one moves down by what it grew, and its directory too', ()=>{
    const { fns, disk, PATH, NAME, put, onDisk } = setup();
    disk.set(PATH, image([section('.rodata', PAGE, 2), section('.rsrc', 3 * PAGE, 1),
        section('.reloc', 4 * PAGE, 1)], { directories: { 5: 4 * PAGE + 0x10 } }));
    /** @type {Uint8Array} */ (disk.get(PATH)).set([0xaa, 0xbb], 4 * PAGE);
    const handle = fns.BeginUpdateResourceA.handler([NAME, 1]);
    put(0x1000, new Array(2 * PAGE).fill(1));
    fns.UpdateResourceA.handler([handle, 0x3012, 0x5647, 0xcdba, 0x1000, 2 * PAGE]);
    assert.equal(fns.EndUpdateResourceA.handler([handle, 0]), 1);
    const { bytes, pe } = onDisk();
    assert.deepEqual(pe.sections.map((/** @type {any} */ s)=>[s.name, s.virtualAddress,
        s.rawOffset]), [['.rodata', PAGE, PAGE], ['.rsrc', 3 * PAGE, 3 * PAGE],
        ['.reloc', 6 * PAGE, 6 * PAGE]]);
    assert.deepEqual([...bytes.subarray(6 * PAGE, 6 * PAGE + 2)], [0xaa, 0xbb],
        'its bytes moved with it');
    assert.equal(pe.directories[5].address, 6 * PAGE + 0x10);
    assert.equal(pe.sizeOfImage, 7 * PAGE);
});

test('a 64-bit image is rewritten as a 32-bit one is, its directories where its header has them',
    ()=>{
        const kept = [section('.text', PAGE, 1), section('.rsrc', 3 * PAGE, 1)];
        const text = { type: 10, name: 'ONE', language: 0, data: new Uint8Array(0x1800).fill(7) };
        for (const [what, sections, extra, resources] of /** @type {const} */ ([
            ['grown in place', kept, {}, [text]],
            ['one after it moved', [...kept, section('.reloc', 4 * PAGE, 1)],
                { directories: { 5: 4 * PAGE } }, [text]],
            ['a section made', [section('.text', PAGE, 1)], { resources: 0 }, [text]],
            ['none left', [section('.text', PAGE, 1)], { resources: 0 }, []]]))
        {
            const [narrow, wide] = [false, true].map(is=>{
                const made = rewriteResources(image([...sections], { ...extra, wide: is }),
                    /** @type {any} */ (resources));
                assert.ok(typeof made === 'object', `${what}: ${made}`);
                const pe = parsePe(made, { wide: true });
                return { sections: pe.sections, directories: pe.directories,
                    size: pe.sizeOfImage, length: made.length,
                    found: resources.length === 0 ? null : findResource(made, pe, 10, 'ONE') };
            });
            assert.deepEqual(wide, narrow, what);
            assert.equal(wide.found === null, resources.length === 0, what);
        }
    });

test('a 64-bit image is updated as a 32-bit one is, its directories where PE32+ has them', ()=>{
    const { fns, disk, PATH, NAME, put, onDisk } = setup();
    disk.set(PATH, image([section('.rsrc', 3 * PAGE, 1), section('.reloc', 4 * PAGE, 1)],
        { wide: true, directories: { 5: 4 * PAGE + 0x10 }, checksum: 0x1234 }));
    const handle = fns.BeginUpdateResourceA.handler([NAME, 1]);
    assert.notEqual(handle, 0);
    fns.UpdateResourceA.handler([handle, 10, 1, 0x409, put(0x10000, new Array(0x1800).fill(7)),
        0x1800]);
    assert.equal(fns.EndUpdateResourceA.handler([handle, 0]), 1);
    const grown = onDisk();
    assert.equal(findResource(grown.bytes, grown.pe, 10, 1, 0x409)?.size, 0x1800);
    assert.equal(grown.pe.directories[5].address, 5 * PAGE + 0x10, 'the section after it moved');
    assert.equal(grown.view.getUint32(0x98, true), peChecksum(grown.bytes, 0x98));

    const bare = image([section('.text', PAGE, 1)], { wide: true, resources: 0 });
    disk.set(PATH, bare);
    const added = fns.BeginUpdateResourceA.handler([NAME, 0]);
    fns.UpdateResourceA.handler([added, 24, 1, 0, put(0x400, [0x3c, 0x3f]), 2]);
    assert.equal(fns.EndUpdateResourceA.handler([added, 0]), 1);
    const { bytes, pe } = onDisk();
    assert.equal(pe.sections[1].name, '.rsrc');
    assert.equal(findResource(bytes, pe, 24, 1, 0)?.size, 2);
});

test('named resources come first, kept in upper case, and are found by name', ()=>{
    const { fns, disk, PATH, NAME, ansi, put, onDisk } = setup();
    disk.set(PATH, image([section('.rodata', PAGE, 2), section('.rsrc', 3 * PAGE, 1)]));
    const handle = fns.BeginUpdateResourceA.handler([NAME, 1]);
    const data = put(0x400, [1, 2, 3, 4, 5]);
    // Strings are pointers above the first 64 KiB; below it a value is a number.
    fns.UpdateResourceA.handler([handle, ansi(0x10200, 'type'), ansi(0x10220, 'name'), 0,
        data, 5]);
    fns.UpdateResourceA.handler([handle, 10, ansi(0x10240, '#7'), 0x409, data, 3]);
    assert.equal(fns.EndUpdateResourceA.handler([handle, 0]), 1);
    const { bytes, pe } = onDisk();
    assert.deepEqual(rootCounts(pe, bytes), { version: [4, 0], stamp: 0, named: 1, ids: 1 });
    assert.equal(findResource(bytes, pe, 'type', 'name', 0)?.size, 5);
    assert.equal(findResource(bytes, pe, 10, 7, 0x409)?.size, 3, '"#7" is the number 7');
    assert.deepEqual(listResources(bytes, pe).map(found=>[found.type, found.name]),
        [['TYPE', 'NAME'], [10, 7]]);
});

test('existing resources are kept, replaced by type, name and language, or deleted', ()=>{
    const first = setup();
    first.disk.set(first.PATH, image([section('.text', PAGE, 1), section('.rsrc', 2 * PAGE, 1)],
        { resources: 2 * PAGE }));
    const a = first.fns.BeginUpdateResourceA.handler([first.NAME, 0]);
    const data = first.put(0x400, [9, 9, 9, 9]);
    first.fns.UpdateResourceA.handler([a, 6, 1, 0x409, data, 4]);
    first.fns.UpdateResourceA.handler([a, 6, 2, 0x409, data, 2]);
    first.fns.EndUpdateResourceA.handler([a, 0]);

    const second = setup();
    second.disk.set(second.PATH, /** @type {Uint8Array} */ (first.disk.get(first.PATH)));
    const b = second.fns.BeginUpdateResourceA.handler([second.NAME, 0]);
    second.put(0x400, [5]);
    assert.equal(second.fns.UpdateResourceA.handler([b, 6, 1, 0x409, 0x400, 1]), 1);
    assert.equal(second.fns.UpdateResourceA.handler([b, 6, 2, 0x409, 0, 0]), 1, 'a delete');
    second.fns.EndUpdateResourceA.handler([b, 0]);
    const { bytes, pe } = second.onDisk();
    const one = findResource(bytes, pe, 6, 1, 0x409);
    assert.equal(one?.size, 1, 'replaced');
    assert.equal(findResource(bytes, pe, 6, 2, 0x409), null, 'deleted');
});

test('an image with no resource section gets one, and its tail stays after it', ()=>{
    const { fns, disk, PATH, NAME, put, onDisk } = setup();
    const plain = image([section('.text', PAGE, 1)], { overlay: [0x50, 0x4b, 3, 4],
        checksum: 0x1234 });
    new DataView(plain.buffer).setUint32(0x58 + 96 + 16, 0, true);
    disk.set(PATH, plain);
    const handle = fns.BeginUpdateResourceA.handler([NAME, 0]);
    fns.UpdateResourceA.handler([handle, 24, 1, 0, put(0x400, [0x3c, 0x3f]), 2]);
    assert.equal(fns.EndUpdateResourceA.handler([handle, 0]), 1);
    const { bytes, pe, view } = onDisk();
    assert.equal(pe.sections.length, 2);
    assert.equal(pe.sections[1].name, '.rsrc');
    assert.equal(pe.sections[1].virtualAddress, 2 * PAGE);
    assert.equal(pe.directories[2].address, 2 * PAGE);
    assert.equal(findResource(bytes, pe, 24, 1, 0)?.size, 2);
    assert.deepEqual([...bytes.subarray(bytes.length - 4)], [0x50, 0x4b, 3, 4], 'the tail kept');
    assert.equal(view.getUint32(0x58 + 64, true), peChecksum(bytes, 0x58 + 64),
        'a checksum made right');
});

test('Begin refuses what is not an image, End with discard writes nothing', ()=>{
    const { fns, disk, PATH, NAME, errors, put } = setup();
    assert.equal(fns.BeginUpdateResourceA.handler([NAME, 1]), 0);
    assert.equal(errors.at(-1), ERROR_FILE_NOT_FOUND);
    disk.set(PATH, new Uint8Array(0));
    assert.equal(fns.BeginUpdateResourceA.handler([NAME, 1]), 0);
    assert.equal(errors.at(-1), ERROR_FILE_INVALID, 'an empty file');
    disk.set(PATH, new Uint8Array(100).fill(0x41));
    assert.equal(fns.BeginUpdateResourceA.handler([NAME, 0]), 0);
    assert.equal(errors.at(-1), ERROR_BAD_EXE_FORMAT);

    const original = image([section('.rodata', PAGE, 2), section('.rsrc', 3 * PAGE, 1)]);
    disk.set(PATH, original);
    const wideName = put(0x600, [...'test_.exe'].flatMap(c=>[c.charCodeAt(0), 0]).concat([0, 0]));
    const wideHandle = fns.BeginUpdateResourceW.handler([wideName, 1]);
    assert.ok(wideHandle > 0, 'the W form finds the same file by its wide name');
    assert.equal(fns.EndUpdateResourceW.handler([wideHandle, 1]), 1);
    const h = fns.BeginUpdateResourceA.handler([NAME, 1]);
    assert.equal(fns.EndUpdateResourceA.handler([h, 1]), 1);
    assert.deepEqual(disk.get(PATH), original, 'discarded');
    assert.equal(fns.EndUpdateResourceA.handler([h, 0]), 0, 'and the handle is gone');
    assert.equal(errors.at(-1), ERROR_INVALID_HANDLE);
    assert.equal(fns.UpdateResourceA.handler([h, 1, 1, 0, 0, 0]), 0);
    assert.deepEqual([argBytesOf(fns.BeginUpdateResourceA), argBytesOf(fns.UpdateResourceA),
        argBytesOf(fns.EndUpdateResourceA)], [8, 24, 8]);
});

/**
 * A MUI resource as kernel32's test writes one: a language-neutral main
 * file's (type 2, kept as 1), its checksums 's' and 'c', RT_CURSOR named
 * "MUI" for itself and RT_STRING for its MUI file, and en-US to fall back on.
 */
function muiResource(){
    const bytes = new Uint8Array(204);
    const view = new DataView(bytes.buffer);
    const wide = (/** @type {string} */ text, /** @type {number} */ at)=>
        bytes.set([...text].flatMap(c=>[c.charCodeAt(0), 0]), at);
    [0xfecdfecd, 204, 0x10000, 0, 1].forEach((value, at)=>view.setUint32(at * 4, value, true));
    bytes[28] = 0x73;
    bytes[44] = 0x63;
    [[84, 132, 10], [92, 148, 4], [100, 152, 10], [108, 168, 4], [124, 188, 12]]
        .forEach(([field, offset, size])=>{
            view.setUint32(field, offset, true);
            view.setUint32(field + 4, size, true);
        });
    wide('MUI', 132);
    view.setUint32(148, 1, true);
    wide('MUI', 152);
    view.setUint32(168, 6, true);
    wide('en-US', 188);
    return bytes;
}

test('an image past a mebibyte is read, kept and rewritten in the program heap', ()=>{
    // Windows reads the image into the process and keeps its resources there
    // until End: arrays of the file's size beside the guest's memory were
    // copies of it, two at End.
    const { fns, disk, errors, put, NAME, PATH, onDisk, memory, heap } = setup();
    const big = image([section('.text', PAGE, 300), section('.rsrc', 301 * PAGE, 1)],
        { resources: 301 * PAGE });
    big.fill(0x90, PAGE, 301 * PAGE);
    disk.set(PATH, big);
    assert.ok(big.length > 1 << 20, 'a file past a mebibyte');
    /** @type {number[]} */
    const blocks = [];
    const { allocate } = heap;
    heap.allocate = bytes=>{
        blocks.push(allocate(bytes));
        return /** @type {number} */ (blocks.at(-1));
    };
    const handle = fns.BeginUpdateResourceA.handler([NAME, 0]);
    assert.notEqual(handle, 0);
    assert.ok(isDeepStrictEqual(memory.subarray(blocks[0], blocks[0] + big.length),
        big), 'Begin read the file into the heap');
    // The update's handle and the file's name in it stay until End.
    const HANDLE = 2;
    assert.equal(heap.live.size, HANDLE, 'and let it go: the image had no resources to keep');
    const BYTES = put(0x1000, [1, 2, 3, 4, 5]);
    assert.equal(fns.UpdateResourceA.handler([handle, 10, 1, 0, BYTES, 5]), 1);
    assert.equal(heap.live.size, HANDLE + 1, 'the resource kept in a block of its own');
    memory.fill(0, BYTES, BYTES + 5);
    assert.equal(fns.EndUpdateResourceA.handler([handle, 0]), 1);
    assert.equal(heap.live.size, 0, 'End let the file, the new image and the resource go');
    const { bytes, pe } = onDisk();
    assert.ok(bytes.length > 1 << 20);
    assert.ok(bytes.subarray(PAGE, 301 * PAGE).every(byte=>byte === 0x90), 'the code kept');
    const found = listResources(bytes, pe);
    assert.equal(found.length, 1);
    const at = rvaToFileOffset(pe, found[0].rva);
    assert.deepEqual([...bytes.subarray(at, at + 5)], [1, 2, 3, 4, 5],
        'the data as it was at the update, though the guest\'s buffer changed after');

    const again = fns.BeginUpdateResourceA.handler([NAME, 0]);
    heap.allocate = ()=>0;
    assert.equal(fns.UpdateResourceA.handler([again, 10, 2, 0, BYTES, 5]), 0);
    assert.equal(errors.at(-1), 8, 'ERROR_NOT_ENOUGH_MEMORY');
    assert.equal(fns.EndUpdateResourceA.handler([again, 0]), 0, 'no room for the new image');
    assert.equal(errors.at(-1), 8);
    assert.equal(fns.BeginUpdateResourceA.handler([NAME, 0]), 0, 'no room for its resources');
    assert.equal(errors.at(-1), 8);
});

test('a resource section with no bytes in the file gets some after the headers', ()=>{
    // PointerToRawData 0 is a section with nothing in the file: its new body
    // goes after the headers, not over them.
    const { fns, disk, PATH, NAME, ansi, put, onDisk } = setup();
    disk.set(PATH, image([{ name: '.rsrc', va: PAGE, vsize: 0, raw: 0, rawSize: PAGE }],
        { resources: PAGE }));
    const handle = fns.BeginUpdateResourceA.handler([NAME, 1]);
    assert.ok(handle > 0);
    assert.equal(fns.UpdateResourceA.handler([handle, ansi(0x10000, 'MUI'), 1, 0,
        put(0x300, [1, 2, 3, 4]), 4]), 1);
    assert.equal(fns.EndUpdateResourceA.handler([handle, 0]), 1);
    const { bytes, pe } = onDisk();
    assert.equal(new DataView(bytes.buffer).getUint16(0, true), 0x5a4d, 'the headers kept');
    assert.ok(pe.sections[0].rawOffset >= PAGE);
    assert.ok(findResource(bytes, pe, 'MUI', 1, 0));
});

test('GetFileMUIInfo reads an image\'s MUI resource into a FILEMUIINFO', ()=>{
    const { fns, disk, PATH, NAME, ansi, put, memory, errors } = setup();
    const wideName = put(0x600, [...'test_.exe'].flatMap(c=>[c.charCodeAt(0), 0]).concat([0, 0]));
    const info = 0x1000;
    const size = 0x900;
    const dword = (/** @type {number} */ at)=>new DataView(memory.buffer).getUint32(at, true);
    const setDword = (/** @type {number} */ at, /** @type {number} */ value)=>
        new DataView(memory.buffer).setUint32(at, value, true);
    const all = 0x2 | 0x4 | 0x8 | 0x1;
    assert.equal(argBytesOf(fns.GetFileMUIInfo), 16);
    assert.equal(fns.GetFileMUIInfo.handler([0, wideName, 0, size]), 0);
    assert.equal(errors.at(-1), ERROR_FILE_NOT_FOUND);

    // No MUI resource: the fixed part alone, not language neutral, all zero.
    disk.set(PATH, image([section('.rsrc', 3 * PAGE, 1)]));
    setDword(size, 0);
    assert.equal(fns.GetFileMUIInfo.handler([0, wideName, 0, size]), 1);
    assert.equal(dword(size), 80);
    memory.fill(0xfe, info, info + 128);
    setDword(size, 128);
    setDword(info + 4, 0);
    assert.equal(fns.GetFileMUIInfo.handler([0, wideName, info, size]), 0);
    assert.deepEqual([errors.at(-1), dword(size)], [ERROR_INVALID_PARAMETER, 0], 'version 0');
    setDword(size, 128);
    setDword(info + 4, 1);
    assert.equal(fns.GetFileMUIInfo.handler([0, wideName, info, size]), 1);
    assert.equal(dword(info + 8), 1, 'MUI_FILETYPE_NOT_LANGUAGE_NEUTRAL');
    assert.ok(memory.subarray(info + 12, info + 80).every(byte=>byte === 0));

    // A resource too short to be one.
    let handle = fns.BeginUpdateResourceA.handler([NAME, 1]);
    fns.UpdateResourceA.handler([handle, ansi(0x10000, 'MUI'), 1, 0, put(0x300, [1, 2, 3, 4]), 4]);
    fns.EndUpdateResourceA.handler([handle, 0]);
    assert.equal(fns.GetFileMUIInfo.handler([all, wideName, 0, size]), 0);
    assert.equal(errors.at(-1), ERROR_BAD_EXE_FORMAT);

    // A language-neutral main file: the language, then its types, then its MUI file's.
    handle = fns.BeginUpdateResourceA.handler([NAME, 1]);
    const mui = muiResource();
    fns.UpdateResourceA.handler([handle, 0x10000, 1, 0, put(0x300, [...mui]), mui.length]);
    fns.EndUpdateResourceA.handler([handle, 0]);
    setDword(size, 0);
    assert.equal(fns.GetFileMUIInfo.handler([all, wideName, 0, size]), 0);
    assert.equal(errors.at(-1), ERROR_INSUFFICIENT_BUFFER);
    assert.equal(dword(size), 112);
    memory.fill(0xfe, info, info + 128);
    setDword(info, 128);
    setDword(info + 4, 1);
    setDword(size, 128);
    assert.equal(fns.GetFileMUIInfo.handler([all, wideName, info, size]), 1);
    assert.deepEqual([dword(info), dword(info + 4), dword(info + 8)], [128, 1, 2]);
    assert.deepEqual([memory[info + 12], memory[info + 28]], [0x63, 0x73], 'checksum, service');
    assert.deepEqual([44, 48, 52, 56, 60, 64, 68].map(at=>dword(info + at)),
        [72, 1, 84, 88, 1, 98, 102]);
    assert.equal(String.fromCharCode(...memory.subarray(info + 72, info + 82).filter((_, at)=>
        at % 2 === 0)), 'en-US');
    assert.deepEqual([dword(info + 84), dword(info + 98)], [1, 6], 'RT_CURSOR, RT_STRING');
});

test('a refused update keeps the original executable and returns ERROR_DISK_FULL', ()=>{
    const { fns, disk, PATH, NAME, errors, heap } = setup(true);
    const original = image([section('.rodata', PAGE, 2), section('.rsrc', 3 * PAGE, 1)]);
    disk.set(PATH, original);
    const handle = fns.BeginUpdateResourceA.handler([NAME, 1]);
    assert.ok(handle > 0);
    assert.equal(fns.EndUpdateResourceA.handler([handle, 0]), 0);
    assert.equal(errors.at(-1), 112);
    assert.deepEqual(disk.get(PATH), original);
    assert.equal(heap.live.size, 0);
});

test('an image let go of between its read and its update is replaced all the same', ()=>{
    const { fns, disk, PATH, NAME } = setup(false, 'C:\\WORK\\test_.exe');
    const original = image([section('.rodata', PAGE, 2), section('.rsrc', 3 * PAGE, 1)]);
    disk.set(PATH, original);
    const handle = fns.BeginUpdateResourceA.handler([NAME, 1]);
    assert.equal(fns.EndUpdateResourceA.handler([handle, 0]), 1);
    assert.notDeepEqual(disk.get(PATH), original);
    assert.deepEqual([...disk.keys()], [PATH]);
});

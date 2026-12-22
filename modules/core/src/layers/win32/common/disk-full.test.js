/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The libraries that write files, over a real volume whose page file has no
 * room left: each call answers Windows' code for a full disk rather than
 * throwing the volume's refusal at the program, a file that was there keeps
 * its bytes, and the same call succeeds once there is room.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testPageFile } from '../../../process/page-file.fixture.js';
import { filesystemModule } from '../../filesystem/module.js';
import { createHandleTable } from '../../kernel/internal/handles.js';
import { logHost } from '../../log/testing.fixture.js';
import { createEventLogFunctions } from '../advapi32/eventlog.js';
import { createRegistryFunctions } from '../advapi32/functions.js';
import { createRegistryService } from '../advapi32/registry-service.js';
import { HKEY_LOCAL_MACHINE, createHive } from '../advapi32/registry.js';
import { createProfileFunctions } from '../kernel32/profile.js';
import { createVolume } from '../kernel32/vfs.js';
import { createLzFunctions } from '../lz32/functions.js';
import { copyFile, copyStream, writeFile } from '../msi/steps.js';
import { createDescriptors, createIoFunctions } from '../msvcrt/io.js';
import { createStdioFunctions } from '../msvcrt/stdio.js';
import { createSfcFunctions } from '../sfc/functions.js';
import { runFileOperation } from '../shell32/fileop.js';
import { createInternetShortcut } from '../shell32/internet-shortcut.js';
import { createVersionFunctions } from '../version/functions.js';
import { createMmioFunctions } from '../winmm/mmio.js';
import { guestOver, heapOver } from './guest.fixture.js';
import { writeShellLink } from './shell-link.js';

const ERROR_DISK_FULL = 112;
const ENOSPC = 28;
const LARGE = 0x18000;

/**
 * A process over a volume with room for three mebibytes, no disk under it.
 *
 * @param {4 | 8} width
 */
async function process(width){
    const pageFile = await testPageFile({ budget: 3 << 20, segmentBytes: 1 << 20, disk: false });
    const files = /** @type {any} */ (createVolume(
        await filesystemModule.create({ pageFile }, await logHost()), null));
    files.mkdir('C:\\work');
    const memory = new Uint8Array(0x100000);
    const heap = heapOver(0x80000, memory.length);
    const guest = guestOver(memory, width);
    let next = 0x100;
    /** A string of the program's. @param {string} string */
    const text = string=>{
        const at = next;
        guest.writeAnsi(at, string);
        next += string.length + 8 & ~7;
        return at;
    };
    /** @param {string} path @param {Uint8Array} bytes */
    const put = (path, bytes)=>{
        const node = files.open(path, { write: true, create: true, truncate: true });
        try
        {
            files.write(node, 0, bytes);
        }
        finally
        {
            files.close(node);
        }
    };
    /** The file's bytes, or null for none. @param {string} path @returns {Uint8Array | null} */
    const bytesOf = path=>{
        const stat = files.stat(path);
        const node = stat && files.open(path, { read: true, shareWrite: true });
        const bytes = node && files.read(node, 0, stat.size);
        if (node)
        {
            files.close(node);
        }
        return bytes;
    };
    let fillers = 0;
    /** Files until the volume has not the room of another byte. */
    const fill = ()=>{
        for (let size = 1 << 20; size > 0;)
        {
            const path = `C:\\work\\fill${fillers++}`;
            try
            {
                put(path, new Uint8Array(size));
            }
            catch (e){
                assert.equal(/** @type {any} */ (e).code, 'DISK_FULL');
                files.remove(path);
                size >>>= 1;
            }
            assert.ok(fillers < 10000, 'the disk never filled');
        }
    };
    const empty = ()=>{
        while (fillers > 0)
        {
            files.remove(`C:\\work\\fill${--fillers}`);
        }
    };
    /** @type {number[]} */
    const errors = [];
    /** @type {number[]} */
    const errno = [];
    /** What nearly every library's host has. */
    const host = { guest, heap, files, allocate: heap.allocate, free: heap.free,
        setLastError: (/** @type {number} */ code)=>void errors.push(code),
        errno: (/** @type {number} */ code)=>void errno.push(code),
        handles: createHandleTable(), security: new Map(), divergence: ()=>{},
        fullPath: (/** @type {string} */ path)=>path };
    return { files, memory, guest, text, put, bytesOf, fill, empty, errors, errno,
        host: /** @type {any} */ (host) };
}

/** @typedef {Awaited<ReturnType<typeof process>>} Process */

const DATA = Uint8Array.from({ length: LARGE }, (_, at)=>(at * 7 & 0x7f) | 0x20);
const DATA_AT = 0x40000;

/**
 * Each writer: the file it writes, `write` calling it, what a full disk has
 * it answer, and what success does. `kept`, the file is one there before.
 *
 * @type {Record<string, { path: string, kept?: boolean, full: unknown, done: unknown,
 *     prepare: (p: Process) => (() => unknown) }>}
 */
const WRITERS = {
    '_write, binary': { path: 'C:\\work\\a.bin', full: [-1, ENOSPC], done: LARGE,
        prepare: p=>crt(p, 0x8301) },
    '_write, text': { path: 'C:\\work\\a.txt', full: [-1, ENOSPC], done: LARGE,
        prepare: p=>crt(p, 0x4301) },
    '_write, UTF-8': { path: 'C:\\work\\a.u8', full: [-1, ENOSPC], done: LARGE,
        prepare: p=>crt(p, 0x40301) },
    fwrite: { path: 'C:\\work\\a.str', full: 0, done: LARGE, prepare: p=>{
        const fns = /** @type {any} */ (createStdioFunctions({ ...p.host, iob: ()=>0 }));
        const stream = fns.fopen.handler([p.text('C:\\work\\a.str'), p.text('wb')]);
        return ()=>fns.fwrite.handler([DATA_AT, 1, LARGE, stream]);
    } },
    LZCopy: { path: 'C:\\work\\a.lz', full: -4 >>> 0, done: LARGE, prepare: p=>{
        const fns = createLzFunctions(p.host);
        const open = (/** @type {string} */ name, /** @type {number} */ style)=>
            fns.LZOpenFileA.handler([p.text(name), 0x8000, style]);
        const from = open('C:\\work\\source', 0);
        const to = open('C:\\work\\a.lz', 0x1000);
        return ()=>fns.LZCopy.handler([from, to]);
    } },
    VerInstallFile: { path: 'C:\\work\\a.ver', full: 0x100, done: 0, prepare: p=>{
        const fns = /** @type {any} */ (createVersionFunctions(p.host));
        const [from, to, folder] = ['source', 'a.ver', 'C:\\work'].map(p.text);
        return ()=>fns.VerInstallFileA.handler([1, from, to, folder, folder, 0, 0, 0]);
    } },
    SfpInstallCatalog: { path: 'C:\\WINDOWS\\system32\\CatRoot'
        + '\\{F750E6C3-38EE-11D1-85E5-00C04FC295EE}\\source', full: ERROR_DISK_FULL, done: 0,
    prepare: p=>{
        const fns = /** @type {any} */ (createSfcFunctions(p.host));
        const name = p.text('C:\\work\\source');
        return ()=>fns.SfpInstallCatalog.handler([name, 0]);
    } },
    WritePrivateProfileString: { path: 'C:\\work\\a.ini', kept: true, full: [0, ERROR_DISK_FULL],
        done: 1, prepare: p=>{
            const fns = /** @type {any} */ (createProfileFunctions(p.host));
            const args = ['Section', 'Key', 'v'.repeat(LARGE / 2), 'C:\\work\\a.ini'];
            p.memory.set(DATA.subarray(0, LARGE / 2), DATA_AT);
            p.memory[DATA_AT + LARGE / 2] = 0;
            const [section, key, , path] = args.map((value, at)=>(at === 2 ? 0 : p.text(value)));
            return ()=>errorOf(p, fns.WritePrivateProfileStringA.handler(
                [section, key, DATA_AT, path]));
        } },
    RegSaveKey: { path: 'C:\\work\\a.hiv', full: ERROR_DISK_FULL, done: 0, prepare: p=>{
        const fns = registry(p);
        const path = p.text('C:\\work\\a.hiv');
        return ()=>fns.RegSaveKeyA.handler([HKEY_LOCAL_MACHINE, path, 0]);
    } },
    BackupEventLog: { path: 'C:\\work\\a.evt', full: [0, ERROR_DISK_FULL], done: 1, prepare: p=>{
        const fns = /** @type {any} */ (createEventLogFunctions({ ...p.host, now: ()=>1000,
            computerName: 'HOST' }));
        const log = fns.OpenEventLogA.handler([0, p.text('System')]);
        const path = p.text('C:\\work\\a.evt');
        return ()=>errorOf(p, fns.BackupEventLogA.handler([log, path]));
    } },
    'a shell link': { path: 'C:\\work\\a.lnk', kept: true, full: false, done: true, prepare: p=>
        ()=>writeShellLink(p.files, 'C:\\work\\a.lnk', { target: 'C:\\work\\source',
            description: 'd'.repeat(20000) }) },
    'an internet shortcut': { path: 'C:\\work\\a.url', kept: true, full: 0x80070070 | 0, done: 0,
        prepare: p=>{
            const object = /** @type {any} */ (createInternetShortcut(p.host)());
            /** @param {string} name @param {number[]} args */
            const call = (name, args)=>object.interfaces
                .flatMap((/** @type {any} */ face)=>face.methods)
                .find((/** @type {any} */ method)=>method.name === name).invoke(object, args);
            p.guest.writeAnsi(DATA_AT, `http://a/${'b'.repeat(1500)}`);
            assert.equal(call('SetURL', [DATA_AT, 0]), 0);
            p.guest.writeWide(DATA_AT, 'C:\\work\\a.url');
            return ()=>call('Save', [DATA_AT, 1]);
        } },
    SHFileOperation: { path: 'C:\\work\\a.copy', full: ERROR_DISK_FULL, done: 0, prepare: p=>
        ()=>runFileOperation({ volume: p.files }, { func: 2, from: ['C:\\work\\source'],
            to: ['C:\\work\\a.copy'], flags: 0x614 }) },
    mmioWrite: { path: 'C:\\work\\a.riff', full: -1, done: LARGE, prepare: p=>{
        const fns = /** @type {any} */ (createMmioFunctions({ ...p.host,
            handles: fileHandles() }));
        const file = fns.mmioOpenA.handler([p.text('C:\\work\\a.riff'), 0, 0x1002]);
        assert.notEqual(file, 0);
        return ()=>fns.mmioWrite.handler([file, DATA_AT, LARGE]) | 0;
    } },
    'an installer file': { path: 'C:\\work\\a.cfg', kept: true, full: false, done: true,
        prepare: p=>()=>writeFile(p.files, 'C:\\work\\a.cfg', DATA) },
    'an installer copy': { path: 'C:\\work\\a.dup', full: false, done: true,
        prepare: p=>()=>copyFile(p.files, 'C:\\work\\source', 'C:\\work\\a.dup') },
    'an installer stream': { path: 'C:\\work\\a.ico', full: false, done: true, prepare: p=>
        ()=>copyStream(p.files, { streamSize: ()=>LARGE,
            readStreamRange: async(_name, at, length)=>DATA.subarray(at, at + length) },
        'Icon.a', 'C:\\work\\a.ico') },
};

/** What a call answered and the last error, or its answer alone where it did what it was asked. @param {Process} p @param {number} answer */
const errorOf = (p, answer)=>(answer === 0 ? [answer, p.errors.at(-1)] : answer);
/** @param {Process} p @param {number} answer */
const errnoOf = (p, answer)=>(answer === -1 ? [answer, p.errno.at(-1)] : answer);

/** The registry's functions, a hive large enough to need room of its own. @param {Process} p */
function registry(p){
    const hive = createHive();
    hive.setValue(hive.create(/** @type {any} */ (hive.root(HKEY_LOCAL_MACHINE)), 'Software').key, 'large', 3,
        new Uint8Array(0x4000));
    return /** @type {any} */ (createRegistryFunctions({ ...p.host,
        hive: createRegistryService(hive) }));
}

/** The table mmio files its handles in, by number. */
function fileHandles(){
    /** @type {Map<number, any>} */
    const table = new Map();
    return { open: (/** @type {any} */ file)=>{
        table.set(table.size + 4, file);
        return table.size + 3;
    }, file: (/** @type {number} */ handle)=>table.get(handle) ?? null,
    close: (/** @type {number} */ handle)=>table.delete(handle) };
}

/** @param {Process} p @param {string} path @param {number} flags */
function opened(p, path, flags){
    const host = { ...p.host, handles: undefined };
    const fns = /** @type {Record<string, any>} */ (createIoFunctions(host,
        createDescriptors(host)));
    const fd = fns._open.handler([p.text(path), flags, 0x180]);
    assert.ok(fd > 2, path);
    return { fns, fd };
}

/** `_write` of the data through a descriptor opened with `flags`. @param {Process} p @param {number} flags */
function crt(p, flags){
    const path = flags & 0x40000 ? 'C:\\work\\a.u8' : flags & 0x4000 ? 'C:\\work\\a.txt'
        : 'C:\\work\\a.bin';
    const { fns, fd } = opened(p, path, flags);
    return ()=>errnoOf(p, fns._write.handler([fd, DATA_AT, LARGE]));
}

for (const [name, { path, kept, full, done, prepare }] of Object.entries(WRITERS))
{
    for (const width of /** @type {const} */ ([4, 8]))
    {
        test(`${name} on a full disk, ${width * 8}-bit`, async t=>{
            const p = await process(width);
            t.after(()=>filesystemModule.dispose());
            const original = Uint8Array.of(0x5b, 0x5a, 0x5d, 0x0d, 0x0a);
            p.put('C:\\work\\source', DATA);
            p.memory.set(DATA, DATA_AT);
            if (kept)
            {
                p.put(path, original);
            }
            const write = prepare(p);
            p.fill();
            assert.deepEqual(await write(), full, 'the code of a full disk');
            assert.deepEqual(p.bytesOf('C:\\work\\source'), DATA, 'the rest still reads');
            if (kept)
            {
                assert.deepEqual(p.bytesOf(path), original, 'the file as it was');
            }
            p.empty();
            assert.deepEqual(await write(), done, 'done once there is room');
            assert.ok(/** @type {Uint8Array} */ (p.bytesOf(path)).length > original.length);
        });
    }
}

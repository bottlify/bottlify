/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What createApp wires that the module graph deliberately does not express.
 * Only the parts that can be exercised without an engine are here.
 */

import { trackedRun } from './system/byte-range.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Level } from './layers/log/internal/journal.js';
import { createDoorbell, NoRoom, openDoorbell } from '@bottlify/cellar';
import { testPageFile } from './process/page-file.fixture.js';
import {
    pacedYield, pageIsHidden, timedWait, divergenceReporter, pagePacing, napOn,
    PAGE_YIELD_MS, PENDING_YIELD_MS, relocatablePrefix, jumpBytes, feedFilmSound,
    createFilmAudio, filmSoundOwed, heapBaseOf, heapSizeFor, spaceAbove, placeMainStack,
    stackReserveOf, shippedLibraryReader, areaOf, answeredByEngine, mapShippedLibraries, createApp,
    runProcessId, runMemoryOf, flatBytesOf, cacheFloorOf,
    withCpuSetup, withoutFaultingTailCalls, tailCallsFault, mobileOrSafari, automaticCores,
    translatorsBeside,
} from './app.js';
import { defaultMemorySize } from './layers/cpu/machine.js';
import {
    createGuestView, createKernelGl, resolveOpenglEntry,
} from './process/sidecar.js';
import { idleWait, answeringWhile } from './process/run-waits.js';
import { bytesPerAwait, bytesPerCall } from '../../../tools/fixtures/allocation.mjs';
import { allocateCleared, RESOURCE_ALIGNMENT } from './process/process-layout.js';
import {
    resourceLookup, compatibilityOf, versionResourceOf, LibraryImage,
} from './process/image-resources.js';
import { journalEvents } from './process/system-host.js';
import { liveDumpOf } from './process/live-dump.js';
import {
    groupBlocks, inParallel, withWindow, refetchedIn, windowFor,
    NEAR_ROUND_TRIP_MS, READ_AHEAD_BYTES, retryingFetch,
} from './process/bundle-mount.js';
import {
    fixedLibraryPath, searchedDirectories, startDirectoryOf, libraryCandidates,
    withLibraryExtension, pathDirectories, moduleKeyOf, createMissingImports, describeEvent,
    placeLibrary, missingImportCall, readWholeFile, WHOLE_READ_BYTES,
} from './process/libraries.js';
import { RUN_CACHE_BYTES } from './layers/cache/account.js';
import { createResourceFunctions } from './layers/win32/kernel32/resources.js';
import { guestOver, splitGuestOver } from './layers/win32/common/guest.fixture.js';
import { guestFields } from './system/port.js';
import { createHeapAllocator } from './layers/win32/kernel32/heap.js';
import { writeBundle } from './bundle-node.js';
import { openBundle } from './layers/filesystem/internal/bundle/format.js';
import { createBundleSource } from './layers/filesystem/internal/bundle/source.js';
import { createBlockCache } from './layers/filesystem/internal/bundle/cache.js';
import { createEvents } from './events.js';
import { filesystemModule } from './layers/filesystem/module.js';
import { createMemoryStore } from './layers/filesystem/internal/memory-store.fixture.js';
import { planDependencies } from './layers/loader/internal/dependencies.js';
import { mapImage } from './layers/loader/internal/image.js';
import { fileBytes, parsePe } from './layers/loader/internal/pe.js';
import { createAccessors } from './layers/memory/internal/accessors.js';
import { Access, RegionKind, createRegionMap } from './layers/memory/internal/regions.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { findResource, RT_STRING } from './layers/loader/internal/resources.js';
import { buildImage, buildResources } from './layers/loader/internal/resources.test.js';
import { logHost } from './layers/log/testing.fixture.js';
import { openRunCache } from './process/run-cache.js';
import { putBlock } from './layers/filesystem/internal/bundle/cache.fixture.js';
import { fromRead } from './bundle-fetch.fixture.js';


/** Fast enough that a test does not pay for the backoff it is checking. */
const QUICK = { attempts: 4, baseDelayMs: 1, maxDelayMs: 4 };

/** Records what the fetch reported, in order. */
function recording(){
    const events = createEvents();
    /** @type {any[]} */
    const seen = [];
    events.on('bundle-retry', (/** @type {any} */ e)=>{
        seen.push(['retry', e.attempt, e.reason]);
    });
    events.on('bundle-unavailable', (/** @type {any} */ e)=>{
        seen.push(['unavailable', e.attempts, e.reason]);
    });
    return { events, seen };
}

test('a fetch that fails and then works is not a failed fetch', async()=>{
    const { events, seen } = recording();
    let calls = 0;
    const fetch = retryingFetch({
        events,
        retry: QUICK,
        fetch: async(/** @type {number} */ offset, /** @type {any[]} */ places)=>{
            calls++;
            if (calls < 3)
            {
                throw new Error('connection reset');
            }
            places[0].fill(0x41);
        },
    });

    const bytes = new Uint8Array(8);
    await fetch(1024, [bytes]);
    assert.deepEqual(bytes, new Uint8Array(8).fill(0x41));
    assert.equal(calls, 3);
    assert.deepEqual(seen, [
        ['retry', 1, 'connection reset'],
        ['retry', 2, 'connection reset'],
    ], 'each attempt that failed was reported, and the one that worked was not');
});

test('a range that comes back short is a glitch, not an answer', async()=>{
    // The case worth having a test for: a proxy that closes early answers with
    // fewer bytes and no error, so nothing but the length says anything is
    // wrong -- and those bytes would otherwise land in a guest's file.
    const { events } = recording();
    let calls = 0;
    const fetch = retryingFetch({
        events,
        retry: QUICK,
        fetch: fromRead((offset, length)=>{
            calls++;
            return new Uint8Array(calls < 2 ? length - 1 : length);
        }),
    });

    await fetch(0, [new Uint8Array(16)]);
    assert.equal(calls, 2, 'the truncated answer was refused and asked for again');
});

test('bytes that arrive damaged are asked for again, not handed on', async()=>{
    // The checksum is checked inside the retry rather than by the caller,
    // because damage is exactly what a retry is for. Checked outside, a bad
    // block could only become an error -- and a bad block that got through
    // would go into the guest's files and stay in the cache after a reload.
    const { events, seen } = recording();
    let calls = 0;
    const fetch = retryingFetch({
        events,
        retry: QUICK,
        fetch: async(/** @type {number} */ offset, /** @type {any[]} */ places)=>{
            calls++;
            places[0].fill(calls < 3 ? 0xff : 0x01);
        },
    });

    const bytes = new Uint8Array(4);
    await fetch(0, [bytes], ()=>(bytes[0] === 0x01 ? null : 'checksum'));
    assert.deepEqual(bytes, new Uint8Array(4).fill(0x01));
    assert.equal(calls, 3);
    assert.deepEqual(seen.map(e=>e[2]), ['checksum', 'checksum']);
});

test('giving up says how many times it tried and why it stopped', async()=>{
    const { events, seen } = recording();
    const fetch = retryingFetch({
        events,
        retry: QUICK,
        fetch: async()=>{
            throw new Error('offline');
        },
    });

    await assert.rejects(()=>fetch(4096, [new Uint8Array(32)]),
        /did not arrive in 4 attempts: offline/);
    assert.deepEqual(seen.at(-1), ['unavailable', 4, 'offline'],
        'the last thing reported is the one a caller would act on');
    assert.equal(seen.filter(e=>e[0] === 'retry').length, 3,
        'three waits between four attempts, not four');
});

/**
 * Blocks laid out back to back from `at`, as the container lays them out.
 *
 * @param {number} at @param {number} count @param {number} [packed]
 */
function run(at, count, packed = 1000){
    return Array.from({ length: count }, (unused, step)=>({
        index: step, offset: at + step * packed, packed,
    }));
}

test('a run of blocks is one request, not one request each', ()=>{
    // The number that decides how long a large read takes, and the reason the
    // block size is not that number: blocks sit back to back in file order.
    const groups = groupBlocks(run(0, 400));

    assert.equal(groups.length, 1);
    assert.equal(groups[0].start, 0);
    assert.equal(groups[0].end, 400 * 1000);
    assert.equal(groups[0].blocks.length, 400);
});

test('a request does not grow past what a failed one would cost', ()=>{
    // Eight blocks at the default size are two requests. The cap has to fall
    // between blocks and never through one: half a block in a request could not
    // be checked against its checksum, since the checksum covers the whole.
    const groups = groupBlocks(run(0, 8, 1 << 22));

    assert.equal(groups.length, 2);
    assert.equal(groups[0].end - groups[0].start, 16 << 20);
    assert.equal(groups[0].blocks.length, 4, 'four whole blocks, not three and a half');
    assert.equal(groups[1].blocks.length, 4);
});

test('the turn after a wait on the event loop goes there again for nothing the wait was there for',
    async()=>{
        let now = 0;
        let posted = false;
        const paced = pacedYield({ macrotask: async()=>{}, now: ()=>now, intervalMs: 4,
            signalled: ()=>posted });
        const nothing = { suspended: 0, fetching: 0, idlers: 0, spun: 0 };
        for (const pending of [{ spun: 1 }, { suspended: 1, spun: 1 }, { fetching: 1, spun: 1 },
            { suspended: 1 }, { fetching: 1 }])
        {
            now += PENDING_YIELD_MS;
            paced.waited();
            assert.equal(paced.yield({ ...nothing, ...pending }), null, JSON.stringify(pending));
            assert.ok(paced.yield({ ...nothing, ...pending }), 'the one after it does');
            paced.resumed();
        }
        paced.waited();
        posted = true;
        assert.ok(paced.yield(nothing), 'a message heard is taken');
        posted = false;
        now += 4;
        paced.waited();
        assert.ok(paced.yield(nothing), 'and the interval holds, however many the waits');
    });

test('a small gap is downloaded again rather than paid for in a round trip', ()=>{
    const near = [
        { index: 0, offset: 0, packed: 1000 },
        { index: 2, offset: 1000 + (64 << 10), packed: 1000 },
    ];
    assert.equal(groupBlocks(near).length, 1, 'a 64 KiB gap is bridged');

    const far = [
        { index: 0, offset: 0, packed: 1000 },
        { index: 9, offset: 1000 + (512 << 10), packed: 1000 },
    ];
    assert.equal(groupBlocks(far).length, 2, 'half a mebibyte is not');
});

test('a lone miss becomes its aligned window, minus what is already here', ()=>{
    // A miss costs a round trip whatever its size, so the request is the
    // two-mebibyte window of the container the miss falls in: blocks 8..15 at
    // a quarter mebibyte each, wherever in the window the miss was.
    const layout = run(0, 40, 256 << 10);
    const bundle = { block: (/** @type {number} */ index)=>layout[index], blockCount: 40 };
    const resident = (/** @type {number} */ index)=>index === 9 || index === 14;

    const widened = withWindow([layout[11]], bundle, resident);

    assert.deepEqual(widened.map(block=>block.index), [8, 10, 11, 12, 13, 15]);
    assert.ok(widened.filter(block=>block.index !== 11).every(block=>block.ahead === true));
    assert.equal(groupBlocks(widened).length, 3,
        'a resident block wider than a bridged gap splits the request, and is not fetched again');
    assert.equal(groupBlocks(withWindow([layout[11]], bundle, ()=>false)).length, 1,
        'with nothing resident, the window is one request');
});

test('a window at the end is clipped, and two misses in one window are one request', ()=>{
    const layout = run(0, 11, 256 << 10);
    const bundle = { block: (/** @type {number} */ index)=>layout[index], blockCount: 11 };

    const clipped = withWindow([layout[9]], bundle, ()=>false);
    assert.deepEqual(clipped.map(block=>block.index), [8, 9, 10]);

    const pair = withWindow([layout[1], layout[6]], bundle, ()=>false);
    assert.deepEqual(pair.map(block=>block.index), [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.equal(groupBlocks(pair).length, 1);
});

test('a window takes only the blocks laid beside the miss in the container', ()=>{
    // An installation's bottle: blocks 0..3 written last, at the container's
    // end, and blocks 4..7 -- a file that arrived first -- at its start. A miss
    // on block 4 is in the first window, and so by offset is nothing below it.
    const head = run(40, 4, 256 << 10);
    const tail = run(64 << 20, 4, 256 << 10);
    const layout = [...tail, ...head].map((block, index)=>({ ...block, index }));
    const bundle = { block: (/** @type {number} */ index)=>layout[index], blockCount: 8 };

    assert.deepEqual(withWindow([layout[4]], bundle, ()=>false).map(block=>block.index),
        [4, 5, 6, 7], 'took blocks 0..3 from 64 MiB away before');
    assert.deepEqual(withWindow([layout[3]], bundle, ()=>false).map(block=>block.index),
        [0, 1, 2, 3]);
});

test('the window does not begin before an unaligned first block', ()=>{
    // Blocks start after the container's header, so the first window is short
    // by that much and no block before index zero is asked for.
    const layout = run(4096, 4, 256 << 10);
    const bundle = { block: (/** @type {number} */ index)=>layout[index], blockCount: 4 };

    assert.deepEqual(withWindow([layout[2]], bundle, ()=>false).map(block=>block.index),
        [0, 1, 2, 3]);
    assert.deepEqual(withWindow([], bundle, ()=>false), []);
});

test('a request is charged for every resident block inside its span', ()=>{
    // Whether named or bridged over as a gap, a resident block inside a range
    // request is downloaded twice, and that is the number that has to be zero.
    const layout = run(0, 10, 1000);
    const bundle = { block: (/** @type {number} */ index)=>layout[index] };
    const group = { start: 2000, end: 7000, blocks: [layout[2], layout[4], layout[6]] };
    const resident = (/** @type {number} */ index)=>index === 3 || index === 6 || index === 8;

    assert.deepEqual(refetchedIn(group, bundle, resident), { blocks: 2, bytes: 2000 },
        'the bridged block and the named one, not the one outside the span');
    assert.deepEqual(refetchedIn({ blocks: [] }, bundle, resident), { blocks: 0, bytes: 0 });
});

test('requests overlap, but only so many at a time', async()=>{
    let running = 0;
    let peak = 0;
    /** @type {number[]} */
    const done = [];

    await inParallel([1, 2, 3, 4, 5, 6, 7, 8], 3, async item=>{
        running++;
        peak = Math.max(peak, running);
        await new Promise(resolve=>setTimeout(resolve, 5));
        running--;
        done.push(item);
    });

    assert.equal(peak, 3, 'three at once, not eight and not one');
    assert.deepEqual(done.sort((a, b)=>a - b), [1, 2, 3, 4, 5, 6, 7, 8]);
});

const IMAGE = 'C:\\App\\Game.exe';

test('a program starts in its own directory, and at the root the backslash stays', ()=>{
    // `C:` alone names the drive's current directory, not its root.
    assert.equal(startDirectoryOf(IMAGE), 'C:\\App');
    assert.equal(startDirectoryOf('C:\\Install\\Disc\\Setup.exe'), 'C:\\Install\\Disc');
    assert.equal(startDirectoryOf('C:\\app.exe'), 'C:\\');
    assert.equal(startDirectoryOf('C:/App/Game.exe'), 'C:/App');
});

test('a bare library name fixes no place: it is searched for', ()=>{
    assert.equal(fixedLibraryPath('Storm.dll', 'C:\\App'), null);
});

test('a name that already says where it is, is taken as given', ()=>{
    // Prefixing a qualified name again asks for C:\\App\\C:\\App\\..., which is not
    // there -- and the library is reported missing while sitting exactly where
    // it was asked for.
    assert.equal(fixedLibraryPath('C:\\App\\Storm.dll'), 'C:\\App\\Storm.dll');
    assert.equal(fixedLibraryPath('D:\\Other\\Plug.dll'), 'D:\\Other\\Plug.dll');
    assert.equal(fixedLibraryPath('C:/App/Storm.dll'), 'C:/App/Storm.dll',
        'a program is free to use forward slashes, and Windows accepts them');
    assert.equal(fixedLibraryPath('\\App\\Storm.dll'), '\\App\\Storm.dll',
        'root-relative is qualified too');
});

test('a drive-relative or dot-relative name starts at the current directory', ()=>{
    assert.equal(fixedLibraryPath('C:1\\x.dll', 'C:\\Temp\\'), 'C:\\Temp\\1\\x.dll',
        'the current directory of its own drive');
    assert.equal(fixedLibraryPath('D:x.dll', 'C:\\Temp'), 'D:\\x.dll',
        'another drive\'s root, the only current directory known there');
    assert.equal(fixedLibraryPath('.\\x.dll', 'C:\\Temp'), 'C:\\Temp\\.\\x.dll');
    assert.equal(fixedLibraryPath('..\\x.dll', 'C:\\Temp'), 'C:\\Temp\\..\\x.dll');
});

test('a relative name with a directory in it is searched for as a bare one is', ()=>{
    // LoadLibrary("1\\x.dll") with the current directory holding 1\x.dll
    // finds it there, after the program's and the system's directories.
    assert.equal(fixedLibraryPath('plugins\\Sound.dll', 'C:\\Temp'), null);
});

test('a resource is addressed relative to the module its instance names', ()=>{
    // LockResource adds a resource's RVA to its module's base. Without the
    // base a program was handed the RVA as a pointer, which is inside the
    // first 64 KiB and mapped by nothing.
    const main = { base: 0x00400000, file: null };
    const library = { base: 0x10000000, file: null };
    const lookup = resourceLookup(()=>main, new Map([[library.base, library]]));

    assert.equal(lookup.moduleBase(0), 0x00400000, 'zero is the running program');
    assert.equal(lookup.moduleBase(0x10000000), 0x10000000);
    assert.equal(lookup.moduleBase(0x12345678), 0, 'an instance that names nothing');
    assert.equal(lookup.findResource(0x12345678, 5, 107), null);
    assert.equal(lookup.loadString(0, 1), null, 'a module without its file has no resources');
});

test('a mapped module\'s strings are read where it lies, as its own code left them', ()=>{
    /** @param {string} text */
    const bundle = text=>Uint8Array.from([text.length, 0,
        ...[...text].flatMap(unit=>[unit.charCodeAt(0), 0]), ...new Array(30).fill(0)]);
    const { bytes, image } = buildImage(buildResources([{ type: RT_STRING,
        names: [{ name: 1, langs: [{ lang: 0x409, data: [...bundle('on disk!')] }] }] }]));
    const found = /** @type {{ rva: number, size: number }} */ (
        findResource(bytes, image, RT_STRING, 1));
    const library = { base: 0x10000000, file: bytes, image };
    const unpacked = bundle('unpacked');
    const lookup = resourceLookup(()=>null, new Map([[library.base, library]]), new Map(),
        (address, length)=>(address === library.base + found.rva
            ? unpacked.subarray(0, length) : new Uint8Array(length)));
    assert.equal(lookup.loadString(library.base, 0), 'unpacked', 'memory, not the file');
    assert.equal(lookup.loadString(library.base, 1), null, 'an empty slot is absent');
    assert.equal(resourceLookup(()=>null, new Map([[library.base, library]]))
        .loadString(library.base, 0), 'on disk!', 'with no memory to read, the file');
});

/**
 * A library whose only section holds one resource: RCDATA 1, four bytes, at
 * RVA 0x1058 and file offset 0x258 -- two different numbers, so a lookup that
 * mixes them up lands somewhere else.
 */
function resourceLibrary(){
    const bytes = new Uint8Array(0x260);
    const view = new DataView(bytes.buffer);
    const put = (/** @type {number} */ at, /** @type {number} */ value)=>
        view.setUint32(at, value, true);
    view.setUint16(0, 0x5a4d, true); //              "MZ"
    put(0x3c, 0x80);
    put(0x80, 0x4550); //                             "PE\0\0"
    view.setUint16(0x84, 0x014c, true); //           i386
    view.setUint16(0x86, 1, true); //                one section
    view.setUint16(0x94, 224, true);
    view.setUint16(0x96, 0x2102, true); //           a DLL
    view.setUint16(0x98, 0x010b, true); //           PE32
    put(0x98 + 28, 0x10000000); //                    ImageBase
    put(0x98 + 32, 0x1000); //                        SectionAlignment
    put(0x98 + 56, 0x2000); //                        SizeOfImage
    put(0x98 + 60, 0x200); //                         SizeOfHeaders
    put(0x98 + 92, 16);
    put(0x98 + 96 + 2 * 8, 0x1000); //                the resource directory
    put(0x98 + 96 + 2 * 8 + 4, 0x60);
    bytes.set([...'.rsrc'].map(ch=>ch.charCodeAt(0)), 0x178);
    put(0x178 + 8, 0x60);
    put(0x178 + 12, 0x1000);
    put(0x178 + 16, 0x60);
    put(0x178 + 20, 0x200);
    // Type 10, then name 1, then language 0x409, then the data entry.
    view.setUint16(0x200 + 14, 1, true);
    put(0x200 + 16, 10);
    put(0x200 + 20, 24 | 0x80000000);
    view.setUint16(0x200 + 24 + 14, 1, true);
    put(0x200 + 40, 1);
    put(0x200 + 44, 48 | 0x80000000);
    view.setUint16(0x200 + 48 + 14, 1, true);
    put(0x200 + 64, 0x409);
    put(0x200 + 68, 72);
    put(0x200 + 72, 0x1058);
    put(0x200 + 76, 4);
    bytes.set([0xca, 0xfe, 0xf0, 0x0d], 0x258);
    return bytes;
}

/**
 * A program whose only resource is its manifest (RT_MANIFEST 1, the one
 * CreateProcess reads) and whose PE header names an operating system version.
 *
 * @param {Uint8Array | null} manifest  Absent, the resource is RCDATA instead.
 * @param {number} major @param {number} minor
 */
function manifestProgram(manifest, major, minor){
    const data = manifest ?? Uint8Array.of(0xca, 0xfe, 0xf0, 0x0d);
    const bytes = new Uint8Array(0x258 + data.length);
    const view = new DataView(bytes.buffer);
    const put = (/** @type {number} */ at, /** @type {number} */ value)=>
        view.setUint32(at, value, true);
    view.setUint16(0, 0x5a4d, true);
    put(0x3c, 0x80);
    put(0x80, 0x4550);
    view.setUint16(0x84, 0x014c, true);
    view.setUint16(0x86, 1, true);
    view.setUint16(0x94, 224, true);
    view.setUint16(0x96, 0x0102, true); //           an executable
    view.setUint16(0x98, 0x010b, true);
    put(0x98 + 28, 0x00400000);
    put(0x98 + 32, 0x1000);
    view.setUint16(0x98 + 40, major, true); //       MajorOperatingSystemVersion
    view.setUint16(0x98 + 42, minor, true);
    put(0x98 + 56, 0x2000);
    put(0x98 + 60, 0x200);
    put(0x98 + 92, 16);
    put(0x98 + 96 + 2 * 8, 0x1000);
    put(0x98 + 96 + 2 * 8 + 4, 0x58 + data.length);
    bytes.set([...'.rsrc'].map(ch=>ch.charCodeAt(0)), 0x178);
    put(0x178 + 8, 0x58 + data.length);
    put(0x178 + 12, 0x1000);
    put(0x178 + 16, 0x58 + data.length);
    put(0x178 + 20, 0x200);
    view.setUint16(0x200 + 14, 1, true);
    put(0x200 + 16, manifest ? 24 : 10);
    put(0x200 + 20, 24 | 0x80000000);
    view.setUint16(0x200 + 24 + 14, 1, true);
    put(0x200 + 40, 1);
    put(0x200 + 44, 48 | 0x80000000);
    view.setUint16(0x200 + 48 + 14, 1, true);
    put(0x200 + 64, 0x409);
    put(0x200 + 68, 72);
    put(0x200 + 72, 0x1058);
    put(0x200 + 76, data.length);
    bytes.set(data, 0x258);
    return bytes;
}

// Before the one below: the decoder asks its host once whether it takes shared memory.
test('a manifest in shared memory is read where a decoder takes plain bytes alone', async t=>{
    // A child's image is in shared memory. A browser's TextDecoder refuses it; Node's does not.
    const native = TextDecoder.prototype.decode;
    t.mock.method(TextDecoder.prototype, 'decode',
        /** @this {TextDecoder} @param {any} [input] @param {TextDecodeOptions} [options] */
        function(input, options){
            if ((input?.buffer ?? input) instanceof SharedArrayBuffer)
            {
                throw new TypeError('The provided ArrayBufferView value must not be shared.');
            }
            return native.call(this, input, options);
        });
    const id = '8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a';
    const text = `<assembly><supportedOS Id="{${id}}"/></assembly>`;
    const image = manifestProgram(new TextEncoder().encode(text), 6, 0);
    const shared = new Uint8Array(new SharedArrayBuffer(image.length));
    shared.set(image);
    assert.deepEqual(compatibilityOf(shared).supportedOS, [id]);
});

test('a program says what Windows it knows through its manifest and its PE header', ()=>{
    // Windows 10 answers a program's version calls from these two
    // (versions.js's reportedVersion), so they are read from the program's
    // own image, the way CreateProcess reads them.
    const WINDOWS_10 = '8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a';
    const WINDOWS_7 = '35138b9a-5d96-4fbd-8e2d-a2440225f93a';
    const text = '<?xml version="1.0" encoding="UTF-8"?><assembly><compatibility><application>'
        + `<supportedOS Id="{${WINDOWS_7}}"/><supportedOS Id="{${WINDOWS_10}}"/>`
        + '</application></compatibility></assembly>';
    const image = manifestProgram(new TextEncoder().encode(text), 6, 0);
    assert.deepEqual(compatibilityOf(fileBytes(image)), compatibilityOf(image));
    // As a program a program starts is read: where it lies in the run's memory.
    const lying = new Uint8Array(new SharedArrayBuffer(image.length));
    lying.set(image);
    assert.deepEqual(compatibilityOf(lying), compatibilityOf(image));
    assert.deepEqual(compatibilityOf(image),
        { supportedOS: [WINDOWS_7, WINDOWS_10], imageVersion: { major: 6, minor: 0 } });

    const utf16 = new Uint8Array(2 + text.length * 2);
    utf16.set([0xff, 0xfe]);
    [...text].forEach((character, index)=>{
        utf16[2 + index * 2] = character.charCodeAt(0);
    });
    assert.deepEqual(compatibilityOf(manifestProgram(utf16, 5, 1)).supportedOS,
        [WINDOWS_7, WINDOWS_10], 'a manifest written in UTF-16 says the same');

    assert.deepEqual(compatibilityOf(manifestProgram(null, 4, 0)),
        { supportedOS: [], imageVersion: { major: 4, minor: 0 } }, 'no manifest at all');
});

test('a Windows that is not one of the four is refused before anything is built', async()=>{
    // A launcher passes what a manifest said, which no type checks.
    const options = /** @type {any} */ ({ executable: new Uint8Array(0), windows: 'win98' });
    await assert.rejects(createApp(options),
        /unknown Windows version "win98": the choices are win2000, winxp, win7, win10/);
});

test('a run whose processes could not be spaces of its memory is refused, saying why', async()=>{
    // Every process is a space of the run's memory, which holds 16 GiB at most: no
    // process is given a memory of its own instead.
    const executable = new Uint8Array(0);
    await assert.rejects(createApp({ executable, memorySize: 2 ** 35 }),
        /a bottle of 32 GiB: the run's memory, every process's RAM, holds 16 GiB at most/);
    for (const cpu of [{ space: false }, { space: true }, { grow: false },
        { guestCharge: 'length' }])
    {
        await assert.rejects(createApp(/** @type {any} */ ({ executable, cpu })),
            /unknown option cpu\.(space|grow|guestCharge): it was removed - every process is a space/,
            JSON.stringify(cpu));
    }
});

test('a graphics choice nobody knows is refused before anything is built', async()=>{
    const options = /** @type {any} */ ({ executable: new Uint8Array(0), graphicsApi: 'glide' });
    await assert.rejects(createApp(options),
        /unknown graphics choice "glide": the choices are directx7, directx8, directx9, directx10, directx11, opengl/);
});

test('a library loaded as data answers for its resources by the handle it was given', ()=>{
    // LoadLibraryEx hands out a data file's base with a low bit set -- one for
    // a view of the file as it lies on disk, two for one laid out as an image
    // -- and FindResource, LoadResource and the rest take that handle. In the
    // file's own layout a resource is at its file offset from the base, not at
    // its RVA.
    const file = resourceLibrary();
    const image = parsePe(file);
    const flat = { base: 0x10000000, file, image, flat: true };
    const laidOut = { base: 0x10100000, file, image, flat: false };
    const lookup = resourceLookup(()=>null, new Map(),
        new Map([[0x10000001, flat], [0x10100002, laidOut]]));

    assert.equal(lookup.moduleBase(0x10000001), 0x10000000);
    assert.equal(lookup.findResource(0x10000001, 10, 1)?.rva, 0x258);
    assert.equal(lookup.moduleBase(0x10100002), 0x10100000);
    assert.equal(lookup.findResource(0x10100002, 10, 1)?.rva, 0x1058);
    assert.equal(lookup.moduleBase(0x10000000), 0, 'the base alone names no module');
    assert.equal(lookup.findResource(0x10000003, 10, 1), null, 'nor does another low bit');
});

test('live resource fields and string bundles can straddle guest frames', ()=>{
    const data = [2, 0, 0x16, 4, 0x31, 4];
    const resources = buildResources([{ type: RT_STRING,
        names: [{ name: 1, langs: [{ lang: 0x409, data }] }] }]);
    const { bytes, image } = buildImage(resources);
    const found = findResource(bytes, image, RT_STRING, 1);
    assert.ok(found);
    for (const flat of [false, true])
    {
        const base = 0x1_10000000;
        const start = flat ? 0x200 : 0x1000;
        const instance = base + (flat ? 1 : 2);
        /** @type {number} */
        const entry = base + start + found.entryOffset;
        /** @type {number} */
        const payload = base + start + found.rva - 0x1000;
        const memory = new Uint8Array(image.sizeOfImage);
        memory.set(resources, start);
        const guest = splitGuestOver(memory, 8,
            [base + start + 15, entry + 1, entry + 6, payload + 1, payload + 3], 0, base);
        guest.view = ()=>assert.fail('joined a resource directory');
        guest.snapshot = ()=>assert.fail('copied a string bundle');
        const module = { base, image, flat, fileSize: bytes.length };
        const lookup = resourceLookup(()=>null, new Map(), new Map([[instance, module]]),
            (address, length)=>guestFields(guest, address, length));
        assert.equal(lookup.resourceHandle(instance, RT_STRING, 1), entry);
        assert.equal(lookup.resourceValue(instance, entry, false), payload);
        assert.equal(lookup.resourceValue(instance, entry, true), data.length);
        assert.equal(lookup.listResources(instance).length, 1);
        assert.equal(lookup.loadString(instance, 0), 'Жб');
        guest.set16(payload + 2, 0x42f);
        assert.equal(lookup.loadString(instance, 0), 'Яб');
        guest.set16(payload, 99);
        assert.equal(lookup.loadString(instance, 0), null);
    }
});

test('resource lookup borrows only directory pages in both image layouts', ()=>{
    const file = resourceLibrary();
    const image = parsePe(file);
    image.sizeOfImage = 512 << 20;
    image.directories[2].size = 32 << 20;
    for (const flat of [false, true])
    {
        const base = 0x10000000;
        const module = { base, image, flat, fileSize: image.sizeOfImage };
        const handle = base + (flat ? 1 : 2);
        const start = flat ? 0x200 : 0x1000;
        let largest = 0;
        let gone = false;
        const lookup = resourceLookup(()=>null, new Map(), new Map([[handle, module]]),
            (address, length)=>{
                largest = Math.max(largest, length);
                if (gone || address !== base + start || length > 4096)
                {
                    throw new Error('an unrelated page');
                }
                return file.subarray(0x200);
            });
        assert.equal(lookup.findResource(handle, 10, 1)?.rva, start + 88);
        assert.equal(lookup.listResources(handle).length, 1);
        assert.ok(largest <= 4096);
        gone = true;
        assert.equal(lookup.findResource(handle, 10, 1), null);
        assert.deepEqual(lookup.listResources(handle), []);
    }
});

test('a bare name is looked for beside the executable, then where the system keeps its own', ()=>{
    // An installer puts a library it brought into the system directory and
    // loads it by bare name; a search that stops beside the executable
    // reports it missing the moment it was put in place.
    assert.deepEqual(libraryCandidates('cabinet.dll', IMAGE), [
        'C:\\App\\cabinet.dll', 'C:\\WINDOWS\\system32\\cabinet.dll',
        'C:\\WINDOWS\\cabinet.dll',
    ]);
    assert.deepEqual(libraryCandidates('C:\\Other\\x.dll', IMAGE), ['C:\\Other\\x.dll'],
        'a qualified name has one place');
    assert.deepEqual(libraryCandidates('plugins\\Sound.dll', IMAGE, 'C:\\Temp'), [
        'C:\\App\\plugins\\Sound.dll', 'C:\\WINDOWS\\system32\\plugins\\Sound.dll',
        'C:\\WINDOWS\\plugins\\Sound.dll', 'C:\\Temp\\plugins\\Sound.dll',
    ], 'a relative one with a directory in it is searched for, each place taking it after');
    assert.deepEqual(libraryCandidates('C:1\\x.dll', IMAGE, 'C:\\Temp'), ['C:\\Temp\\1\\x.dll'],
        'a drive-relative one has one place');
    // A setup that changes to a folder of its disc loads a helper there by
    // bare name: the current directory, after the system ones.
    assert.deepEqual(libraryCandidates('dsetup.dll', IMAGE, 'D:\\DirectX').at(-1),
        'D:\\DirectX\\dsetup.dll');
    assert.equal(libraryCandidates('dsetup.dll', IMAGE, 'C:\\App\\').length, 3,
        'the program\'s own directory is not searched twice');
    // A name the engine's table already answers: the program's own copy still
    // wins, the system's is the engine's.
    assert.deepEqual(libraryCandidates('d3dx9_24.dll', IMAGE, undefined, { ours: true }),
        ['C:\\App\\d3dx9_24.dll']);
    assert.deepEqual(libraryCandidates('d3dx9_24.dll', IMAGE, 'C:\\Windows\\System32', { ours: true,
        path: ['c:/windows/system32/', 'C:\\WINDOWS', 'C:\\windows\\syswow64', 'D:\\Tools'] }),
    ['C:\\App\\d3dx9_24.dll', 'D:\\Tools\\d3dx9_24.dll'], 'whichever road names its folder');
    assert.deepEqual(libraryCandidates('d3dx9_24.dll', IMAGE, undefined, { ours: true,
        only: ['C:\\App', 'C:\\WINDOWS\\system32\\'] }), ['C:\\App\\d3dx9_24.dll'], 'a flag too');
    assert.deepEqual(libraryCandidates('d3dx9_24.dll', 'C:\\WINDOWS\\system32\\tool.exe', undefined,
        { ours: true }), ['C:\\WINDOWS\\system32\\d3dx9_24.dll'], 'but beside the program');
});

test('a LOAD_LIBRARY_SEARCH_* search looks in its places alone, in the documented order', ()=>{
    const only = searchedDirectories({ application: true, user: ['E:\\Added'], system: true,
        from: 'D:\\Lib' }, IMAGE);
    assert.deepEqual(only, ['D:\\Lib', 'C:\\App', 'E:\\Added', 'C:\\WINDOWS\\system32\\']);
    assert.deepEqual(libraryCandidates('1\\x.dll', IMAGE, 'C:\\Temp', { only: [
        'C:\\WINDOWS\\system32\\'] }), ['C:\\WINDOWS\\system32\\1\\x.dll'],
    'not the current directory, not the program\'s');
    assert.deepEqual(libraryCandidates('C:\\Temp\\x.dll', IMAGE, 'C:\\Temp', { only: [] }),
        ['C:\\Temp\\x.dll'], 'a full path is its own place still');
    assert.equal(searchedDirectories(null, IMAGE), undefined, 'none: the standard search');
});

test('a library loaded with an altered search finds its imports beside it, then on PATH', ()=>{
    // LOAD_WITH_ALTERED_SEARCH_PATH: the loaded library's directory replaces
    // the program's for its own imports; the directories PATH names come last.
    assert.deepEqual(libraryCandidates('tier0.dll', IMAGE, 'C:\\App', {
        from: 'C:\\App\\bin\\', path: ['C:\\WINDOWS\\system32', 'C:\\App\\bin', 'D:\\Tools'],
    }), [
        'C:\\App\\bin\\tier0.dll', 'C:\\WINDOWS\\system32\\tier0.dll', 'C:\\WINDOWS\\tier0.dll',
        'C:\\App\\tier0.dll', 'D:\\Tools\\tier0.dll',
    ], 'each place once, case aside');
    assert.deepEqual(pathDirectories(' C:\\WINDOWS;;"C:\\Program Files\\X";bin;D:/y '),
        ['C:\\WINDOWS', 'C:\\Program Files\\X', 'D:/y'],
        'quotes off, empty and relative entries out');
    assert.deepEqual(pathDirectories(undefined), []);
});

test('a library name without an extension is looked for as a .dll', ()=>{
    // LoadLibrary appends the default extension when the name has none and
    // drops a trailing dot, which says the file has none.
    assert.equal(withLibraryExtension('rglsw'), 'rglsw.dll');
    assert.equal(withLibraryExtension('C:\\Game\\render'), 'C:\\Game\\render.dll');
    assert.equal(withLibraryExtension('plugins.d\\snd'), 'plugins.d\\snd.dll',
        'a dot in a directory is not the file\'s extension');
    assert.equal(withLibraryExtension('glide2x.dll'), 'glide2x.dll');
    assert.equal(withLibraryExtension('driver.drv'), 'driver.drv');
    assert.equal(withLibraryExtension('noext.'), 'noext');
});

test('a redistributable runtime is answered by the engine whoever brought a copy', ()=>{
    // A sound library loads its MPEG provider out of its own directory by full
    // path; the engine stands in for that runtime, so
    // the program's copy is not what loads -- run as emulated x86 it was a
    // third of the machine. A KnownDLL is answered the same way; any other
    // library the engine has a table for still loses to the program's file.
    const ours = answeredByEngine(['kernel32.dll'], ['Mp3dec.asi', 'ijl15.dll']);
    assert.equal(ours('C:\\App\\redist\\miles\\Mp3dec.asi'), true);
    assert.equal(ours('MP3DEC.ASI'), true);
    assert.equal(ours('ijl15'), true);
    assert.equal(ours('KERNEL32.dll'), true);
    assert.equal(ours('d3dx9_26.dll'), false, 'a runtime the program may bring its own of');
    assert.equal(ours('mss32.dll'), false, 'the sound library itself runs as shipped');
});

test('a library missing beside the program is read from system32', async()=>{
    // The runtime a title links against lives in `system32`, where its
    // installer's `DXSETUP` put it. A search that stopped beside the
    // executable would report every one of them missing.
    const d3dx = new Uint8Array([1, 2, 3, 4]);
    const filesystem = await filesystemModule.create({ pageFile: await testPageFile(),
        drives: { C: { source: createMemoryStore({ 'WINDOWS\\system32\\d3dx9_26.dll': d3dx }) } },
    }, await logHost());
    const read = shippedLibraryReader(filesystem, null, IMAGE);

    const found = await read('d3dx9_26.dll');
    assert.deepEqual([...found?.at(0, found.length) ?? []], [1, 2, 3, 4]);
    assert.equal(await read('nothing.dll'), null);
});

test('a file beside the program still wins over system32', async()=>{
    const beside = new Uint8Array([9]);
    const system = new Uint8Array([7]);
    const filesystem = await filesystemModule.create({ pageFile: await testPageFile(),
        drives: { C: { source: createMemoryStore({
            'WINDOWS\\system32\\d3dx9_26.dll': system, 'App\\d3dx9_26.dll': beside,
        }) } },
    }, await logHost());
    const read = shippedLibraryReader(filesystem, null, IMAGE);
    const found = await read('d3dx9_26.dll');
    assert.deepEqual([...found?.at(0, found.length) ?? []], [9]);
});

test('an import the engine answers is its own over a file in system32, not over one beside',
    async()=>{
        // A bottle carries everything its installation wrote, the runtime its
        // DirectX setup put in system32 too; the engine covers that copy, as
        // LoadLibrary at run time already did. A copy the program keeps beside
        // itself is still the program's.
        const d3dx = new Uint8Array(buildExe({
            imports: { 'KERNEL32.dll': ['Anything'] },
            code: ()=>[0xc3],
        }));
        const entry = new Uint8Array(buildExe({
            imports: { 'd3dx9_26.dll': ['D3DXCreateEffect'], 'KERNEL32.dll': ['Anything'] },
            code: ()=>[0xc3],
        }));
        const ours = (/** @type {string} */ name)=>name.toLowerCase() === 'd3dx9_26.dll';
        const plan = async(/** @type {Record<string, Uint8Array>} */ files)=>planDependencies({
            entry,
            isSystem: ours,
            isKnownDll: (/** @type {string} */ name)=>name.toLowerCase() === 'kernel32.dll',
            readLibrary: shippedLibraryReader(await filesystemModule.create({
                pageFile: await testPageFile(),
                drives: { C: { source: createMemoryStore(files) } } },
            await logHost()), null, IMAGE, ours),
        });

        const covered = await plan({ 'WINDOWS\\system32\\d3dx9_26.dll': d3dx });
        assert.deepEqual(covered.order, [], 'the table answers; the file is not mapped');
        assert.deepEqual(covered.missing, []);

        const beside = await plan({ 'App\\d3dx9_26.dll': d3dx });
        assert.deepEqual(beside.order.map(/** @type {any} */ one=>one.name), ['d3dx9_26.dll'],
            'the program\'s own copy is mapped');
    });

/**
 * A fixture image given a relocation directory -- one empty block -- so that
 * it can be mapped anywhere, as nearly every library a program ships can.
 *
 * @param {Uint8Array} file
 */
function movable(file){
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const optional = view.getUint32(0x3c, true) + 4 + 20;
    const BLOCK_RVA = 0x1020;
    const BLOCK_OFFSET = 0x220;
    view.setUint32(optional + 96 + 5 * 8, BLOCK_RVA, true);
    view.setUint32(optional + 96 + 5 * 8 + 4, 8, true);
    view.setUint32(BLOCK_OFFSET, 0x1000, true);
    view.setUint32(BLOCK_OFFSET + 4, 8, true);
    return file;
}

/**
 * The program's libraries, mapped by `mapShippedLibraries` over a loader that
 * records placement and supplies the same mapped bytes as the runtime loader.
 *
 * @param {Record<string, Uint8Array>} files  Beside the program, by name.
 * @param {Uint8Array} executable
 * @param {{ base: number, limit: number, floor?: number,
 *           held?: { base: number, size: number }[], bits?: 32 | 64 }} space
 *        `bits`: the process's machine.
 */
async function mapBeside(files, executable, space){
    const filesystem = await filesystemModule.create({ pageFile: await testPageFile(),
        drives: { C: { source: createMemoryStore(Object.fromEntries(
            Object.entries(files).map(([name, bytes])=>[`App\\${name}`, bytes]))) } },
    }, await logHost());
    /** @type {{ name: string, region: string, base: number, size: number }[]} */
    const placed = [];
    /** @type {any[]} */
    const emitted = [];
    const loader = {
        /** @param {Uint8Array} file @param {{ base: number, name: string }} where */
        map: (file, { base, name })=>{
            // The region is named by the file; the library by its file name.
            placed.push({ name: name.slice(name.lastIndexOf('\\') + 1), region: name, base,
                size: parsePe(file, { wide: true }).sizeOfImage });
            return { record: { entryPoint: 0 }, image: mapImage(file, base, { wide: true }) };
        },
    };
    const kernel32 = (/** @type {string} */ name)=>name.toLowerCase() === 'kernel32.dll';
    const { held = [], floor = 0x00500000, bits, ...bounds } = space;
    const mapped = await mapShippedLibraries({
        executable, imagePath: IMAGE, filesystem, loader, blocks: null, bits,
        events: { emit: (/** @type {string} */ name, /** @type {any} */ payload)=>
            emitted.push([name, payload]) },
        isSystem: kernel32, isKnownDll: kernel32,
        modules: { add: ()=>{} },
        floor,
        /** @param {number} base @param {number} size */
        holder: (base, size)=>[...held, ...placed].find(one=>
            base < one.base + one.size && one.base < base + size) ?? null,
        ...bounds,
    });
    return { mapped, placed, emitted };
}

test('a library of the other machine is refused with its reason, as Windows refuses to map it',
    async()=>{
        /** @param {32 | 64} bits */
        const build = bits=>new Uint8Array(buildExe({ bits, dll: true, imageBase: 0x02000000,
            imports: { 'KERNEL32.dll': ['Anything'] }, code: ()=>[0xc3] }));
        /** @param {32 | 64} bits */
        const program = bits=>new Uint8Array(buildExe({ bits,
            imports: { 'other.dll': ['Anything'] }, code: ()=>[0xc3] }));
        for (const [bits, other, said] of /** @type {const} */ ([
            [32, 64, /an x86-64 image does not load into a 32-bit process/],
            [64, 32, /an i386 image does not load into a 64-bit process/]]))
        {
            const space = { base: 0x02000000, limit: 0x08000000, bits };
            const refused = await mapBeside({ 'other.dll': build(other) }, program(bits), space);
            assert.deepEqual(refused.placed, [], `a ${other}-bit library in a ${bits}-bit process`);
            assert.ok(refused.emitted.some(([name, payload])=>name === 'libraries-missing'
                && payload.names.includes('other.dll') && said.test(payload.reason)));
            const taken = await mapBeside({ 'other.dll': build(bits) }, program(bits), space);
            assert.deepEqual(taken.placed.map(one=>one.name), ['other.dll']);
            assert.deepEqual(taken.placed.map(one=>one.region), ['C:\\App\\other.dll'],
                'its region named by its file, apart from a table of the same name');
        }
    });

test('a library that would reach past the modules\' space is refused, not mapped over the stacks',
    async()=>{
        // Above the modules' space the pool of thread stacks begins, and a
        // library mapped there is found only when a thread's stack is laid over
        // it -- as an overlap far from anything that explains it.
        const library = ()=>movable(new Uint8Array(buildExe({
            imports: { 'KERNEL32.dll': ['Anything'] }, code: ()=>[0xc3],
        })));
        const executable = new Uint8Array(buildExe({
            imports: { 'first.dll': ['Anything'], 'second.dll': ['Anything'] },
            code: ()=>[0xc3],
        }));
        const { placed, emitted } = await mapBeside(
            { 'first.dll': library(), 'second.dll': library() }, executable,
            { base: 0x02000000, limit: 0x02010000 });

        assert.deepEqual(placed.map(one=>[one.name, one.base]), [['first.dll', 0x02000000]]);
        assert.ok(emitted.some(([name, payload])=>name === 'libraries-missing'
            && payload.names.includes('second.dll') && payload.reason === 'no room'));
    });

test('a library without relocations goes to its own base, and movable ones fill in around it',
    async()=>{
        // Its absolute addresses assume that base, and it runs nowhere else.
        const fixed = new Uint8Array(buildExe({
            imports: { 'KERNEL32.dll': ['Anything'] }, code: ()=>[0xc3],
        }));
        new DataView(fixed.buffer).setUint32(
            new DataView(fixed.buffer).getUint32(0x3c, true) + 4 + 20 + 28, 0x02020000, true);
        const executable = new Uint8Array(buildExe({
            imports: { 'first.dll': ['Anything'], 'fixed.dll': ['Anything'],
                'second.dll': ['Anything'], 'third.dll': ['Anything'] },
            code: ()=>[0xc3],
        }));
        const library = ()=>movable(new Uint8Array(buildExe({
            imports: { 'KERNEL32.dll': ['Anything'] }, code: ()=>[0xc3],
        })));
        const { placed } = await mapBeside(
            { 'first.dll': library(), 'fixed.dll': fixed, 'second.dll': library(),
                'third.dll': library() },
            executable, { base: 0x02000000, limit: 0x08000000 });

        assert.deepEqual(placed.map(one=>[one.name, one.base]), [
            ['first.dll', 0x02000000], ['fixed.dll', 0x02020000],
            ['second.dll', 0x02010000], ['third.dll', 0x02030000],
        ]);
    });

test('a library whose relocations are stripped is refused where its base is taken, not moved',
    async()=>{
        // "If the base address is not available, the loader reports an error"
        // (the PE format's IMAGE_FILE_RELOCS_STRIPPED): a library moved without
        // relocations runs with every absolute address pointing at its old base.
        const fixed = new Uint8Array(buildExe({
            imports: { 'KERNEL32.dll': ['Anything'] }, code: ()=>[0xc3],
        }));
        const view = new DataView(fixed.buffer);
        const characteristics = view.getUint32(0x3c, true) + 4 + 18;
        view.setUint16(characteristics, view.getUint16(characteristics, true) | 1, true);
        const executable = new Uint8Array(buildExe({
            imports: { 'fixed.dll': ['Anything'] }, code: ()=>[0xc3],
        }));
        const { placed, emitted } = await mapBeside({ 'fixed.dll': fixed }, executable,
            { base: 0x02000000, limit: 0x08000000 });

        assert.deepEqual(placed, [], 'its base, 0x400000, is the program\'s');
        assert.ok(emitted.some(([name, payload])=>name === 'libraries-missing'
            && payload.names.includes('fixed.dll') && /no relocations/.test(payload.reason)));
    });

test('a library whose relocations are merely absent is moved as it lies where its base is taken',
    async()=>{
        // Windows' loader moves an image with no relocation directory and no
        // IMAGE_FILE_RELOCS_STRIPPED, fixing nothing up (Wine's kernel32:loader
        // loads 34 such libraries linked at one base).
        const loose = new Uint8Array(buildExe({
            imports: { 'KERNEL32.dll': ['Anything'] }, code: ()=>[0xc3],
        }));
        const executable = new Uint8Array(buildExe({
            imports: { 'loose.dll': ['Anything'] }, code: ()=>[0xc3],
        }));
        const { placed } = await mapBeside({ 'loose.dll': loose }, executable,
            { base: 0x02000000, limit: 0x08000000 });

        assert.deepEqual(placed.map(one=>[one.name, one.base]), [['loose.dll', 0x02000000]],
            'its base, 0x400000, is the program\'s: the first free one');
    });

test('a library that cannot move takes its base outside the modules\' space when it is given up',
    ()=>{
        // Libraries linked at 0x20000000 and 0x30000000 with their relocations
        // stripped: free memory in a new process on Windows, the heap's arena
        // here, which gives the span up while nothing has been given it.
        /** @type {[number, number][]} */
        const asked = [];
        const space = { next: 0x02000000, floor: 0x00500000, limit: 0x08000000,
            holder: ()=>null,
            /** @param {number | null} base @param {number} size */
            claim: (base, size)=>{
                asked.push([base ?? 0, size]);
                return base === 0x20000000 ? base : base === null ? 0x31000000 : 0;
            } };
        const fixed = (/** @type {number} */ imageBase)=>({ relocatable: false, imageBase,
            sizeOfImage: 0x10000 });
        assert.deepEqual(placeLibrary(fixed(0x20000000), space), { base: 0x20000000 });
        assert.ok('refused' in placeLibrary(fixed(0x30000000), space), 'not given up');
        assert.deepEqual(placeLibrary(fixed(0x03000000), space), { base: 0x03000000 });
        assert.deepEqual(asked, [[0x20000000, 0x10000], [0x30000000, 0x10000]],
            'and a base free in the modules\' space is taken without asking');

        // One that can move and finds the space full goes wherever there is room.
        const full = { ...space, holder: ()=>({ base: 0x02000000, size: 0x06000000 }) };
        assert.deepEqual(placeLibrary({ relocatable: true, imageBase: 0x10000000,
            sizeOfImage: 0x10000 }, full), { base: 0x31000000 });
        assert.ok('refused' in placeLibrary({ relocatable: true, imageBase: 0x10000000,
            sizeOfImage: 0x10000 }, { ...full, claim: ()=>0 }), 'and nowhere is no room');
    });

test('a movable library takes the first free base at or after the next one', ()=>{
    const held = [{ base: 0x02000000, size: 0x3000 }, { base: 0x02010000, size: 0x10000 }];
    /** @param {number} base @param {number} size */
    const holder = (base, size)=>held.find(one=>
        base < one.base + one.size && one.base < base + size) ?? null;
    const space = { next: 0x02000000, floor: 0x00500000, limit: 0x08000000, holder };

    assert.deepEqual(placeLibrary(
        { relocatable: true, imageBase: 0x10000000, sizeOfImage: 0x5000 }, space),
    { base: 0x02020000 });
    assert.deepEqual(placeLibrary(
        { relocatable: true, imageBase: 0x10000000, sizeOfImage: 0x06000000 }, space),
    { refused: 'no room', error: 8 }, 'ERROR_NOT_ENOUGH_MEMORY, as a view with no room');
    assert.deepEqual(placeLibrary(
        { relocatable: false, imageBase: 0x03000000, sizeOfImage: 0x5000 }, space),
    { base: 0x03000000 });
    assert.ok('refused' in placeLibrary(
        { relocatable: false, imageBase: 0x10000000, sizeOfImage: 0x5000 }, space),
    'above the modules\' space is the stacks\' and the heap\'s');
    assert.ok('refused' in placeLibrary(
        { relocatable: false, imageBase: 0x00400000, sizeOfImage: 0x5000 }, space),
    'below the floor is the program\'s and the engine\'s');
    // Where the library before it ended mid-granule: Windows maps every image
    // on a 64 KiB granule, and the CLR refuses a native image that is not.
    assert.deepEqual(placeLibrary(
        { relocatable: true, imageBase: 0x10000000, sizeOfImage: 0x5000 },
        { ...space, next: 0x02034000 }),
    { base: 0x02040000 });
});

test('a library that imports from the program is not given a second copy of the program',
    async()=>{
        const executable = movable(new Uint8Array(buildExe({
            imports: { 'game.dll': ['Anything'] }, code: ()=>[0xc3],
        })));
        const game = movable(new Uint8Array(buildExe({
            imports: { 'GAME.EXE': ['Anything'] }, code: ()=>[0xc3],
        })));
        const { placed, emitted } = await mapBeside(
            { 'game.dll': game, 'Game.exe': executable }, executable,
            { base: 0x02000000, limit: 0x08000000 });

        assert.deepEqual(placed.map(one=>one.name), ['game.dll']);
        assert.ok(!emitted.some(([, payload])=>payload?.missing?.length > 0));
    });

/** A machine with nothing outstanding at all. @param {any} [changed] */
const busy = (changed = {})=>(
    { fetching: 0, idlers: 0, suspended: 0, spun: 0, ...changed });

/** The wait such a machine takes, insisting that it takes one. @param {any} changed */
function waitOn(changed){
    const wait = idleWait(busy(changed));
    assert.ok(wait, 'something was outstanding, so the loop had to wait for it');
    return wait;
}

test('a machine with nothing outstanding does not wait at all', ()=>{
    assert.equal(idleWait(busy()), null);
    assert.equal(idleWait(busy({ spun: 1000 })), null,
        'having retired nothing is not on its own a reason to wait');
});

test('a machine with a thread to run never sleeps on another\'s call', ()=>{
    // The measured cost of getting this wrong: a program in its own message
    // loop takes this branch on most turns while running perfectly well, and a
    // zero timeout is clamped to four milliseconds and more once they nest. It
    // was seventy-seven seconds of an eighty-nine second run -- larger than
    // every host call and all the emulation together.
    assert.equal(waitOn({ suspended: 1, runnable: true }).timer, false);
});

test('a machine with nothing to run sleeps at once, and so does one whose turn ran nothing', ()=>{
    // The other half, and it is not optional: spinning on the event loop while
    // only the host can make progress burns a processor to arrive no sooner,
    // and starves the very I/O being waited on. Measured: two million spins in
    // fifteen seconds retired a fifth of the instructions the timer did.
    // Four trips round the event loop before each sleep were four a file read.
    assert.equal(waitOn({ suspended: 1 }).timer, true);
    assert.equal(waitOn({ suspended: 1, spun: 1, runnable: true }).timer, true);
});

test('the wait is named for what is being waited on', ()=>{
    // One condition inside the loop, three costs. A range request is the
    // network, an empty message queue is the program having nothing to do, and
    // anything else is a host call that has not answered -- and a table that
    // calls all three the same thing cannot say which a run went into.
    const runnable = true;
    assert.equal(waitOn({ fetching: 1, suspended: 1, runnable }).phase, 'idle-fetch');
    assert.equal(waitOn({ idlers: 1, suspended: 1, runnable }).phase, 'idle-message');
    assert.equal(waitOn({ suspended: 1, runnable }).phase, 'idle-host');
    assert.equal(waitOn({ fetching: 1, idlers: 3, suspended: 2, runnable }).phase, 'idle-fetch',
        'a range request outranks the message queue: it is the one with a cost');
    assert.equal(waitOn({ suspended: 1, spun: 64 }).phase, 'idle-host-wait',
        'and the name says which of the two waits it took');
});

test('a call on the host while the other executors run waits for its answer or for them', ()=>{
    // The turn the others ran retired nothing here and resets the count, so a
    // machine whose one thread here waits on the host came straight back for
    // as long as they ran -- or, before, the turn itself waited for them and
    // held the answer back, the event loop being where it comes.
    assert.equal(waitOn({ suspended: 1, others: true }).timer, true);
    assert.equal(waitOn({ suspended: 1, others: true }).phase, 'idle-host-wait');
    assert.equal(idleWait(busy({ others: true })), null,
        'with nothing on the host the next turn is the others\' work');
    assert.equal(idleWait(busy({ idlers: 1, others: true })), null,
        'nor a caller on the guest\'s own queue: its look is the next turn');
});

test("a caller parked on the guest's own queue is no wait while the guest still runs", ()=>{
    // An installer's window thread sits in GetMessage while another thread
    // copies; the window thread looks at its queue every turn without the
    // host, so a trip round the event loop for it every turn -- over a hundred
    // microseconds each on a page -- was paid behind every slice of copying.
    assert.equal(idleWait(busy({ idlers: 1 })), null);
    assert.deepEqual(waitOn({ idlers: 1, spun: 1 }), { phase: 'idle-message-wait', timer: true },
        'once nothing ran, the queue is all there is');
    assert.equal(waitOn({ idlers: 1, suspended: 1 }).phase, 'idle-message-wait',
        'a call on the host beside it is still waited for');
});

test('a run that nobody is looking at does not wait on a clamped timer', async()=>{
    // A browser clamps a hidden page's timers to about a second, which does not
    // slow a machine down politely -- it stops it. Measured switching tabs
    // during a cinematic: the loop fell from about two hundred and fifty turns
    // a second to one, and the film from twenty-four frames a second to four.
    // So while nothing is on screen the loop yields through a macrotask, which
    // nothing clamps, and goes back to a real timer the moment anyone looks.
    /** @type {string[]} */
    const took = [];
    const how = {
        macrotask: async()=>{
            took.push('macrotask');
        },
        timer: async()=>{
            took.push('timer');
        },
    };

    await timedWait({ hidden: ()=>false, ...how });
    await timedWait({ hidden: ()=>true, ...how });
    await timedWait({ hidden: ()=>false, ...how });

    assert.deepEqual(took, ['timer', 'macrotask', 'timer']);
});

test('the loop yields at once for something pending, otherwise on a clock it resets', async()=>{
    // A trip round the event loop is paid for whatever the browser runs in the
    // gap, and one per turn was the largest host phase of a run. So the loop
    // yields when the host may have something to deliver and otherwise only
    // once the interval is up -- counted from when the last trip ended, so a
    // trip the browser stretched does not earn another at once.
    let now = 0;
    let trips = 0;
    const { yield: yieldNow, resumed } = pacedYield({
        macrotask: async()=>{
            trips++;
            now += 3;
        },
        now: ()=>now,
        intervalMs: 4,
    });
    const nothing = { suspended: 0, fetching: 0, idlers: 0, spun: 0 };
    assert.equal(yieldNow(nothing), null, 'nothing pending and the interval not up');
    now = 3;
    assert.equal(yieldNow(nothing), null);
    await yieldNow({ ...nothing, spun: 1 });
    resumed();
    assert.equal(trips, 1, 'a turn that retired nothing yields at once');
    // An answer outstanding while threads still run waits out PENDING_YIELD_MS
    // since the last trip ended: the trips a turn behind a running loader
    // were the largest host phase of a run.
    for (const pending of [{ suspended: 1 }, { fetching: 1 }])
    {
        assert.equal(yieldNow({ ...nothing, ...pending }), null, 'not straight after a trip');
        now += PENDING_YIELD_MS;
        await yieldNow({ ...nothing, ...pending });
        resumed();
    }
    assert.equal(trips, 3, 'and once the bound is up it does');
    await yieldNow({ ...nothing, suspended: 1, spun: 1 });
    resumed();
    assert.equal(trips, 4, 'with nothing else running the answer is looked for at once');
    assert.equal(yieldNow({ ...nothing, idlers: 1 }), null,
        "a caller on the guest's own queue is not the host's to answer");
    assert.equal(yieldNow(nothing), null, 'and a trip resets the clock');
    now += 4;
    await yieldNow(nothing);
    resumed();
    assert.equal(trips, 5, 'the interval is up');
    assert.equal(yieldNow(nothing), null, 'once');
    now += 3;
    assert.equal(yieldNow(nothing), null,
        'six since the trip began and three since it ended: the clock runs from the end');
    now += 1;
    assert.ok(yieldNow(nothing));

    let posted = false;
    const { yield: signalled } = pacedYield({
        macrotask: async()=>{}, now: ()=>0, intervalMs: 4, signalled: ()=>posted,
    });
    assert.equal(signalled(nothing), null);
    posted = true;
    assert.ok(signalled(nothing), 'a message known to be waiting yields at once');
});

test('page waits release their timers and follow a pending answer just once', async t=>{
    const pacing = pagePacing({ macrotask: async()=>{}, hidden: ()=>false, lookMs: 1000 });
    const slow = new Promise(()=>{});
    const subscriptions = t.mock.method(slow, 'then');
    const clear = t.mock.method(globalThis, 'clearTimeout');
    const waiting = { timer: true, sleep: true, deadlineMs: null };
    for (let turn = 0; turn < 32; turn++)
    {
        await pacing.wait({ ...waiting, wakes: [slow, Promise.resolve()] });
    }
    await assert.rejects(pacing.wait({ ...waiting, wakes: [slow, Promise.reject(Error('lost'))] }),
        /lost/);
    assert.deepEqual([subscriptions.mock.callCount(), clear.mock.callCount()], [1, 33]);
});

test('page waits withdraw a pending nap on a host answer and yield while hidden', async t=>{
    const memory = createDoorbell();
    const bell = openDoorbell(memory);
    const asleep = ()=>Atomics.load(new Int32Array(memory.buffer), memory.index + 1);
    let hidden = false;
    let turns = 0;
    const pacing = pagePacing({ macrotask: async()=>{ turns++; }, hidden: ()=>hidden,
        nap: napOn(bell), lookMs: 1000 });
    const timer = t.mock.method(globalThis, 'setTimeout');
    const waiting = { timer: true, sleep: true, deadlineMs: null };
    const first = pacing.wait({ ...waiting, wakes: [Promise.resolve()] });
    assert.equal(asleep(), 1);
    await first;
    assert.equal(asleep(), 0);
    await assert.rejects(pacing.wait({ ...waiting, wakes: [Promise.reject(Error('gone'))] }),
        /gone/);
    assert.equal(asleep(), 0);
    const next = pacing.wait({ ...waiting, wakes: [] });
    assert.equal(asleep(), 1);
    bell.ring();
    await next;
    hidden = true;
    await pacing.wait({ ...waiting, wakes: [new Promise(()=>{})] });
    assert.equal(turns, 1);
    assert.equal(asleep(), 0);
    assert.equal(timer.mock.callCount(), 0);
});

test("a page's pacing yields on its own clock and looks again on its timer or on a wake", async t=>{
    // The default the loop runs with when a host does not choose: it cannot
    // block, so a turn boundary is a macrotask when the page's interval is
    // up, and an idle machine looks again on a short timer -- unless a wake
    // comes first, or nothing has stopped yet, in which case it only
    // breathes.
    /** @type {string[]} */
    const took = [];
    let now = 0;
    const pacing = pagePacing({
        macrotask: async()=>{
            took.push('macrotask');
        },
        hidden: ()=>false,
        lookMs: 1,
        now: ()=>now,
    });
    const nothing = { suspended: 0, fetching: 0, idlers: 0, spun: 0 };
    assert.equal(pacing.yield(nothing), null, 'a turn straight after a yield goes on');
    now = PAGE_YIELD_MS;
    assert.ok(pacing.yield(nothing) instanceof Promise, "the page's bound is a few milliseconds");
    await pacing.wait({ timer: false, sleep: true, deadlineMs: 0, wakes: [] });
    assert.deepEqual(took, ['macrotask', 'macrotask']);
    // Two milliseconds since the last trip told of: the interval's own look is not put off.
    pacing.resumed?.();
    const spun = { ...nothing, spun: 1 };
    assert.equal(pacing.yield(spun), null, 'the wait was on the event loop already');
    await pacing.yield(spun);
    assert.deepEqual(pacing.counts?.(), { kept: 2, interval: 1, spun: 1 },
        'each turn is counted by why it went to the event loop, or kept');

    let woke = false;
    await pacing.wait({ timer: true, sleep: true, deadlineMs: 1000,
        wakes: [Promise.resolve().then(()=>{
            woke = true;
        })] });
    assert.equal(woke, true, 'a wake ends the wait before the timer');
    // The look is the page's timer of `lookMs`, whatever the deadline: read off
    // the timer it sets, not off how soon a busy machine got round to it.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(performance, 'now', ()=>now);
    let looked = false;
    const look = pacing.wait({ timer: true, sleep: true, deadlineMs: null, wakes: [] })
        .then(()=>{
            looked = true;
        });
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(looked, false, 'the look waits for its timer');
    now++;
    t.mock.timers.tick(1);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(looked, true, 'the look is short, whatever the deadline');
    await look;
});

test("a page's pacing sleeps to a deadline rather than spinning macrotasks to it", async t=>{
    const bell = openDoorbell(createDoorbell());
    // Every thread in a timed wait of a millisecond: a lap of macrotasks to the
    // deadline is a posted message each, tens of thousands a second.
    let laps = 0;
    let hidden = false;
    const pacing = pagePacing({
        macrotask: async()=>{
            laps++;
        },
        hidden: ()=>hidden,
        lookMs: 20,
        nap: ms=>bell.waitAsync(bell.seen(), ms),
    });
    // An async wait does not hold node's loop open; the page's does.
    const held = setInterval(()=>{}, 1000);
    t.after(()=>clearInterval(held));
    // How long each nap is asked to last, read off the wait itself: a loaded
    // machine wakes it late, never early.
    const naps = t.mock.method(bell, 'waitAsync');
    const before = performance.now();
    await pacing.wait({ timer: false, sleep: true, deadlineMs: 5, wakes: [] });
    assert.equal(laps, 0, 'no macrotask on the way to the deadline');
    assert.ok(performance.now() - before >= 4, 'the deadline is waited out');
    await pacing.wait({ timer: false, sleep: true, deadlineMs: 10_000, wakes: [] });
    assert.deepEqual(naps.mock.calls.map((/** @type {any} */ call)=>call.arguments[1]), [5, 20],
        'to the deadline, and a look at most, whatever the deadline');
    naps.mock.restore();
    assert.equal(pacing.counts?.().napped, 2);
    await pacing.wait({ timer: false, sleep: false, deadlineMs: 5, wakes: [] });
    await pacing.wait({ timer: false, sleep: true, deadlineMs: null, wakes: [] });
    hidden = true;
    await pacing.wait({ timer: false, sleep: true, deadlineMs: 5, wakes: [] });
    assert.equal(laps, 3, 'a thread still at work, no deadline, or a hidden page: a macrotask');
});

test('a run outside a page is never treated as hidden', ()=>{
    // There is no document in a worker or in Node, and answering "hidden" there
    // would put every run that is not in a tab on the spinning path.
    assert.equal(pageIsHidden(), false);
});

test('a module is known by its file name, however it was asked for', ()=>{
    // A loader that found the file itself asks with the full path; an import
    // descriptor asks with the bare name; a program asks either way and may
    // leave the extension off. All of them must find the one module.
    assert.equal(moduleKeyOf('Storm.dll'), 'storm');
    assert.equal(moduleKeyOf('C:\\App\\Storm.dll'), 'storm');
    assert.equal(moduleKeyOf('C:/App/STORM'), 'storm');
    assert.equal(moduleKeyOf('C:\\App\\redist\\miles\\Mp3dec.asi'), 'mp3dec.asi',
        'an extension that is not .dll is part of the name');
});

test("a routine's opening bytes move only when no relative branch is among them", ()=>{
    // A hook copies them to a trampoline; a branch encoded relative to where
    // it stood would then go somewhere else, silently.
    assert.equal(relocatablePrefix(Uint8Array.of(0x81, 0xec, 0xd0, 0x01, 0x00, 0x00), [6]), true,
        'sub esp, imm32');
    assert.equal(relocatablePrefix(Uint8Array.of(0x56, 0x57, 0x8b, 0xf9, 0x8b, 0xf2), [1, 1, 2, 2]),
        true, 'push, push, mov, mov');
    assert.equal(relocatablePrefix(Uint8Array.of(0xa1, 0x30, 0x50, 0x78, 0x04), [5]), true,
        'an absolute address whose bytes look like a short jump is an operand, not an opcode');
    assert.equal(relocatablePrefix(Uint8Array.of(0x55, 0x8b, 0xec, 0xe8, 0, 0, 0, 0), [1, 2, 5]),
        false, 'a call');
    assert.equal(relocatablePrefix(Uint8Array.of(0x85, 0xc0, 0x74, 0x05, 0x90), [2, 2, 1]), false,
        'a short jump');
    assert.equal(relocatablePrefix(Uint8Array.of(0x85, 0xc0, 0x0f, 0x84, 0, 0, 0, 0), [2, 6]),
        false, 'a near conditional jump');
    assert.equal(relocatablePrefix(Uint8Array.of(0x90, 0x90), [1, 1]), false,
        'too few for the jump in');
    assert.equal(relocatablePrefix(Uint8Array.of(0x90, 0x90, 0x90, 0x90, 0x90), [1, 1]), false,
        'the lengths must account for every byte');
});

test('a near jump is encoded relative to the instruction after it', ()=>{
    assert.deepEqual([...jumpBytes(0x1000, 0x1005)], [0xe9, 0, 0, 0, 0]);
    assert.deepEqual([...jumpBytes(0x1000, 0x2000)], [0xe9, 0xfb, 0x0f, 0, 0]);
    assert.deepEqual([...jumpBytes(0x2000, 0x1000)], [0xe9, 0xfb, 0xef, 0xff, 0xff],
        'backwards wraps');
});

test('a film\'s sound a track has no room for is held and goes in as it drains', ()=>{
    // A track with room for 5500 frames of film (22050 Hz, stereo, 16-bit) at
    // the device's 44100: a second handed over at once, as a decoder reaching
    // sound that lay behind the picture in the file does.
    const ROOM = 5500 * 4;
    let filled = 0;
    /** @type {number[]} */
    const written = [];
    const track = {
        room: ()=>ROOM - filled,
        write: (/** @type {Uint8Array} */ bytes)=>{
            filled += bytes.length;
            written.push(bytes.length);
            return bytes.length / 4 * 2;
        },
    };
    const ledger = { taken: 0, held: /** @type {Uint8Array[]} */ ([]), heldBytes: 0,
        framesPerByte: 44100 / 22050 / 4 };
    feedFilmSound(track, [new Int16Array(22050 * 2)], 2, ledger);
    assert.equal(ledger.taken, 11000, 'what it has room for');
    assert.equal(ledger.heldBytes, 22050 * 4 - ROOM, 'the rest held, not dropped');
    assert.equal(filmSoundOwed(ledger, 0), 44100, 'the whole second is owed: none of it heard');
    assert.equal(filmSoundOwed(ledger, 11000), 44100 - 11000,
        'what the track played is heard; the held part is still to come');

    filled = 0;
    feedFilmSound(track, [], 2, ledger);
    assert.equal(ledger.taken, 22000, 'with no new sound, what is held goes in as there is room');
    for (let turn = 0; turn < 3; turn++)
    {
        filled = 0;
        feedFilmSound(track, [], 2, ledger);
    }
    assert.equal(ledger.heldBytes, 0);
    assert.equal(written.reduce((sum, bytes)=>sum + bytes, 0), 22050 * 4, 'every byte, once');
    assert.ok(written.every(bytes=>bytes % 4 === 0), 'and in whole frames');
    assert.equal(filmSoundOwed(ledger, 44100), 0);
});

test('the space above the program moves up past an image too large for the fixed layout', ()=>{
    // A self-extracting installer maps its whole payload as a section: a
    // 346 MiB image at 0x400000 ends far above where the modules, the stack
    // pool and the heap used to be placed, and registering any of them there
    // was refused as an overlap before the first instruction ran.
    assert.deepEqual(spaceAbove(0x400000 + 0x100000),
        { moduleBase: 0x02000000, stackPoolBase: 0x04000000, heapBase: 0x05000000 },
        'a small image leaves the layout where it was');
    assert.deepEqual(spaceAbove(0x400000 + 0x159e6000),
        { moduleBase: 0x15e00000, stackPoolBase: 0x17e00000, heapBase: 0x18e00000 },
        'a large image pushes the whole layout above its end, on a megabyte');
    // The first thread's stack in the pool leaves the others' room as it was.
    assert.equal(spaceAbove(0x500000, 0x400000, 0x100000).heapBase, 0x05000000);
    assert.equal(spaceAbove(0x500000, 0x400000, 0x1000000).heapBase, 0x06000000);
    // An image where that stack would lie is not in the heap's span: all goes above it.
    assert.deepEqual(spaceAbove(0x05900000, 0x05800000, 0x1000000),
        { moduleBase: 0x05900000, stackPoolBase: 0x07900000, heapBase: 0x09900000 });
});

test('a thread gets at least a megabyte of stack, whatever its image was linked for', ()=>{
    // Call of Duty 2's demo is linked for 64 KiB and its first thread reaches
    // 70 KiB down inside a window procedure; on Windows it runs.
    assert.equal(stackReserveOf(0x10000), 0x100000);
    assert.equal(stackReserveOf(0), 0x100000);
    assert.equal(stackReserveOf(0x800000), 0x800000, 'more is given as asked');
});

test('the first thread gets its whole reserve, in the pool when it does not fit low', ()=>{
    // Clamped to the span under the default stack pointer, a program linked
    // for eight megabytes got less than two and walked off the bottom of its
    // stack, through the stub table, on its first deep call.
    assert.deepEqual(placeMainStack(0x100000, 0x08000000, 0x04000000),
        { initialStack: undefined, poolBase: 0x08000000, poolSize: 0x04000000 },
        'a megabyte fits under the default stack pointer');
    assert.deepEqual(placeMainStack(0x800000, 0x08000000, 0x04000000),
        { initialStack: 0x08800000, poolBase: 0x08800000, poolSize: 0x03800000 },
        'eight megabytes go at the bottom of the pool, whole, and the pool starts above them');
    assert.deepEqual(placeMainStack(0x800001, 0x08000000, 0x04000000).initialStack, 0x08810000,
        'on a 64 KiB granule');
    assert.deepEqual(placeMainStack(0x40000000, 0x08000000, 0x02000000),
        { initialStack: 0x09000000, poolBase: 0x09000000, poolSize: 0x01000000 },
        'an enormous reserve is capped at 16 MiB, however large the pool');
});

test('the heap begins past the last home where it is asked away, or where an address says', ()=>{
    const MIB = 2 ** 20;
    const least = 0x08000000;
    assert.equal(heapBaseOf(undefined, least, 384 * MIB), least);
    assert.equal(heapBaseOf('away', least, 384 * MIB), 384 * MIB);
    assert.equal(heapBaseOf('away', 400 * MIB, 384 * MIB), 400 * MIB, 'past a large image too');
    assert.equal(heapBaseOf(0x17800000, least, 384 * MIB), 0x17800000);
    assert.throws(()=>heapBaseOf('away', least, 2048 * MIB), /a home for every address/);
    assert.throws(()=>heapBaseOf('away', least, 0), /no home for any address/);
    for (const wrong of [0x100, 0x04000000, 0x17800001, 0x7ffe0000, NaN])
    {
        assert.throws(()=>heapBaseOf(wrong, least, 384 * MIB), /heapBase: .* 64 KiB address/);
    }
});

test('the heap reaches the end of RAM, short of the shared page, unless a size was asked for', ()=>{
    // A fixed heap short of the end of RAM was what a program loading a level
    // ran into: it reported the machine's memory as exhausted while most of
    // it sat unused above the heap. A RAM short of 0x7FFE0000 keeps the shared
    // page in its last 128 KiB (`sharedPageAt`).
    assert.equal(heapSizeFor(1024 * 1024 * 1024), 1024 * 1024 * 1024 - 0x20000 - 0x05000000);
    assert.equal(heapSizeFor(1024 * 1024 * 1024, 0x14000000), 0x14000000, 'an asked-for size wins');
    assert.throws(()=>heapSizeFor(64 * 1024 * 1024), /less than the heap's base/);
    assert.equal(heapSizeFor(0x80000000), 0x7ffe0000 - 0x05000000,
        'two gigabytes end below the shared page, as the memory of a process does');
});

/**
 * The smallest machine `createMissingImports` needs: a register that keeps the
 * handler it was given, the real event registry, and a journal that remembers
 * every write. `fault` throws so a test that reaches it says so.
 *
 * @param {Partial<{ own: boolean, returns: boolean }>} [what]
 */
function missingImportsHarness(what = {}){
    const events = createEvents();
    /** @type {any[]} */
    const announced = [];
    events.on('unimplemented', e=>announced.push(e));
    /** @type {any[][]} */
    const written = [];
    /** @type {(...args: any[]) => void} */
    const write = (...args)=>{
        written.push(args);
    };
    const journal = { write };
    /** @type {string[]} */
    const lost = [];
    /** @type {Map<string, (args: number[], frame: any) => number>} */
    const handlers = new Map();
    let base = 0x1000;
    const missing = createMissingImports({
        register: (/** @type {string} */ name, /** @type {any} */ spec)=>{
            handlers.set(name, spec.handler);
            base += 0x10;
            return base;
        },
        events,
        journal,
        loss: (/** @type {string} */ api, /** @type {string} */ detail)=>
            lost.push(`${api}: ${detail}`),
        classify: ()=>({ own: what.own ?? false, returns: what.returns ?? true, argBytes: 0 }),
        fault: ()=>{
            throw new Error('the fault branch was taken');
        },
    });
    return { events, announced, written, lost, handlers, missing };
}

test('a missing import called a thousand times is announced once and counted a thousand', ()=>{
    // The observation this exists for: a wide-character classifier called per
    // character raised the event on every call, tens of thousands of a second,
    // each a structured clone and a wake-up through the port to the page, until
    // the page's queue filled and the program froze. The page needs to be told
    // once that the import is missing; every call after that is a number.
    const { announced, written, lost, handlers, missing } = missingImportsHarness();
    missing.bind('KERNEL32.dll', 'iswspace', null);
    const handler = handlers.get('KERNEL32.dll!iswspace');
    assert.ok(handler, 'the import was bound to a stub');

    for (let call = 0; call < 1000; call++)
    {
        assert.equal(handler([], { callerStack: 0, hostReturn: 0 }), 0,
            'the returning stub answers zero');
    }

    assert.deepEqual(announced, [
        { import: 'KERNEL32.dll!iswspace', origin: 'system', count: 1 },
    ], 'one event, naming the import once');
    assert.deepEqual(lost, ['KERNEL32.dll!iswspace: not implemented; the call answered 0'],
        'a hole of this build is a loss, said once');
    assert.equal(missing.calls.get('KERNEL32.dll!iswspace'), 1000,
        'and the count diagnostics reports');
    assert.equal(written.length, 1000,
        'the journal is a ring that never waits, so it keeps a record a call');
    assert.deepEqual(written[0], [Level.WARN, 'unimplemented', '{0}',
        'import=KERNEL32.dll!iswspace origin=system count=1']);
    assert.deepEqual(written.at(-1), [Level.WARN, 'unimplemented', '{0}',
        'import=KERNEL32.dll!iswspace origin=system count=1000']);
});

test('two missing imports are two announcements, each counted on its own', ()=>{
    const { announced, handlers, missing } = missingImportsHarness();
    missing.bind('KERNEL32.dll', 'iswspace', null);
    missing.bind('USER32.dll', 'NoSuchThing', null);

    /** @param {string} label */
    const call = label=>{
        const handler = handlers.get(label);
        assert.ok(handler, label);
        handler([], {});
    };
    call('KERNEL32.dll!iswspace');
    call('KERNEL32.dll!iswspace');
    call('USER32.dll!NoSuchThing');

    assert.deepEqual(announced, [
        { import: 'KERNEL32.dll!iswspace', origin: 'system', count: 1 },
        { import: 'USER32.dll!NoSuchThing', origin: 'system', count: 1 },
    ]);
    assert.equal(missing.calls.get('KERNEL32.dll!iswspace'), 2);
    assert.equal(missing.calls.get('USER32.dll!NoSuchThing'), 1);
});

test('a missing C++ import returns as its name says, and not at all when the name cannot say',
    ()=>{
        const crt = { own: false, cdeclLibrary: true };
        const system = { own: false, cdeclLibrary: false };

        assert.deepEqual(missingImportCall('??4__non_rtti_object@@QAEAAV0@ABV0@@Z', crt),
            { returns: true, argBytes: 4 }, 'a thiscall member of a cdecl library pops its own');
        assert.deepEqual(missingImportCall('?what@exception@@UBEPBDXZ', crt),
            { returns: true, argBytes: 0 });
        assert.deepEqual(missingImportCall('?f@@YGXHN_J@Z', system),
            { returns: true, argBytes: 20 }, 'the name sizes what an undecorated one cannot');
        assert.equal(missingImportCall('??0exception@@QAE@ABQBD@Z', crt).returns, false,
            'a constructor may take an argument its name does not show');
        assert.deepEqual(missingImportCall('??0exception@@QAE@ABQBD@Z',
            { own: true, cdeclLibrary: false }), { returns: true, argBytes: 0 },
        'a library the program brought answers as before');

        assert.deepEqual(missingImportCall('_stat', crt), { returns: true, argBytes: 0 });
        assert.deepEqual(missingImportCall('_Thing@8', system), { returns: true, argBytes: 8 });
        assert.equal(missingImportCall('Thing', system).returns, false);
    });

test('a missing import that cannot return is a loss too, said before the run ends', ()=>{
    const { lost, handlers, missing } = missingImportsHarness({ returns: false });
    missing.bind('KERNEL32.dll', 'NoSuchThing', null);
    assert.throws(()=>handlers.get('KERNEL32.dll!NoSuchThing')?.([], {}), /the fault branch/);
    assert.deepEqual(lost, ['KERNEL32.dll!NoSuchThing: not implemented; the run ends']);
});

test('a missing import is bound once, however often it is asked for', ()=>{
    const { handlers, missing } = missingImportsHarness();
    const first = missing.bind('KERNEL32.dll', 'iswspace', null);
    const again = missing.bind('KERNEL32.dll', 'iswspace', null);

    assert.equal(first, again);
    assert.equal(handlers.size, 1);
});

test("a name a library the program brought does not export is the program's own", ()=>{
    const { announced, lost, handlers, missing } = missingImportsHarness({ own: true });
    missing.bind('Game.dll', 'MissingExport', null);
    const handler = handlers.get('Game.dll!MissingExport');
    assert.ok(handler, 'the import was bound to a stub');
    handler([], {});

    assert.deepEqual(announced, [
        { import: 'Game.dll!MissingExport', origin: 'program', count: 1 },
    ]);
    assert.deepEqual(lost, [], 'two of its own files that do not agree are no loss of ours');
});

test('a call area is memoised by name, computed once for every call site', ()=>{
    /** @type {Map<string, string>} */
    const cache = new Map();
    assert.equal(areaOf({ name: 'D3D8.dll!Present' }, cache), 'call.gpu');
    assert.equal(areaOf({ name: 'WSOCK32.dll!send' }, cache), 'call.net');
    // A codec's conversions are sound: a line cut short is found beside the
    // buffer it was written into.
    assert.equal(areaOf({ name: 'MSACM32.dll!acmStreamConvert' }, cache), 'call.audio');
    // A COM method arrives named by its interface, with no library to split off.
    assert.equal(areaOf({ name: 'DrawPrimitive' }, cache), 'call.com');
    assert.equal(cache.size, 4);

    // A second call under an already-seen name answers from the cache: the
    // cached value is what comes back even if it could no longer be recomputed
    // correctly, which is the only way to tell a hit from a fresh split.
    cache.set('D3D8.dll!Present', 'call.stale');
    assert.equal(areaOf({ name: 'D3D8.dll!Present' }, cache), 'call.stale');
    assert.equal(cache.size, 4, 'no new entry was made for a name already cached');
});

/** The real region-checked accessors over a plain byte array, so the view's aliasing is real. */
function guestMemoryHarness(){
    const bytes = new Uint8Array(0x2000);
    const raw = {
        /** @param {number} address @param {number} length */
        readPhysical: (address, length)=>bytes.subarray(address, address + length),
        /** @param {number} address @param {number} length */
        snapshotPhysical: (address, length)=>bytes.slice(address, address + length),
        /** @param {number} address @param {Uint8Array} data */
        writePhysical: (address, data)=>bytes.set(data, address),
    };
    const regions = createRegionMap();
    regions.register({ name: 'heap', base: 0x1000, size: 0x1000,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE });
    const accessors = createAccessors({ raw, regions });
    return { bytes, accessors, guest: createGuestView(accessors) };
}

test('f32s/i32s/u8s are live, bounds-checked-once views: a view sees a scalar write and vice versa',
    ()=>{
        const { accessors, guest } = guestMemoryHarness();
        accessors.writeU32(0x1000, 0x3f800000); // 1.0f
        accessors.writeU32(0x1004, 0x40000000); // 2.0f

        const floats = guest.f32s(0x1000, 2);
        assert.equal(floats[0], 1);
        assert.equal(floats[1], 2);

        // A write through the view lands in guest memory ...
        floats[0] = 3;
        assert.equal(accessors.readU32(0x1000), 0x40400000, 'bit pattern of 3.0f');
        // ... and a scalar write after the view was built is visible through it,
        // the way only a real alias -- not a copy -- can be.
        accessors.writeU32(0x1004, 0x40800000); // 4.0f
        assert.equal(floats[1], 4);

        const ints = guest.i32s(0x1008, 1);
        ints[0] = -1;
        assert.equal(accessors.readU32(0x1008), 0xffffffff);

        const octets = guest.u8s(0x1010, 2);
        octets[0] = 9;
        assert.equal(accessors.readU8(0x1010), 9);
        accessors.writeU8(0x1011, 7);
        assert.equal(octets[1], 7);
    });

test('writeF32 stores a single\'s bits, a NaN as the one quiet NaN, and f32 reads them back', ()=>{
    const { accessors, guest } = guestMemoryHarness();
    guest.writeF32(0x1000, 0.1);
    assert.equal(accessors.readU32(0x1000), 0x3dcccccd);
    assert.equal(guest.f32(0x1000), Math.fround(0.1));
    guest.writeF32(0x1004, -NaN);
    assert.equal(accessors.readU32(0x1004), 0x7fc00000);
});

test('an out-of-region f32s/i32s/u8s view is refused, the way any guest memory access is', ()=>{
    const { guest } = guestMemoryHarness();
    assert.throws(()=>guest.f32s(0x5000, 4), /Unmapped/);
    assert.throws(()=>guest.i32s(0x1ffc, 4), /Unmapped read at 0x2000/);
    assert.throws(()=>guest.u8s(0x5000, 4), /Unmapped/);
});

test('an unaligned f32s/i32s view is refused, so the call falls through to the guest', ()=>{
    const { guest } = guestMemoryHarness();
    assert.throws(()=>guest.f32s(0x1001, 1), /not 4-byte aligned/);
    assert.throws(()=>guest.i32s(0x1002, 1), /not 4-byte aligned/);
});

/**
 * A fake OpenGL layer: `entry(name)` answers a handler for one name and null for the rest.
 *
 * @param {Record<string, (args: number[]) => number>} handlers
 */
function fakeOpengl(handlers){
    return { entry: (/** @type {string} */ name)=>handlers[name] ?? null };
}

test('createKernelGl resolves a name to a closure, and null for one the library has not', ()=>{
    const gl = createKernelGl(fakeOpengl({ glEnable: ()=>0 }), ()=>{}, ()=>false, { calls: 0 });
    assert.equal(typeof gl.entry('glEnable'), 'function');
    assert.equal(gl.entry('glNoSuchThing'), null);
});

test('a call through createKernelGl counts, and journals only when traced() is true', ()=>{
    const counters = { calls: 0 };
    /** @type {{ name: string, args: number[], result: string }[]} */
    const journalled = [];
    let traced = false;
    const gl = createKernelGl(
        fakeOpengl({ glEnable: args=>(args[0], 0) }),
        call=>journalled.push(call),
        ()=>traced,
        counters);

    const entry = gl.entry('glEnable');
    assert.ok(entry);
    entry([0xb90]);
    assert.equal(counters.calls, 1);
    assert.equal(journalled.length, 0, 'not traced: nothing written');

    traced = true;
    entry([0xb90]);
    assert.equal(counters.calls, 2);
    assert.deepEqual(journalled, [{ name: 'OPENGL32.dll!glEnable', args: [0xb90], result: '0x0' }]);
});

test('a seam that throws, or none made, is an error to the kernel that asked', ()=>{
    const gl = createKernelGl({
        entry(){
            throw new Error('the seam refused');
        },
    }, ()=>{}, ()=>true, { calls: 0 });
    assert.throws(()=>gl.entry('glEnable'), /the seam refused/);
    const none = resolveOpenglEntry({ opengl: ()=>undefined });
    assert.throws(()=>none.entry('glEnable'),
        /OPENGL32.dll!glEnable: the graphics layer has made no OpenGL seam/);

    const layer = fakeOpengl({ glEnable: ()=>0 });
    const resolving = resolveOpenglEntry({ opengl: ()=>layer });
    assert.equal(resolving.entry('glEnable'), layer.entry('glEnable'));
});

test('an event line names a picture by its size, never by its pixels', ()=>{
    const line = describeEvent({
        width: 32, height: 32, hotSpot: { x: 1, y: 2 }, bgra: new Uint8Array(32 * 32 * 4),
        shown: true, names: ['a', 'b'], changes: [{ path: 'a.txt', kind: 'written' }],
    });
    assert.equal(line,
        'width=32 height=32 hotSpot={"x":1,"y":2} bgra=<4096 bytes> shown=true names=[a b]'
        + ' changes=[{"path":"a.txt","kind":"written"}]');
});

test('a file\'s version block is read without reading the file', ()=>{
    // An installer asks after every file it puts down, a gigabyte archive
    // among them: the headers, the resource directory and the block are read,
    // and nothing else of it.
    const RSRC_RVA = 0x1000;
    const RSRC_FILE = 0x200;
    const SECTION_TABLE = 0x178;
    const block = Uint8Array.from({ length: 92 }, (_, at)=>at + 1);
    // type 16 -> id 1 -> language 0x409 -> the data entry -> the block, each
    // node a header of sixteen bytes and one entry of eight.
    const rsrc = new Uint8Array(88 + block.length);
    const tree = new DataView(rsrc.buffer);
    [[16, 24], [1, 48], [0x409, 72]].forEach(([key, next], level)=>{
        tree.setUint16(level * 24 + 14, 1, true);
        tree.setUint32(level * 24 + 16, key, true);
        tree.setUint32(level * 24 + 20, level < 2 ? (next | 0x80000000) >>> 0 : next, true);
    });
    tree.setUint32(72, RSRC_RVA + 88, true);
    tree.setUint32(76, block.length, true);
    rsrc.set(block, 88);
    const OVERLAY = 1 << 24;
    const bytes = new Uint8Array(RSRC_FILE + rsrc.length + OVERLAY);
    const view = new DataView(bytes.buffer);
    view.setUint16(0, 0x5a4d, true);
    view.setUint32(0x3c, 0x80, true);
    view.setUint32(0x80, 0x00004550, true);
    view.setUint16(0x84, 0x014c, true);
    view.setUint16(0x86, 1, true);
    view.setUint16(0x94, 224, true);
    view.setUint16(0x98, 0x010b, true);
    view.setUint32(0x98 + 60, RSRC_FILE, true);
    view.setUint32(0x98 + 92, 16, true);
    view.setUint32(0x98 + 96 + 2 * 8, RSRC_RVA, true);
    view.setUint32(0x98 + 96 + 2 * 8 + 4, 88, true);
    bytes.set(new TextEncoder().encode('.rsrc'), SECTION_TABLE);
    view.setUint32(SECTION_TABLE + 8, rsrc.length, true);
    view.setUint32(SECTION_TABLE + 12, RSRC_RVA, true);
    view.setUint32(SECTION_TABLE + 16, rsrc.length, true);
    view.setUint32(SECTION_TABLE + 20, RSRC_FILE, true);
    bytes.set(rsrc, RSRC_FILE);

    let read = 0;
    let position = 0;
    const filesystem = {
        open: (/** @type {string} */ path)=>{
            if (path !== 'C:\\Game\\content.gcf')
            {
                throw new Error('not found');
            }
            return {};
        },
        size: ()=>bytes.length,
        seek: (/** @type {any} */ handle, /** @type {number} */ offset)=>{
            position = offset;
        },
        read: (/** @type {any} */ handle, /** @type {number} */ length)=>{
            read += length;
            const out = bytes.slice(position, position + length);
            position += out.length;
            return out;
        },
        close: ()=>{},
    };
    assert.deepEqual(versionResourceOf(filesystem, 'C:\\Game\\content.gcf'), block);
    assert.ok(read < 0x2000, `${read} bytes read of ${bytes.length}`);
    // Only the two headers move apart. The section still points at the
    // original resource offset, with no file bytes backing the DOS stub.
    const distant = 0x10000003;
    const dos = bytes.slice(0, 64);
    new DataView(dos.buffer).setUint32(0x3c, distant, true);
    let largest = 0;
    const apart = { ...filesystem, size: ()=>512 * 1024 * 1024,
        /** @param {unknown} handle @param {number} length */
        read(handle, length){
            largest = Math.max(largest, length);
            if (length > 4096)
            {
                throw new Error('an unrelated gap was read');
            }
            if (!position)
            {
                return dos.subarray(0, length);
            }
            const start = position >= distant ? position - distant + 0x80 : position;
            return bytes.subarray(start, start + length);
        } };
    assert.deepEqual(versionResourceOf(apart, 'C:\\Game\\content.gcf'), block);
    assert.ok(largest <= 4096);
    view.setUint32(0x98 + 96 + 2 * 8 + 4, OVERLAY, true);
    read = 0;
    assert.deepEqual(versionResourceOf(filesystem, 'C:\\Game\\content.gcf'), block);
    assert.ok(read < 0x2000, 'a directory spanning all payloads still reads only its tables');
    assert.equal(versionResourceOf(filesystem, 'C:\\Game\\gone.gcf'), null);
    view.setUint32(0x98 + 96 + 2 * 8 + 4, 0, true);
    assert.equal(versionResourceOf(filesystem, 'C:\\Game\\content.gcf'), null,
        'an image with no resources has no version');
});

test('a synthesised library is read out of memory a page at a time, across its regions', async()=>{
    const backing = await trackedRun();
    // Its code and its .data are two regions; one read the image's size long
    // ran off the first, and a setup that asked the version of every module
    // in its process ended with an access violation.
    const pages = new Map([[0x10000, 1], [0x11000, 2], [0x13000, 4]]);
    const memory = {
        window: (/** @type {number} */ address, /** @type {number} */ length)=>{
            const fill = pages.get(address);
            if (fill === undefined || length > 0x1000)
            {
                throw Object.assign(new Error('unmapped'), { code: 'GUEST_ACCESS' });
            }
            return new Uint8Array(length).fill(fill);
        },
    };
    const module = { base: 0x10000, size: 0x3800 };
    const first = new LibraryImage(memory, module, backing);
    const image = first.slice(0, first.length);
    pages.set(0x11000, 9);
    const second = new LibraryImage(memory, module, backing, first);
    assert.equal(first.pages[0], second.pages[0]);
    assert.equal(first.pages[3], second.pages[3]);
    assert.notEqual(first.pages[1], second.pages[1]);
    assert.deepEqual([...first.slice(4095, 4097)], [1, 2]);
    assert.deepEqual([...second.slice(4095, 4097)], [1, 9]);
    assert.equal(image.length, 0x3800);
    assert.deepEqual([image[0], image[0x1000], image[0x2000], image[0x3000]], [1, 2, 0, 4],
        'each mapped page in its place, an unmapped one zeros');
    assert.throws(()=>new LibraryImage({ window: ()=>{
        throw new Error('not a fault');
    } }, { base: 0, size: 0x1000 }, backing), /not a fault/, 'any other error is not swallowed');
    first.dispose();
    second.dispose();
    backing.close();
});

test('the version block of a bundle file whose bytes are still coming is waited for, as a read '
    + 'waits for its own', async()=>{
    // Headers, a section table, a resource tree and the block, each in a
    // block of its own that has not arrived: every read misses once.
    const PAGE = 0x1000;
    const RSRC_RVA = 0x3000;
    const RSRC_FILE = 0x3000;
    const block = Uint8Array.from({ length: 64 }, (_, i)=>i + 1);
    const rsrc = new Uint8Array(PAGE + block.length);
    const tree = new DataView(rsrc.buffer);
    // Type 16, name 1, language 0, each a directory of one entry, then the leaf.
    [16, 1, 0].forEach((key, level)=>{
        const next = (level + 1) * 24;
        tree.setUint16(level * 24 + 14, 1, true);
        tree.setUint32(level * 24 + 16, key, true);
        tree.setUint32(level * 24 + 20, level < 2 ? (next | 0x80000000) >>> 0 : next, true);
    });
    tree.setUint32(72, RSRC_RVA + PAGE, true);
    tree.setUint32(76, block.length, true);
    rsrc.set(block, PAGE);
    const bytes = new Uint8Array(RSRC_FILE + rsrc.length);
    const view = new DataView(bytes.buffer);
    view.setUint16(0, 0x5a4d, true);
    view.setUint32(0x3c, 0x80, true);
    view.setUint32(0x80, 0x00004550, true);
    view.setUint16(0x84, 0x014c, true);
    view.setUint16(0x86, 1, true);
    view.setUint16(0x94, 224, true);
    view.setUint16(0x98, 0x010b, true);
    view.setUint32(0x98 + 60, PAGE, true);
    view.setUint32(0x98 + 92, 16, true);
    view.setUint32(0x98 + 96 + 2 * 8, RSRC_RVA, true);
    view.setUint32(0x98 + 96 + 2 * 8 + 4, 88, true);
    const SECTION_TABLE = 0x80 + 24 + 224;
    bytes.set(new TextEncoder().encode('.rsrc'), SECTION_TABLE);
    view.setUint32(SECTION_TABLE + 8, rsrc.length, true);
    view.setUint32(SECTION_TABLE + 12, RSRC_RVA, true);
    view.setUint32(SECTION_TABLE + 16, rsrc.length, true);
    view.setUint32(SECTION_TABLE + 20, RSRC_FILE, true);
    bytes.set(rsrc, RSRC_FILE);

    /** The pages that have arrived; a read of any other throws the volume's miss. */
    const resident = new Set();
    let position = 0;
    const filesystem = {
        open: ()=>({}),
        size: ()=>bytes.length,
        seek: (/** @type {any} */ handle, /** @type {number} */ offset)=>{
            position = offset;
        },
        read: (/** @type {any} */ handle, /** @type {number} */ length)=>{
            const pages = [];
            for (let page = Math.floor(position / PAGE); page * PAGE < position + length; page++)
            {
                if (!resident.has(page))
                {
                    pages.push(page);
                }
            }
            if (pages.length > 0)
            {
                throw Object.assign(new Error('not resident'), { code: 'BLOCK_MISS',
                    blocks: pages });
            }
            const out = bytes.slice(position, position + length);
            position += out.length;
            return out;
        },
        close: ()=>{},
    };
    /** @type {number[][]} */
    const fetched = [];
    const blocks = {
        fetch: async(/** @type {number[]} */ pages)=>{
            fetched.push(pages);
            pages.forEach(page=>resident.add(page));
        },
    };

    assert.equal(versionResourceOf(filesystem, 'C:\\Game\\steam.exe'), null,
        'with nothing to fetch the bytes through, a file still coming has none');
    const answer = versionResourceOf(filesystem, 'C:\\Game\\steam.exe', blocks);
    assert.equal(typeof (/** @type {any} */ (answer))?.then, 'function', 'it waits');
    assert.deepEqual(await answer, block);
    assert.ok(fetched.length >= 2 && fetched.length <= 4, `${fetched.length} fetches`);
    assert.deepEqual(versionResourceOf(filesystem, 'C:\\Game\\steam.exe', blocks), block,
        'and once they are here it answers at once');

    // Place each node on its own page, with a large unrelated gap before the payload.
    const sparse = new Uint8Array(RSRC_FILE + 10 * PAGE + block.length);
    sparse.set(bytes.subarray(0, RSRC_FILE));
    const header = new DataView(sparse.buffer);
    header.setUint32(0x98 + 96 + 2 * 8 + 4, 10 * PAGE, true);
    header.setUint32(SECTION_TABLE + 8, 11 * PAGE, true);
    header.setUint32(SECTION_TABLE + 16, 11 * PAGE, true);
    for (let i = 0; i < 3; i++)
    {
        const node = RSRC_FILE + i * PAGE;
        sparse.set(rsrc.subarray(i * 24, i * 24 + 24), node);
        header.setUint32(node + 20, (i + 1) * PAGE | (i < 2 ? 0x80000000 : 0), true);
    }
    header.setUint32(RSRC_FILE + 3 * PAGE, RSRC_RVA + 10 * PAGE, true);
    header.setUint32(RSRC_FILE + 3 * PAGE + 4, block.length, true);
    sparse.set(block, RSRC_FILE + 10 * PAGE);
    resident.clear();
    fetched.length = 0;
    const pages = { ...filesystem, size: ()=>sparse.length,
        /** @param {any} handle @param {number} length */
        read(handle, length){
            const page = Math.floor(position / PAGE);
            if (!resident.has(page))
            {
                throw Object.assign(new Error('waiting'), { code: 'BLOCK_MISS', blocks: [page] });
            }
            return sparse.slice(position, position + length);
        } };
    assert.deepEqual(await versionResourceOf(pages, 'C:\\Game\\steam.exe', blocks), block);
    assert.deepEqual(fetched.flat(), [0, 3, 4, 5, 6, 13]);
    resident.clear();
    let attempts = 0;
    assert.equal(await versionResourceOf(pages, 'C:\\Game\\steam.exe', {
        fetch: async()=>++attempts,
    }), null);
    assert.equal(attempts, 4, 'a page that never arrives is retried only four times');
});

test('each run has a first process id of its own, below the others and on the table step', ()=>{
    // A program that writes its id to a file to refuse a second copy of itself
    // found its own id there the next run, when every run had the same one.
    const ids = new Set(Array.from({ length: 64 }, ()=>runProcessId()));
    assert.ok(ids.size > 1, 'not the same id every run');
    for (const id of ids)
    {
        assert.ok(id >= 0x400 && id < 0x2000 && id % 8 === 0, `0x${id.toString(16)}`);
    }
});

test('the cpu setup\'s cores are a whole number from 1 to 32, and `executors`, their older name,'
    + ' is refused', ()=>{
    assert.equal(withCpuSetup({ cpu: { cores: 4 } }).cpu?.cores, 4);
    for (const cores of [0, 33, 2.5, -1, NaN])
    {
        assert.throws(()=>withCpuSetup({ cpu: { cores } }), /from 1 to 32/);
    }
    assert.throws(()=>withCpuSetup(/** @type {any} */ ({ executors: 3 })), /cpu\.cores/);
    assert.throws(()=>withCpuSetup(/** @type {any} */ ({ cpu: { cores: 3 }, executors: 3 })),
        /cpu\.cores/);
});

test('cores the caller names open before the program starts, automatic ones as threads want them',
    ()=>{
        const browser = { node: false, processors: 4 };
        assert.equal(withCpuSetup({ cpu: { cores: 4 } }).cpu?.eager, true);
        assert.equal(withCpuSetup({ cpu: { cores: 4, eager: false } }).cpu?.eager, false,
            'unless the caller says otherwise');
        assert.equal(withCpuSetup({}, browser).cpu?.eager, false, 'automatic: lazy');
        assert.equal(withCpuSetup({ cpu: { eager: true } }, browser).cpu?.eager, true);
        assert.equal(withCpuSetup({}, { node: true, processors: 4, named: '4' })
            .cpu?.eager, false, 'BOTTLIFY_CORES is the suite\'s choice, not the caller\'s');
    });

test('every thread on the second executor is the suites\' in node, and no page\'s', ()=>{
    const node = { node: true, named: '2', placement: 'beside' };
    assert.deepEqual(withCpuSetup({}, node).cpu, { cores: 2, eager: true, placement: 'beside' });
    assert.throws(()=>withCpuSetup({ cpu: { placement: 'beside' } },
        { node: false, processors: 8 }), /in node/);
});

test('a run that names no cores gets two fewer than a browser host\'s processors, which the'
    + ' graphics worker and the browser take, at most two; in node those BOTTLIFY_CORES names',
()=>{
    const browser = { node: false, processors: 4 };
    /** @param {number} processors */
    const coresOf = processors=>withCpuSetup({}, { ...browser, processors }).cpu?.cores;
    assert.deepEqual([1, 2, 3, 4, 8, 10, 32].map(coresOf), [undefined, undefined, 1, 2, 2, 2, 2]);
    assert.equal(withCpuSetup({}, { ...browser, processors: undefined }).cpu?.cores, undefined,
        'a host that does not say: one');
    assert.equal(withCpuSetup({ cpu: { cores: 1 } }, browser).cpu?.cores, 1, 'named, as named');
    const node = { node: true, processors: 4 };
    assert.equal(withCpuSetup({}, node).cpu?.cores, undefined, 'node: one, the same everywhere');
    assert.equal(withCpuSetup({}, { ...node, named: '4' }).cpu?.cores, 4, 'BOTTLIFY_CORES');
    assert.equal(withCpuSetup({}, { ...node, named: '' }).cpu?.cores, undefined);
});

test('the pool lends a process the host\'s cores its own leave, less two, and never none', ()=>{
    assert.equal(translatorsBeside(1, 4), 1, 'four cores, one for the program: one translator');
    assert.equal(translatorsBeside(4, 4), 1, 'the program takes them all: still one');
    assert.equal(translatorsBeside(1, 8), 5);
    assert.equal(translatorsBeside(4, 16), 10);
});

test('a miss brings in more the farther the bundle is, and no more than eight windows', ()=>{
    // A near bundle keeps the window the transport was tuned on; a bucket a
    // third of a second away has each round trip carry what the line delivers
    // in it, and the cap keeps one request under the request ceiling.
    assert.equal(windowFor(0), READ_AHEAD_BYTES, 'before any request');
    assert.equal(windowFor(NEAR_ROUND_TRIP_MS - 1), READ_AHEAD_BYTES, 'a near bundle');
    assert.equal(windowFor(2 * NEAR_ROUND_TRIP_MS), 2 * READ_AHEAD_BYTES);
    assert.equal(windowFor(350), 7 * READ_AHEAD_BYTES, 'a bucket at 350 ms');
    assert.equal(windowFor(60000), 8 * READ_AHEAD_BYTES, 'capped');
});

test('a graphics resource is handed cleared memory, and fresh memory is not written again', ()=>{
    /** @type {[number, number, number][]} */
    const filled = [];
    const fill = (/** @type {number} */ address, /** @type {number} */ value,
        /** @type {number} */ length)=>filled.push([address, value, length]);
    const recycled = { allocate: ()=>0x5000, block: ()=>({ fresh: false }) };
    assert.equal(allocateCleared(recycled, fill, 64), 0x5000);
    assert.deepEqual(filled, [[0x5000, 0, 64]]);
    const fresh = { allocate: ()=>0x9000, block: ()=>({ fresh: true }) };
    assert.equal(allocateCleared(fresh, fill, 64), 0x9000);
    assert.equal(filled.length, 1);
    const full = { allocate: ()=>0, block: ()=>null };
    assert.equal(allocateCleared(full, fill, 64), 0);
    assert.equal(filled.length, 1);
    // Bytes nobody reads before they are written -- a render target another
    // device draws -- are left as the heap had them.
    assert.equal(allocateCleared(recycled, fill, 64, false), 0x5000);
    assert.equal(filled.length, 1);
});

test('a graphics resource starts on a 16-byte boundary where the heap\'s next block does not', ()=>{
    const heap = createHeapAllocator({ base: 0x10000, size: 0x10000 });
    const fill = ()=>{};
    let offBoundary = 0;
    for (const bytes of [4, 36, 1, 44, 8, 52, 4608])
    {
        // An eight-byte block between them moves the heap's own next one.
        heap.allocate(8);
        const address = allocateCleared(heap, fill, bytes);
        assert.equal(heap.block(address)?.owner?.description, 'graphics');
        assert.equal(address % RESOURCE_ALIGNMENT, 0,
            `${bytes} bytes at 0x${address.toString(16)}`);
        assert.equal(heap.block(address)?.size, bytes, 'the block is the one handed out');
        offBoundary += heap.allocate(bytes) % RESOURCE_ALIGNMENT === 0 ? 0 : 1;
    }
    assert.ok(offBoundary > 0, 'the heap alone hands out blocks off the boundary');
});

test('freeze pauses a running program while it shows a frame, and ends only its own pause', ()=>{
    /** @type {any[]} */
    const posted = [];
    const worker = { handlers: {}, link: /** @type {any} */ ({
        tell: (/** @type {string} */ target, /** @type {string} */ method,
            /** @type {any[]} */ args)=>
        {
            assert.deepEqual([target, method], ['graphics', 'debug']);
            posted.push(args[0]);
        },
    }) };
    let paused = false;
    /** @type {string[]} */
    const told = [];
    const control = {
        pause: ()=>{ paused = true; told.push('pause'); },
        resume: ()=>{ paused = false; told.push('resume'); },
        paused: ()=>paused,
    };
    const debug = liveDumpOf(worker, control);
    // A program left running would present new frames, each the one shown again.
    debug.freeze(true);
    assert.equal(paused, true);
    debug.freeze(true);
    debug.freeze(false);
    assert.equal(paused, false);
    assert.deepEqual(told, ['pause', 'resume']);
    assert.deepEqual(posted.map(each=>each.freeze), [true, true, false]);
    // Someone else's pause is theirs to end.
    control.pause();
    debug.freeze(true);
    debug.freeze(false);
    assert.equal(paused, true);
    assert.deepEqual(told, ['pause', 'resume', 'pause']);
});

test('pixel reads await pause acknowledgement and never resume an existing pause', async()=>{
    const seen = /** @type {string[]} */ ([]);
    let paused = false;
    let acknowledge = ()=>{};
    const ready = new Promise(resolve=>{
        acknowledge = ()=>resolve(undefined);
    });
    const worker = { handlers: {}, link: /** @type {any} */ ({
        call: async(/** @type {string} */ target, /** @type {string} */ method,
            /** @type {any[]} */ args)=>
        {
            assert.deepEqual([target, method], ['graphics', 'debug']);
            seen.push('read');
            return args[0].pick.x;
        },
    }) };
    const debug = liveDumpOf(worker, {
        pause: ()=>assert.fail('the process must acknowledge its pause'),
        pauseForPick: async()=>{
            seen.push('pause');
            paused = true;
            await ready;
        },
        resume: ()=>{ paused = false; seen.push('resume'); },
        paused: ()=>paused,
    });
    const first = debug.pick(17);
    const second = debug.pick(18);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(seen, ['pause']);
    acknowledge();
    assert.deepEqual(await Promise.all([first, second]), [17, 18]);
    assert.deepEqual(seen, ['pause', 'read', 'read', 'resume']);
    paused = true;
    assert.equal(await debug.pick(19), 19);
    assert.equal(paused, true);
});

test('an iPhone translates without wasm tail calls; phones and Safari run on one core', ()=>{
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 '
        + '(KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1';
    const chromeIos = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 '
        + '(KHTML, like Gecko) CriOS/141.0 Mobile/15E148 Safari/604.1';
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 '
        + '(KHTML, like Gecko) Version/26.0 Safari/605.1.15';
    const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
        + '(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
    const android = 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) '
        + 'Chrome/141.0.0.0 Mobile Safari/537.36';
    const iphone26 = iphone.replace('Version/26.0', 'Version/26.4');
    const iphone27 = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 '
        + '(KHTML, like Gecko) Version/27.0.1 Mobile/15E148 Safari/604.1';
    for (const userAgent of [iphone27, chromeIos])
    {
        assert.equal(tailCallsFault({ userAgent }), true, userAgent);
    }
    // iOS 26 had no such defect; the Mac's agent is an iPad's too: tail calls kept.
    for (const userAgent of [iphone26, mac, chrome, android, 'Node.js/22', ''])
    {
        assert.equal(tailCallsFault({ userAgent }), false, userAgent);
    }
    for (const userAgent of [iphone, chromeIos, mac, android])
    {
        assert.equal(mobileOrSafari({ userAgent }), true, userAgent);
    }
    for (const userAgent of [chrome, 'Node.js/22', ''])
    {
        assert.equal(mobileOrSafari({ userAgent }), false, userAgent);
    }
    const off = withoutFaultingTailCalls({ cork: { config: { worker: false } } }, true);
    assert.deepEqual(off.cork.config,
        { crossTailCalls: false, callDepth: 64, worker: false });
    assert.equal(withoutFaultingTailCalls({ cork: { config: { crossTailCalls: true } } }, true)
        .cork.config.crossTailCalls, true, 'the caller\'s own setting wins');
    const options = {};
    assert.equal(withoutFaultingTailCalls(options, false), options);

    const browser = { node: false, processors: 8 };
    assert.equal(automaticCores(browser), 2);
    assert.equal(automaticCores({ ...browser, oneCore: true }), undefined, 'one core');
    assert.equal(withCpuSetup({ cpu: { cores: 3 } }, { ...browser, oneCore: true }).cpu?.cores, 3,
        'cores asked for by name are given');
});

test('a whole file larger than the heap\'s pool of fetched blocks is read whole, a piece at a time',
    async()=>{
        const BLOCK = 1024;
        const image = new Uint8Array(40 * BLOCK).map((_, at)=>(at * 7 + (at >> 10)) & 0xff);
        image.set([0x4d, 0x5a]);
        const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises');
        const { tmpdir } = await import('node:os');
        const { join } = await import('node:path');
        const directory = await mkdtemp(join(tmpdir(), 'bottlify-whole-'));
        let container;
        try
        {
            await writeFile(join(directory, 'game.exe'), image);
            await writeBundle({ root: directory, output: join(directory, 'b.btl'),
                blockSize: BLOCK, pack: (/** @type {Buffer} */ block)=>({ codec: 0,
                    bytes: block }) });
            container = new Uint8Array(await readFile(join(directory, 'b.btl')));
        }
        finally
        {
            await rm(directory, { recursive: true, force: true });
        }
        const { inflateRawSync } = await import('node:zlib');
        const bundle = await openBundle(async(at, length)=>container.subarray(at, at + length),
            (codec, bytes)=>(codec === 1 ? new Uint8Array(inflateRawSync(bytes)) : bytes));
        /**
         * A run with no store: eight blocks in memory, as the pool is to a large
         * image (a block takes 4 KiB of it at least).
         */
        const runCache = await openRunCache({ budget: 8 * 4096 });
        const cache = createBlockCache({ cache: runCache, kept: true, name: 'b',
            blockCount: bundle.blockCount });
        const source = createBundleSource({ bundle, blocks: cache });
        // The volume's handle reads, which move only by what they answer.
        const filesystem = {
            open: (/** @type {string} */ path)=>({ path, position: 0 }),
            size: (/** @type {any} */ handle)=>source.stat(handle.path)?.size ?? 0,
            /** @param {any} handle @param {number} length
             * @param {(bytes: Uint8Array, offset: number) => void} put */
            readInto(handle, length, put){
                const count = source.readInto(handle.path, handle.position, length, put);
                handle.position += count;
                return count;
            },
            close(){},
        };
        // The run's fetch: the blocks in, then the batch's end, where the
        // heap's cache lets go of all but its pool.
        let fetches = 0;
        const blocks = {
            fetch: async(/** @type {any[]} */ needed)=>{
                if (++fetches > 200)
                {
                    throw new Error('fetched for ever');
                }
                for (const { offset, packed, index } of needed)
                {
                    await putBlock(cache, index, container.subarray(offset, offset + packed));
                }
                await cache.persist();
            },
        };
        const read = await readWholeFile(filesystem, blocks, 'game.exe', 4 * BLOCK);
        assert.deepEqual(read, image, 'the file arrives whole, MZ first');
        assert.ok(fetches <= 10, `a fetch a piece (${fetches})`);
        await assert.rejects(readWholeFile(filesystem, blocks, 'game.exe', Infinity),
            /fetched for ever/, 'the whole file in one read never fits the pool');
        assert.ok(WHOLE_READ_BYTES * 2 <= RUN_CACHE_BYTES / 2,
            'a piece and the read-ahead beside it fit the pool, half the run cache');
        runCache.close();
    });

test('a divergence is said once, a loss the first time and every 256th with its count', ()=>{
    /** @type {[string, any][]} */
    const said = [];
    const report = divergenceReporter((name, payload)=>said.push([name, payload]));
    report('Direct3D', 'a state accepted and not drawn');
    report('Direct3D', 'a state accepted and not drawn');
    for (let time = 0; time < 512; time++)
    {
        report('Direct3D', 'lost: a draw', 'loss');
    }
    assert.deepEqual(said, [
        ['divergence', { api: 'Direct3D', detail: 'a state accepted and not drawn' }],
        ['loss', { api: 'Direct3D', detail: 'lost: a draw' }],
        ['loss', { api: 'Direct3D', detail: 'lost: a draw', seen: 256 }],
        ['loss', { api: 'Direct3D', detail: 'lost: a draw', seen: 512 }],
    ]);
    // And kept, for the diagnostics, after the journal has let them go.
    assert.deepEqual([...report.losses], [['Direct3D: lost: a draw', 512]]);
    assert.deepEqual([...report.divergences], ['Direct3D: a state accepted and not drawn']);
});

test('a shader that compiled is a journal line only when asked, one that failed always is', ()=>{
    /** @param {boolean} shaders */
    const journalled = shaders=>{
        /** @type {any} */
        let watcher = null;
        /** @type {[number, string, string][]} */
        const written = [];
        journalEvents({ onAny: (/** @type {any} */ w)=>{ watcher = w; } },
            { write: (level, category, _template, text)=>written.push([level, category, text]) },
            { shaders });
        const compiled = { api: 'D3DXCompileShader', profile: 'vs_2_0', entry: 'vsh',
            defines: [['EVA_SM_2_0', '1'], ['FOG', '']], source: 'float4 vsh() : POSITION { }',
            tokens: new Uint8Array(4) };
        watcher('shader-compiled', compiled);
        watcher('shader-compiled', { ...compiled, tokens: null, messages: 'error X3000' });
        return written;
    };
    const quiet = journalled(false);
    assert.equal(quiet.length, 1, 'off: only the failure');
    assert.equal(quiet[0][0], Level.WARN);
    assert.match(quiet[0][2], /float4 vsh/, 'the failed one with its source');
    const asked = journalled(true);
    assert.deepEqual(asked[0], [Level.INFO, 'shader-compiled',
        'D3DXCompileShader vs_2_0 vsh defines=[EVA_SM_2_0=1 FOG=]']);
    assert.doesNotMatch(asked[0][2], /float4/, 'no source for one that compiled');
});

test('console output that ends no line is journalled in pieces, not joined at each print', ()=>{
    /** @type {string[]} */
    const written = [];
    /** @type {any} */
    let watcher = null;
    journalEvents({ onAny: (/** @type {any} */ w)=>{ watcher = w; } },
        { write: (_level, _category, _template, text)=>written.push(text) });
    for (let n = 0; n < 1000; n++)
    {
        watcher('output', { handle: 3, text: '.'.repeat(24) });
    }
    watcher('exit', {});
    const dots = written.map(one=>one.replace(/^.*text=/, '')).join('');
    assert.equal(dots.replace(/[^.]/g, '').length, 24_000, 'every one of them');
    assert.ok(written.length > 2, 'before the line, and the program, has ended');
});

test('console output written a character at a time is journalled a line at a time', ()=>{
    /** @type {any} */
    let watcher = null;
    /** @type {string[]} */
    const written = [];
    journalEvents({ onAny: (/** @type {any} */ w)=>{ watcher = w; } },
        { write: (_level, category, _template, text)=>written.push(`${category} ${text}`) });
    for (const ch of 'one\r\ntwo\n')
    {
        watcher('output', { handle: 3, text: ch });
    }
    watcher('output', { handle: 7, text: 'other' });
    watcher('output', { handle: 3, text: 'tail' });
    assert.deepEqual(written, ['output handle=3 text=one', 'output handle=3 text=two']);
    watcher('exit', { code: 0 });
    assert.deepEqual(written.slice(2), ['output handle=3 text=tail', 'output handle=7 text=other',
        'exit code=0'], 'an unfinished line is said when the process ends');
});

test('a yield answers the other executors each time their bell rings while it lasts', async()=>{
    let rung = 0;
    /** @type {(() => void)[]} */
    let sleepers = [];
    let looks = 0;
    const bell = {
        rung: ()=>rung,
        waitAsync: (/** @type {number} */ seen, /** @type {number} */ ms)=>new Promise(wake=>{
            void seen;
            void ms;
            looks++;
            sleepers.push(()=>wake(undefined));
        }),
    };
    const ring = ()=>{
        rung++;
        const woken = sleepers;
        sleepers = [];
        woken.forEach(wake=>wake());
    };
    let answers = 0;
    const answering = answeringWhile(bell, ()=>{
        answers++;
    });
    answering.begin();
    await Promise.resolve();
    ring();
    await new Promise(next=>setImmediate(next));
    ring();
    await new Promise(next=>setImmediate(next));
    assert.equal(answers, 2, 'each ring during the yield answered');
    answering.end();
    ring();
    await new Promise(next=>setImmediate(next));
    assert.equal(answers, 2, 'nothing answered once the yield is over');
    const armed = looks;
    answering.begin();
    answering.end();
    answering.begin();
    answering.end();
    assert.equal(looks, armed + 1, 'a look parked on the bell serves the yields after it');
    ring();
    await new Promise(next=>setImmediate(next));
    assert.equal(answers, 2, 'and answers none of the gaps between them');
});

test('a yield that answers the executors makes no garbage of its own', async()=>{
    // The engine thread yields thousands of times a second; a promise, a race
    // and closures a yield were 2.5 KB each (node).
    const parked = new Promise(()=>{});
    const answering = answeringWhile({ rung: ()=>0, waitAsync: ()=>parked }, ()=>{});
    const settled = Promise.resolve();
    const bytes = await bytesPerAwait(async()=>{
        answering.begin();
        await settled;
        answering.end();
    }, { empty: async()=>{
        await settled;
    } });
    assert.ok(bytes < 16, `${bytes.toFixed(1)} bytes a yield`);
});

test('a turn waiting on the host is told how without a record made for it', async()=>{
    const waiting = { fetching: 0, idlers: 1, suspended: 1, spun: 9, others: false };
    assert.deepEqual(idleWait(waiting), { phase: 'idle-message-wait', timer: true });
    // Kept, as the run loop keeps it across the wait: a record that escapes
    // is made on the heap (105 bytes a wait, node, before).
    /** @type {any} */
    let kept = null;
    const bytes = await bytesPerCall(()=>{
        kept = idleWait(waiting);
    });
    assert.equal(kept.timer, true);
    assert.ok(bytes < 8, `${bytes.toFixed(1)} bytes a wait`);
});

test('a trip to the event loop makes nothing beside the trip itself', async()=>{
    const settled = Promise.resolve();
    let clock = 0;
    const trip = pacedYield({ macrotask: ()=>settled, now: ()=>clock++, intervalMs: 0 });
    const pending = { suspended: 0, fetching: 0, idlers: 0, spun: 1 };
    assert.equal(trip.yield(pending), settled, 'the trip itself, with no reaction attached');
    const bytes = await bytesPerAwait(()=>/** @type {Promise<void>} */ (trip.yield(pending)));
    assert.ok(bytes < 16, `${bytes.toFixed(1)} bytes a trip`);
});

test('resource handles point at live PE data entries until their module goes away', ()=>{
    for (const flat of [false, true])
    {
        const file = resourceLibrary();
        const image = parsePe(file);
        const base = 0x1_10000000;
        const start = flat ? 0x200 : 0x1000;
        const mapped = new Uint8Array(image.sizeOfImage);
        mapped.set(file.subarray(0x200), start);
        const module = { base, image, flat, fileSize: file.length };
        const instance = base + (flat ? 1 : 2);
        const files = new Map([[instance, module]]);
        const lookup = resourceLookup(()=>null, new Map(), files, (address, length)=>
            mapped.subarray(address - base, address - base + length));
        const errors = /** @type {number[]} */ ([]);
        const fns = createResourceFunctions({ ...lookup, guest: guestOver(mapped, 8),
            setLastError: code=>errors.push(code) });
        const handle = fns.FindResourceA.handler([instance, 1, 10]);
        assert.equal(handle, base + start + 72);
        const split = Object.assign([instance >>> 0, handle >>> 0], { high: [1, 1] });
        assert.equal(fns.SizeofResource.handler(split), 4);
        assert.equal(fns.SizeofResource.handler([0, handle]), 4);
        assert.equal(fns.LoadResource.handler([0, handle]), base + start + 88);
        assert.equal(fns.LoadResource.handler(split), base + start + 88);
        assert.equal(fns.FindResourceW.handler(Object.assign([instance >>> 0, 1, 10],
            { high: [1, 0, 0] })), handle);
        assert.equal(fns.FindResourceExW.handler([instance, 10, 1, 0x409]), handle);
        assert.equal(fns.SizeofResource.handler([instance, handle]), 4);
        assert.equal(fns.LoadResource.handler([instance, handle]), base + start + 88);
        const view = new DataView(mapped.buffer);
        view.setUint32(start + 72, 0x1059, true);
        view.setUint32(start + 76, 3, true);
        assert.equal(fns.SizeofResource.handler([instance, handle]), 3);
        assert.equal(fns.LoadResource.handler([instance, handle]), base + start + 89);
        assert.equal(fns.LockResource.handler([base + start + 89]), base + start + 89);
        assert.deepEqual(errors, []);
        assert.equal(fns.SizeofResource.handler([instance, base + start + 90]), 0);
        files.clear();
        assert.equal(fns.SizeofResource.handler([instance, handle]), 0);
        assert.equal(fns.LoadResource.handler([instance, handle]), 0);
        assert.deepEqual(errors, [1812, 1812, 1812]);
    }
});

test('resource data entries use the module layout even when only the original file is available',
    ()=>{
        const file = resourceLibrary();
        const image = parsePe(file);
        const base = 0x400000;
        const main = { base, image, file };
        const lookup = resourceLookup(()=>main, new Map([[base, main]]));
        const entry = lookup.resourceHandle(0, 10, 1);
        assert.equal(entry, base + 0x1048);
        assert.equal(lookup.resourceValue(base, entry, false), base + 0x1058);
        assert.equal(lookup.resourceValue(0, entry, true), 4);
        assert.equal(lookup.resourceValue(0, entry - 0x1000, true), null);
        assert.equal(lookup.resourceValue(base + 0x10000, entry, true), null);
        const gone = resourceLookup(()=>main, new Map(), new Map(),
            ()=>{ throw new Error('module unmapped'); });
        assert.equal(gone.resourceHandle(0, 10, 1), 0);
        assert.equal(gone.resourceValue(0, entry, true), null);
    });

test('a DLL resource keeps its owner with a null or different loaded module', ()=>{
    const file = resourceLibrary();
    const image = parsePe(file);
    const main = { base: 0x400000, image, file };
    const dll = { base: 0x1_10000000, image, file };
    const modules = new Map([[main.base, main], [dll.base, dll]]);
    const lookup = resourceLookup(()=>main, modules);
    const handle = lookup.resourceHandle(dll.base, 10, 1);
    assert.equal(handle, dll.base + 0x1048);
    for (const hint of [0, main.base, dll.base])
    {
        assert.equal(lookup.resourceValue(hint, handle, true), 4);
        assert.equal(lookup.resourceValue(hint, handle, false), dll.base + 0x1058);
    }
    modules.delete(dll.base);
    assert.equal(lookup.resourceValue(0, handle, true), null);
    assert.equal(lookup.resourceValue(main.base, handle, false), null);
});

test('page link waits observe the guest deadline and the limit for other devices', async()=>{
    /** @type {number[]} */
    const limits = [];
    let turns = 0;
    const pacing = pagePacing({ macrotask: async()=>{ turns++; }, hidden: ()=>false, lookMs: 8,
        inbound: { idleAsync: async(ms = Infinity)=>{
            limits.push(ms);
            return 'handled';
        } } });
    const idle = { timer: true, sleep: true, deadlineMs: null, wakes: [] };
    await pacing.wait(idle);
    await pacing.wait({ ...idle, deadlineMs: 3 });
    await pacing.wait({ ...idle, timer: false, deadlineMs: 90 });
    await pacing.wait({ ...idle, timer: false, sleep: false });
    assert.deepEqual(limits, [8, 3, 8]);
    assert.equal(turns, 1);
});

test('the run backs a non-power-of-two bottle by frames, including its tables and cache',
    async()=>{
        const frame = 65536;
        const memorySize = 96 * 1024 * 1024 + 1;
        const bottle = await runMemoryOf({ executable: new Uint8Array(0), memorySize,
            pageFile: false, cache: { budget: 32 << 20 } });
        try
        {
            const pages = Math.ceil(memorySize / frame);
            assert.equal(bottle.hot, pages * frame);
            assert.equal(bottle.limit, bottle.hot);
            assert.equal(bottle.reserve, 0);
            const held = bottle.memory.buffer.byteLength;
            assert.ok(held < bottle.hot);
            assert.throws(()=>bottle.memory.grow(pages + 1 - held / frame), RangeError);
            assert.equal(bottle.memory.buffer.byteLength, held);
        }
        finally
        {
            bottle.close();
        }
    });

test('a bottle with a disk keeps a 64th of its RAM for the cache, 4 MiB at most', ()=>{
    const MIB = 2 ** 20;
    assert.deepEqual([64, 256, 512, 2048].map(hot=>cacheFloorOf(hot * MIB, true) / MIB),
        [1, 4, 4, 4]);
    assert.equal(cacheFloorOf(96 * MIB + 65536, true) % 65536, 0, 'whole pages');
    assert.equal(cacheFloorOf(256 * MIB, false), 0, 'it would be taken from the program for good');
});

/** @param {number} value */
const dword = value=>[0, 8, 16, 24].map(by=>value >>> by & 255);
for (const [mebibytes, homes] of /** @type {[number, number | null][]} */ ([[256, null],
    [511, null], [512, 384], [640, 512], [768, 640], [1024, 896], [2048, 1920]]))
{
    test(`a bottle of ${mebibytes} MiB has places for ${homes ?? 'too little of'} a flat program's`
        + ' memory', async()=>{
        const memorySize = mebibytes * 2 ** 20;
        const executable = buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess', 'VirtualAlloc'] },
            // VirtualAlloc(0, 1 MiB, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE); ExitProcess(eax)
            code: ({ iat })=>[0x6a, 0x04, 0x68, 0, 0x30, 0, 0, 0x68, 0, 0, 0x10, 0, 0x6a, 0,
                0xff, 0x15, ...dword(iat('VirtualAlloc')), 0x50, 0xff, 0x15,
                ...dword(iat('ExitProcess'))] });
        const options = { executable, memorySize, pageFile: /** @type {false} */ (false),
            cork: { config: { flatSpace: true } } };
        const bottle = await runMemoryOf(options);
        // As many as Cellar gives, which the rule is worked out from.
        assert.equal(bottle.window?.bytes ?? null, homes === null ? null : homes * 2 ** 20);
        bottle.close();
        const app = await createApp(options);
        try
        {
            assert.equal(await app.run() >>> 20, 0x050, 'the MiB where allocations begin');
            const { cork } = app.diagnostics().find((/** @type {any} */ one)=>one.name === 'cpu').metrics;
            assert.equal(cork.oneRun, homes !== null);
            assert.equal(cork.noRunFor, homes === null
                ? 'the bottle has too few places for a program\'s memory' : undefined);
        }
        finally
        {
            await app.dispose();
        }
    });
}

test('the bottles whose places reach all a program addresses are flat up to 4 GiB', ()=>{
    assert.deepEqual([2, 3, 4, 5].map(gibibytes=>flatBytesOf(gibibytes * 2 ** 30)),
        [2 ** 31, 2 ** 31, 2 ** 31, 0]);
});

test('an engine that pays for a memory\'s length has a small bottle unasked,'
    + ' and none made whole for speed', ()=>{
    const MIB = 2 ** 20;
    assert.deepEqual([true, false].map(defaultMemorySize), [512 * MIB, 1024 * MIB]);
    assert.equal(defaultMemorySize(), 1024 * MIB, 'node is V8');
    assert.deepEqual([512, 640, 1024, 4096].map(hot=>flatBytesOf(hot * MIB, true)), [0, 0, 0, 0]);
    assert.equal(flatBytesOf(512 * MIB, false), 2 ** 31);
});

test('in Safari a bottle of any size has one run where `flatSpace` is named, else none', async t=>{
    const own = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    t.after(()=>own ? Object.defineProperty(globalThis, 'navigator', own)
        : Reflect.deleteProperty(globalThis, 'navigator'));
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
        userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/26.0 Safari/605.1.15' } });
    for (const mib of [512, 1024])
    {
        const windowOf = async(/** @type {any} */ config)=>(await runMemoryOf({
            executable: new Uint8Array(0), memorySize: mib * 2 ** 20, cork: { config } })).window;
        assert.equal(await windowOf({}), null, `${mib} MiB`);
        assert.equal(await windowOf({ flatSpace: false }), null);
        assert.notEqual(await windowOf({ flatSpace: true }), null);
    }
});

test('film audio lends the accepted prefix and queues only its owned tail until played', async()=>{
    const memory = await trackedRun();
    let room = 5;
    let closes = 0;
    /** @type {number[]} */
    const heard = [];
    /** @type {ArrayBufferLike[]} */
    const sources = [];
    const track = {
        room: ()=>room,
        close: ()=>closes++,
        /** @param {Uint8Array} bytes */
        write(bytes){
            assert.equal(bytes.length % 4, 0);
            sources.push(bytes.buffer);
            heard.push(...new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2));
            room -= bytes.length;
            return bytes.length / 4;
        },
    };
    const film = createFilmAudio(memory, ()=>({ sampleRate: 44100, open: ()=>track }), assert.fail);
    const block = Int16Array.of(1, 2, 3, 4, 5, 6);
    film.play(block, 1, 44100, 2);
    assert.deepEqual(heard, [1, 2]);
    assert.equal(sources[0], block.buffer);
    assert.equal(memory.count(), 1);
    assert.equal(film.current?.ledger.heldBytes, 8);
    block.fill(0);
    film.play(Int16Array.of(7, 8), 1, 44100, 2);
    assert.equal(memory.count(), 2);
    room = 4;
    film.flush();
    assert.equal(memory.count(), 2, 'the first tail still has a frame');
    room = 8;
    film.flush();
    assert.equal(memory.count(), 0);
    assert.deepEqual(heard, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.ok(sources.slice(1).every(source=>source === memory.memory.buffer));
    assert.equal(film.current?.ledger.taken, 4);
    room = 256;
    film.play(Int16Array.of(9, 10), 1, 44100, 2);
    assert.equal(memory.count(), 0, 'a whole block fitted, no queue');
    film.close();
    film.close();
    assert.equal(closes, 1);
    memory.close();
});

test('film audio drops obsolete tails on rate, channel and film changes and at shutdown',
    async()=>{
        const memory = await trackedRun();
        let closes = 0;
        let opens = 0;
        const output = {
            sampleRate: 48000,
            open(){
                assert.equal(memory.count(), 0);
                assert.equal(opens++, closes);
                return { room: ()=>0, write: ()=>assert.fail('queue full'), close: ()=>closes++ };
            },
        };
        const film = createFilmAudio(memory, ()=>output, assert.fail);
        const pcm = Int16Array.of(1, 2);
        film.play(pcm, 1, 22050, 2);
        film.play(pcm, 1, 44100, 2);
        film.play(pcm, 1, 44100, 1);
        film.play(pcm, 2, 44100, 1);
        assert.equal(memory.count(), 1);
        film.select(3);
        assert.equal(memory.count(), 0, 'a silent film closes its predecessor');
        film.play(pcm, 4, 44100, 2);
        film.close();
        film.flush();
        film.play(pcm, 5, 44100, 2);
        assert.equal(opens, 5);
        assert.equal(closes, opens);
        memory.close();
    });

test('film audio reports queue refusal without retaining the borrowed decoder bytes', async()=>{
    const memory = await trackedRun();
    const refused = { ...memory, place(){
        throw new NoRoom('test', 4, 'held');
    } };
    let losses = 0;
    const film = createFilmAudio(refused, ()=>({ sampleRate: 44100,
        open: ()=>({ room: ()=>0, close(){} }) }), ()=>losses++);
    film.play(Int16Array.of(1, 2), 1, 44100, 2);
    assert.equal(losses, 1);
    assert.equal(film.current?.ledger.heldBytes, 0);
    assert.equal(film.current?.ledger.held.length, 0);
    film.close();
    memory.close();
});

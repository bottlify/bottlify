/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExe } from '../../../../../../tools/fixtures/make-pe.mjs';
import { mapImage } from '../../loader/internal/image.js';
import { guestOver } from '../common/guest.fixture.js';
import { createQueryFunctions } from './query.js';
import { STATUS } from './status.js';
import { LDR_DATA, LDR_ENTRY, PEB, TEB, createProcessBlocks } from '../kernel32/teb.js';
import { VER, WINDOWS_VERSIONS, setCondition } from '../kernel32/versions.js';
import { testProcessors } from '../kernel.fixture.js';
import { argBytesOf } from '../../../system/signature.js';

const TEB_AT = 0x1000;
const PEB_AT = 0x2000;
/** NtCurrentProcess(), as the bridge hands a HANDLE. */
const SELF = 0xffffffff;
const BUFFER = 0x100;
const RETURN_LENGTH = 0x80;

const OSVERSIONINFOW_SIZE = 276;
const OSVERSIONINFOEXW_SIZE = 284;
const PAGE_SIZE = 0x1000;

/**
 * @param {Object} [options]
 * @param {boolean} [options.blocks]  Whether the process has its blocks yet.
 * @param {number} [options.arenaSize]
 */
function fakeHost({ blocks = true, arenaSize = 64 * 1024 * 1024 } = {}){
    const bytes = new Uint8Array(0x3000);
    const view = new DataView(bytes.buffer);
    if (blocks)
    {
        view.setUint32(TEB_AT + TEB.PEB, PEB_AT, true);
        view.setUint32(TEB_AT + TEB.PROCESS_ID, 0x1234, true);
        view.setUint32(PEB_AT + PEB.OS_MAJOR_VERSION, 5, true);
        view.setUint32(PEB_AT + PEB.OS_MINOR_VERSION, 1, true);
        view.setUint16(PEB_AT + PEB.OS_BUILD_NUMBER, 2600, true);
        view.setUint16(PEB_AT + PEB.OS_CSD_VERSION, 0x0300, true);
        view.setUint32(PEB_AT + PEB.OS_PLATFORM_ID, 2, true);
    }
    return {
        processors: testProcessors(),
        bytes,
        view,
        guest: guestOver(bytes),
        teb: ()=>(blocks ? TEB_AT : 0),
        arena: { base: 0x400000, size: arenaSize },
    };
}

test('LdrFindEntryForAddress answers the loaded module whose image holds the address', ()=>{
    const host = fakeHost();
    const { view } = host;
    const LDR = 0x2400;
    const FIRST = 0x2500;
    const SECOND = 0x2600;
    const head = LDR + LDR_DATA.IN_LOAD_ORDER_MODULE_LIST;
    view.setUint32(PEB_AT + PEB.LDR, LDR, true);
    // head -> FIRST -> SECOND -> head, by the load-order links.
    view.setUint32(head, FIRST + LDR_ENTRY.IN_LOAD_ORDER_LINKS, true);
    view.setUint32(FIRST + LDR_ENTRY.IN_LOAD_ORDER_LINKS, SECOND + LDR_ENTRY.IN_LOAD_ORDER_LINKS,
        true);
    view.setUint32(SECOND + LDR_ENTRY.IN_LOAD_ORDER_LINKS, head, true);
    view.setUint32(FIRST + LDR_ENTRY.DLL_BASE, 0x400000, true);
    view.setUint32(FIRST + LDR_ENTRY.SIZE_OF_IMAGE, 0x10000, true);
    view.setUint32(SECOND + LDR_ENTRY.DLL_BASE, 0x10000000, true);
    view.setUint32(SECOND + LDR_ENTRY.SIZE_OF_IMAGE, 0x2000, true);
    const fns = createQueryFunctions(host);
    const find = (/** @type {number} */ address)=>
        fns.LdrFindEntryForAddress.handler([address, BUFFER]);
    assert.equal(find(0x10001fff), STATUS.SUCCESS);
    assert.equal(view.getUint32(BUFFER, true), SECOND, 'the image\'s last byte is in it');
    assert.equal(find(0x400000), STATUS.SUCCESS);
    assert.equal(view.getUint32(BUFFER, true), FIRST);
    assert.equal(find(0x10002000), STATUS.NO_MORE_ENTRIES, 'just past the image');
    assert.equal(fns.LdrFindEntryForAddress.handler([0x400000, 0]), STATUS.INVALID_PARAMETER);
});

test('RtlGetVersion reports what the process block holds', ()=>{
    // Not constants of its own: this is where Windows keeps the version, and a
    // program that reads the block directly must find the same numbers as one
    // that asks. Two sources drift the moment either is edited.
    const host = fakeHost();
    const fns = createQueryFunctions(host);
    host.view.setUint32(BUFFER, OSVERSIONINFOW_SIZE, true);

    assert.equal(fns.RtlGetVersion.handler([BUFFER]), STATUS.SUCCESS);
    assert.equal(host.view.getUint32(BUFFER + 4, true), 5, 'major');
    assert.equal(host.view.getUint32(BUFFER + 8, true), 1, 'minor');
    assert.equal(host.view.getUint32(BUFFER + 12, true), 2600, 'build');
    assert.equal(host.view.getUint32(BUFFER + 16, true), 2, 'VER_PLATFORM_WIN32_NT');
    assert.equal(host.view.getUint32(BUFFER, true), OSVERSIONINFOW_SIZE,
        'and the size the caller declared is left alone');
});

test('RtlGetVersion answers each Windows the process block was built for', ()=>{
    // The block as the loader writes it, read back through the call: the
    // service pack comes from the block's own WORD and string, and the suite
    // and product type, which live in the kernel's shared page on Windows,
    // from the version the host names.
    for (const version of Object.values(WINDOWS_VERSIONS))
    {
        const bytes = new Uint8Array(0x10000);
        const view = new DataView(bytes.buffer);
        let next = 0x4000;
        const blocks = createProcessBlocks({
            allocate: size=>{
                const at = next;
                next += size + 15 & ~15;
                return at;
            },
            guest: guestOver(bytes),
            processId: 0x1234,
            version,
            imageBase: 0x400000,
        });
        const { teb } = blocks.createThreadBlock({ id: 1, stackBase: 0x3000, stackLimit: 0x2000 });
        const fns = createQueryFunctions({
            processors: testProcessors(),
            guest: guestOver(bytes),
            teb: ()=>teb,
            arena: { base: 0x400000, size: 0x100000 },
            version,
        });
        bytes.fill(0xcd, BUFFER, BUFFER + OSVERSIONINFOEXW_SIZE);
        view.setUint32(BUFFER, OSVERSIONINFOEXW_SIZE, true);

        assert.equal(fns.RtlGetVersion.handler([BUFFER]), STATUS.SUCCESS);
        assert.deepEqual([4, 8, 12, 16].map(at=>view.getUint32(BUFFER + at, true)),
            [version.major, version.minor, version.build, 2], version.name);
        const csd = String.fromCharCode(...Array.from({ length: version.csdVersion.length },
            (_, index)=>view.getUint16(BUFFER + 20 + index * 2, true)));
        assert.equal(csd, version.csdVersion, version.name);
        assert.equal(view.getUint16(BUFFER + 20 + version.csdVersion.length * 2, true), 0);
        assert.equal(view.getUint16(BUFFER + 0x114, true), version.servicePackMajor);
        assert.equal(view.getUint16(BUFFER + 0x116, true), version.servicePackMinor);
        assert.equal(view.getUint16(BUFFER + 0x118, true), version.suiteMask, version.name);
        assert.equal(bytes[BUFFER + 0x11a], version.productType);
    }
});

test('a structure size nobody recognises is refused rather than partly filled', ()=>{
    // The size field is how the caller says which structure it allocated. Writing
    // the larger one into the smaller runs past the end of the caller's object.
    const host = fakeHost();
    const fns = createQueryFunctions(host);
    host.view.setUint32(BUFFER, 200, true);

    assert.equal(fns.RtlGetVersion.handler([BUFFER]), STATUS.INVALID_PARAMETER);
    assert.equal(host.view.getUint32(BUFFER + 4, true), 0, 'nothing was written');
});

test('the extended structure carries the product type', ()=>{
    const host = fakeHost();
    const fns = createQueryFunctions(host);
    host.view.setUint32(BUFFER, OSVERSIONINFOEXW_SIZE, true);

    assert.equal(fns.RtlGetVersion.handler([BUFFER]), STATUS.SUCCESS);
    assert.equal(host.bytes[BUFFER + 0x11a], 1, 'VER_NT_WORKSTATION');
});

test('no process block means no version, not a version of zero', ()=>{
    // Zeros read as a system older than any Windows, and a program that checks a
    // minimum refuses to run on the strength of a structure nobody filled in.
    const host = fakeHost({ blocks: false });
    const fns = createQueryFunctions(host);
    host.view.setUint32(BUFFER, OSVERSIONINFOW_SIZE, true);

    assert.equal(fns.RtlGetVersion.handler([BUFFER]), STATUS.UNSUCCESSFUL);
});

test('an information class this engine cannot answer is refused', ()=>{
    // A plausible structure of invented numbers is indistinguishable from a real
    // one to the caller, and it gets acted on long before anybody finds out.
    const host = fakeHost();
    const fns = createQueryFunctions(host);

    assert.equal(
        fns.NtQuerySystemInformation.handler([2, BUFFER, 0x100, 0]),
        STATUS.INVALID_INFO_CLASS);
    assert.equal(
        fns.NtQueryInformationProcess.handler([0, 1, BUFFER, 0x100, 0]),
        STATUS.INVALID_INFO_CLASS);
});

test('data runs as code, permanently, and a program asking to change that is refused', ()=>{
    // No page refuses to execute here, so the execute flags are those of a
    // system whose DEP is always off: enabled, and permanent -- which is what
    // makes Windows refuse a change, as it is refused here.
    const MEM_EXECUTE_OPTION_ENABLE = 0x2;
    const MEM_EXECUTE_OPTION_PERMANENT = 0x8;
    const host = fakeHost();
    const fns = createQueryFunctions(host);
    assert.equal(fns.NtQueryInformationProcess.handler([SELF, 0x22, BUFFER, 4, RETURN_LENGTH]),
        STATUS.SUCCESS);
    assert.equal(host.view.getUint32(BUFFER, true),
        MEM_EXECUTE_OPTION_ENABLE | MEM_EXECUTE_OPTION_PERMANENT);
    host.view.setUint32(BUFFER, 0x1, true);
    assert.equal(fns.NtSetInformationProcess.handler([SELF, 0x22, BUFFER, 4]),
        STATUS.ACCESS_DENIED);
    assert.equal(fns.NtSetInformationProcess.handler([SELF, 12, BUFFER, 4]), STATUS.SUCCESS,
        'any other class is taken');
});

test('the image file name is the program\'s path, natively or as Win32 names it', ()=>{
    const native = '\\Device\\HarddiskVolume1\\App\\a.exe';
    const host = { ...fakeHost(),
        imagePath: ()=>({ win32: 'C:\\App\\a.exe', native }) };
    const fns = createQueryFunctions(host);
    const size = 8 + (native.length + 1) * 2;
    assert.equal(fns.NtQueryInformationProcess.handler([SELF, 27, BUFFER, 8, RETURN_LENGTH]),
        STATUS.INFO_LENGTH_MISMATCH, 'no room for the characters');
    assert.equal(host.view.getUint32(RETURN_LENGTH, true), size, 'and the size it needs');
    assert.equal(fns.NtQueryInformationProcess.handler([SELF, 27, BUFFER, size, 0]),
        STATUS.SUCCESS);
    assert.equal(host.view.getUint16(BUFFER, true), native.length * 2, 'Length');
    assert.equal(host.view.getUint16(BUFFER + 2, true), native.length * 2 + 2, 'MaximumLength');
    assert.equal(host.view.getUint32(BUFFER + 4, true), BUFFER + 8, 'the characters follow');
    const text = String.fromCharCode(...new Uint16Array(host.bytes.slice(BUFFER + 8,
        BUFFER + 8 + native.length * 2).buffer));
    assert.equal(text, native);
    assert.equal(fns.NtQueryInformationProcess.handler([SELF, 43, BUFFER, 0x100, 0]),
        STATUS.SUCCESS);
    assert.equal(host.view.getUint16(BUFFER, true), 'C:\\App\\a.exe'.length * 2, 'Win32\'s');
    assert.equal(createQueryFunctions(fakeHost()).NtQueryInformationProcess.handler(
        [SELF, 27, BUFFER, 0x100, 0]), STATUS.INVALID_INFO_CLASS, 'without the path, unknown');
    assert.equal(fns.NtQueryInformationProcess.handler([0, 43, BUFFER, 8, 0]),
        STATUS.INVALID_HANDLE, 'no handle names no process');
    assert.equal(fns.NtQueryInformationProcess.handler([0, 0, 0, 0, 0]),
        STATUS.INFO_LENGTH_MISMATCH, 'a fixed class\'s length is checked before the handle');
    assert.equal(fns.NtQueryInformationProcess.handler([0, 0, BUFFER, 0x18, 0]),
        STATUS.INVALID_HANDLE);
});

test('a process handle reads the classes its rights let it, after the class and its length', ()=>{
    // Wine's process.c test_process_info, on OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION).
    const host = { ...fakeHost(),
        imagePath: ()=>({ win32: 'C:\\a.exe', native: '\\Device\\HarddiskVolume1\\a.exe' }),
        // This process's own id: 0x40 opened with the limited right, 0x44 with PROCESS_TERMINATE.
        processOf: ()=>({ current: true }),
        handleAccess: (/** @type {number} */ handle)=>(handle === 0x40 ? 0x1000 : 1),
        debugState: ()=>({ debugged: false, object: null, inherit: true }) };
    const query = createQueryFunctions(host).NtQueryInformationProcess.handler;
    for (const refused of [7, 0x1f, 0x22])
    {
        assert.equal(query([0x40, refused, BUFFER, 4, 0]), STATUS.ACCESS_DENIED,
            `class ${refused}`);
        assert.equal(query([SELF, refused, BUFFER, 4, 0]), STATUS.SUCCESS,
            'the pseudo-handle reads everything');
    }
    for (const [limited, size] of [[0, 0x18], [18, 2], [27, 0x100], [43, 0x100]])
    {
        assert.equal(query([0x40, limited, BUFFER, size, 0]), STATUS.SUCCESS, `class ${limited}`);
        assert.equal(query([0x44, limited, BUFFER, size, 0]), STATUS.ACCESS_DENIED);
    }
    assert.equal(query([0x40, 0x22, BUFFER, 2, 0]), STATUS.INFO_LENGTH_MISMATCH);
    assert.equal(query([0x40, 0x7777, BUFFER, 4, 0]), STATUS.INVALID_INFO_CLASS);
});

test('a handle that names no process is refused, after the class and its length', ()=>{
    const host = { ...fakeHost(), imagePath: ()=>({ win32: 'C:\\a.exe', native: 'a' }),
        debugState: ()=>({ debugged: false, object: null, inherit: true }),
        processOf: ()=>null, handleAccess: ()=>null,
        handleType: (/** @type {number} */ handle)=>(handle === 0x40 ? 'event' : null) };
    const query = createQueryFunctions(host).NtQueryInformationProcess.handler;
    for (const [handle, status] of [[0xdeadbeef, STATUS.INVALID_HANDLE],
        [0x40, STATUS.OBJECT_TYPE_MISMATCH]])
    {
        for (const [wanted, size] of [[0, 0x18], [7, 4], [18, 2], [27, 0x100], [37, 48]])
        {
            assert.equal(query([handle, wanted, BUFFER, size, 0]), status, `class ${wanted}`);
        }
        assert.equal(query([handle, 0, BUFFER, 4, 0]), STATUS.INFO_LENGTH_MISMATCH);
        assert.equal(query([handle, 0x7777, BUFFER, 4, 0]), STATUS.INVALID_INFO_CLASS);
    }
});

test('a handle opened by this process\'s own id is this process, not a child of the run', ()=>{
    /** @type {any[]} */
    const asked = [];
    const host = { ...fakeHost(), processId: 0x1234, processOf: ()=>({ id: 0x1234 }),
        askChild: ()=>assert.fail('asked itself across processes'),
        debugState: (/** @type {any} */ child)=>{
            asked.push(child);
            return { debugged: true, object: null, inherit: true };
        } };
    const query = createQueryFunctions(host).NtQueryInformationProcess.handler;
    assert.equal(query([0x40, 0, BUFFER, 0x18, 0]), STATUS.SUCCESS);
    assert.equal(host.view.getUint32(BUFFER + 4, true), PEB_AT, 'its own block');
    assert.equal(query([0x40, 7, BUFFER, 4, 0]), STATUS.SUCCESS);
    assert.deepEqual(asked, [null], 'its own debugger');
});

test('ProcessPriorityClass is normal, in the background, at its two bytes alone', ()=>{
    const host = fakeHost();
    const query = createQueryFunctions(host).NtQueryInformationProcess.handler;
    host.bytes.fill(0xcc, BUFFER, BUFFER + 3);
    assert.equal(query([SELF, 18, BUFFER, 3, 0]), STATUS.INFO_LENGTH_MISMATCH);
    assert.equal(query([SELF, 18, BUFFER, 2, RETURN_LENGTH]), STATUS.SUCCESS);
    assert.deepEqual([...host.bytes.subarray(BUFFER, BUFFER + 3)], [0, 2, 0xcc]);
    assert.equal(host.view.getUint32(RETURN_LENGTH, true), 2);
});

test('the length a class needs is reported even when the buffer is too small', ()=>{
    // This is the two-call protocol every caller of these uses: ask with nothing,
    // allocate what it was told, ask again. Withholding the length on the failing
    // call leaves the caller with no way to make the second one succeed.
    const host = fakeHost();
    const fns = createQueryFunctions(host);

    assert.equal(fns.NtQuerySystemInformation.handler([0, BUFFER, 4, RETURN_LENGTH]),
        STATUS.INFO_LENGTH_MISMATCH);
    assert.equal(host.view.getUint32(RETURN_LENGTH, true), 0x2c);
});

test('the memory reported is the memory the process actually has', ()=>{
    // A program sizes a cache from this figure, and one told about memory that is
    // not there allocates until it fails.
    const host = fakeHost({ arenaSize: 32 * PAGE_SIZE });
    const fns = createQueryFunctions(host);

    assert.equal(fns.NtQuerySystemInformation.handler([0, BUFFER, 0x2c, RETURN_LENGTH]),
        STATUS.SUCCESS);
    assert.equal(host.view.getUint32(BUFFER + 0x04, true), 156250,
        'the clock tick NtQueryTimerResolution answers as the coarsest');
    assert.equal(host.view.getUint32(BUFFER + 0x08, true), PAGE_SIZE, 'page size');
    assert.equal(host.view.getUint32(BUFFER + 0x0c, true), 32, 'physical pages');
    assert.equal(host.view.getUint32(BUFFER + 0x18, true), 0x10000, 'granularity');
    assert.equal(host.bytes[BUFFER + 0x28], 1, 'one processor');
});

test('the machine\'s processors are counted and masked, whatever the process is narrowed to',
    ()=>{
        // SystemBasicInformation is what GetProcessAffinityMask's system mask
        // and GetSystemInfo are made of; ProcessBasicInformation's mask is the
        // process's (Wine's ntdll test_affinity).
        const processors = testProcessors({ processors: ()=>4 });
        const host = { ...fakeHost(), processors };
        const fns = createQueryFunctions(host);
        processors.setProcessMask(6);

        assert.equal(fns.NtQuerySystemInformation.handler([0, BUFFER, 0x2c, 0]), STATUS.SUCCESS);
        assert.equal(host.view.getUint32(BUFFER + 0x24, true), 0xf, 'ActiveProcessorsAffinityMask');
        assert.equal(host.bytes[BUFFER + 0x28], 4, 'NumberOfProcessors');
        assert.equal(fns.NtQueryInformationProcess.handler([SELF, 0, BUFFER, 0x18, 0]),
            STATUS.SUCCESS);
        assert.equal(host.view.getUint32(BUFFER + 0x08, true), 6, 'AffinityMask');

        const alone = fakeHost();
        createQueryFunctions(alone).NtQueryInformationProcess.handler([SELF, 0, BUFFER, 0x18, 0]);
        assert.equal(alone.view.getUint32(BUFFER + 0x08, true), 1, 'one processor, by default');
    });

test('PROCESS_BASIC_INFORMATION in a 64-bit process has its pointers whole, 48 bytes', ()=>{
    // ExitStatus, then PebBaseAddress, AffinityMask, BasePriority, UniqueProcessId and
    // InheritedFromUniqueProcessId at 8, 16, 24, 32 and 40.
    const base = fakeHost({ blocks: false });
    const host = { ...base, guest: guestOver(base.bytes, 8), pointerSize: 8, processId: 0x1234,
        processBlock: ()=>0x2000 };
    const fns = createQueryFunctions(host);
    assert.equal(fns.NtQueryInformationProcess.handler([SELF, 0, BUFFER, 0x18, RETURN_LENGTH]),
        STATUS.INFO_LENGTH_MISMATCH, 'the 32-bit size is short');
    assert.equal(host.view.getUint32(RETURN_LENGTH, true), 48);
    host.bytes.fill(0xcc, BUFFER, BUFFER + 48);
    assert.equal(fns.NtQueryInformationProcess.handler([SELF, 0, BUFFER, 48, 0]), STATUS.SUCCESS);
    assert.deepEqual([0, 8, 16, 24, 32, 40].map(at=>host.view.getBigUint64(BUFFER + at, true)),
        [BigInt(STATUS.PENDING), 0x2000n, 1n, 8n, 0x1234n, 0n]);
});

test('the process reports the block a program would have found itself', ()=>{
    // The address of the process block is the only thing most callers of this
    // want, and they compare it against the one FS already gave them.
    const host = fakeHost();
    const fns = createQueryFunctions(host);

    assert.equal(fns.NtQueryInformationProcess.handler([SELF, 0, BUFFER, 0x18, RETURN_LENGTH]),
        STATUS.SUCCESS);
    assert.equal(host.view.getUint32(BUFFER + 0x04, true), PEB_AT, 'PebBaseAddress');
    assert.equal(host.view.getUint32(BUFFER + 0x10, true), 0x1234, 'UniqueProcessId');
    assert.equal(host.view.getUint32(BUFFER + 0x00, true), STATUS.PENDING,
        'a running process has no exit status yet');
    assert.equal(host.view.getUint32(RETURN_LENGTH, true), 0x18);
    assert.equal(host.view.getUint32(BUFFER + 0x14, true), 0, 'nothing started it');

    const child = { ...fakeHost(), processes: ()=>[
        { id: 0x1234, parent: 0x2a4, path: 'C:\\child.exe', threads: [0x1238] }] };
    createQueryFunctions(child).NtQueryInformationProcess.handler([SELF, 0, BUFFER, 0x18, 0]);
    assert.equal(child.view.getUint32(BUFFER + 0x14, true), 0x2a4,
        'InheritedFromUniqueProcessId: the process that started it');

    // Asked between its threads' turns - a parent's call made in it, a
    // suspended child's first thread never having run - the process still
    // knows its block and its id.
    const between = { ...fakeHost(), teb: ()=>0, processBlock: ()=>PEB_AT, processId: 0x1234 };
    createQueryFunctions(between).NtQueryInformationProcess.handler([SELF, 0, BUFFER, 0x18, 0]);
    assert.equal(between.view.getUint32(BUFFER + 0x04, true), PEB_AT, 'PebBaseAddress');
    assert.equal(between.view.getUint32(BUFFER + 0x10, true), 0x1234, 'UniqueProcessId');
});

test('ProcessImageInformation is the program image\'s SECTION_IMAGE_INFORMATION', ()=>{
    const file = buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] }, code: ()=>[0x90] });
    const laid = mapImage(file, undefined, { wide: true });
    const image = { ...laid.image, imageBase: 0x1_40000000, stackReserve: 0x2_00010000 };
    const source = { headers: file, size: file.length, image,
        read: (/** @type {number} */ at, /** @type {number} */ size)=>
            laid.bytes.subarray(at, at + size) };
    for (const width of /** @type {const} */ ([4, 8]))
    {
        const host = fakeHost();
        const guest = guestOver(host.bytes, width);
        guest.setBytes = ()=>assert.fail('staged image information');
        const query = createQueryFunctions({ ...host, guest, pointerSize: width,
            imageInformation: ()=>source }).NtQueryInformationProcess.handler;
        const size = width === 4 ? 48 : 64;
        host.bytes.fill(0xcc, BUFFER, BUFFER + 65);
        host.bytes.fill(0xcc, RETURN_LENGTH, RETURN_LENGTH + 8);
        assert.equal(query([SELF, 37, BUFFER, size - 1, RETURN_LENGTH]),
            STATUS.INFO_LENGTH_MISMATCH);
        assert.equal(query([SELF, 37, 0, size, RETURN_LENGTH]), STATUS.ACCESS_VIOLATION);
        guest.assertRange = (at, length)=>{
            if (at === RETURN_LENGTH && length === 4)
            {
                throw new Error('length unavailable');
            }
        };
        assert.throws(()=>query([SELF, 37, BUFFER, size, RETURN_LENGTH]), /length unavailable/);
        guest.assertRange = undefined;
        assert.ok(host.bytes.subarray(BUFFER, BUFFER + 65).every(byte=>byte === 0xcc));
        assert.equal(query([SELF, 37, BUFFER, size, RETURN_LENGTH]), STATUS.SUCCESS);
        const entry = image.imageBase + image.entryPointRva;
        assert.equal(guest.ptr(BUFFER), width === 4 ? entry >>> 0 : entry);
        assert.equal(guest.ptr(BUFFER + width * 2), width === 4 ? 0x10000 : image.stackReserve);
        assert.equal(guest.u32(BUFFER + size - 8), file.length);
        assert.equal(guest.u8(BUFFER + size), 0xcc);
        assert.equal(guest.u32(RETURN_LENGTH), size);
        assert.equal(guest.u8(RETURN_LENGTH + 4), 0xcc);
    }
    assert.equal(createQueryFunctions(fakeHost()).NtQueryInformationProcess.handler(
        [SELF, 37, BUFFER, 48, 0]), STATUS.INVALID_INFO_CLASS, 'no image placed, unknown');
});

test('there is no debugger, and the answer says so rather than declining', ()=>{
    // This is asked by code that means to behave differently under a debugger. A
    // refusal reads as "something is hiding"; zero is simply the truth here.
    const host = fakeHost();
    const fns = createQueryFunctions(host);
    host.view.setUint32(BUFFER, 0xdeadbeef, true);

    assert.equal(fns.NtQueryInformationProcess.handler([SELF, 7, BUFFER, 4, RETURN_LENGTH]),
        STATUS.SUCCESS);
    assert.equal(host.view.getUint32(BUFFER, true), 0);
});

test('the debug classes answer what the debugger records, this process\'s and a child\'s', ()=>{
    // Wine's ntdll info.c test_query_process_debug_port, _object_handle and
    // _flags: a debuggee's port is -1 and its debug object is opened for the
    // asker; ProcessDebugFlags is clear for DEBUG_ONLY_THIS_PROCESS or an
    // attach, and stays clear after a detach.
    const PORT = 7;
    const OBJECT = 30;
    const FLAGS = 31;
    const object = { killOnClose: true };
    const child = { id: 0x2000, debugged: { object }, noDebugInherit: true };
    /** @type {any[]} */
    const opened = [];
    const host = {
        ...fakeHost(),
        debugState: (/** @type {any} */ asked)=>(asked
            ? { debugged: Boolean(asked.debugged), object: asked.debugged?.object ?? null,
                inherit: !asked.noDebugInherit }
            : { debugged: false, object: null, inherit: true }),
        openDebugObject: (/** @type {any} */ made)=>{
            opened.push(made);
            return 0x44;
        },
        processOf: (/** @type {number} */ handle)=>(handle === 0x40 ? child : null),
    };
    const fns = createQueryFunctions(host);
    /** @param {number} handle @param {number} infoClass @param {number} [length] */
    const ask = (handle, infoClass, length = 4)=>{
        host.view.setUint32(BUFFER, 0xdeadbeef, true);
        host.view.setUint32(RETURN_LENGTH, 0xdeadbeef, true);
        const status = Number(fns.NtQueryInformationProcess.handler([handle, infoClass, BUFFER,
            length, RETURN_LENGTH])) >>> 0;
        return [status, host.view.getUint32(BUFFER, true),
            host.view.getUint32(RETURN_LENGTH, true)];
    };

    assert.deepEqual(ask(SELF, PORT), [STATUS.SUCCESS, 0, 4], 'no debugger: no port');
    assert.deepEqual(ask(SELF, OBJECT), [0xc0000353, 0, 4]);
    assert.deepEqual(ask(SELF, FLAGS), [STATUS.SUCCESS, 1, 4]);
    assert.deepEqual(ask(0x40, PORT), [STATUS.SUCCESS, 0xffffffff, 4], 'a debuggee\'s');
    assert.deepEqual(ask(0x40, OBJECT), [STATUS.SUCCESS, 0x44, 4]);
    assert.deepEqual(opened, [object], 'its debug object, opened here');
    assert.deepEqual(ask(0x40, FLAGS), [STATUS.SUCCESS, 0, 4]);
    child.debugged = /** @type {any} */ (null);
    assert.deepEqual(ask(0x40, FLAGS), [STATUS.SUCCESS, 0, 4], 'a detach leaves it set');
    assert.deepEqual(ask(0x40, PORT), [STATUS.SUCCESS, 0, 4]);

    // The probe comes first, the length after, and neither writes anything.
    assert.deepEqual(ask(SELF, OBJECT, 5), [STATUS.INFO_LENGTH_MISMATCH, 0xdeadbeef, 0xdeadbeef]);
    /** @param {number[]} args */
    const status = args=>Number(fns.NtQueryInformationProcess.handler(args)) >>> 0;
    assert.equal(status([SELF, OBJECT, BUFFER + 1, 1, 0]), STATUS.DATATYPE_MISALIGNMENT);
    assert.equal(status([0, FLAGS, 0, 0, 0]), STATUS.INFO_LENGTH_MISMATCH,
        'no handle: the length first');
    assert.equal(status([0, FLAGS, 0, 4, 0]),
        STATUS.INVALID_HANDLE);
});

test('argument sizes match what the guest compiled against', ()=>{
    const fns = createQueryFunctions(fakeHost());

    assert.equal(argBytesOf(fns.RtlGetVersion), 4);
    assert.equal(argBytesOf(fns.NtQuerySystemInformation), 16);
    assert.equal(argBytesOf(fns.NtQueryInformationProcess), 20);
});

test('RtlVerifyVersionInfo compares against the version the process block holds', ()=>{
    // The truth, as RtlGetVersion answers it: Windows 10 tells a program with
    // no manifest 6.2 through kernel32, and ntdll still says 10.0.
    const version = WINDOWS_VERSIONS.win10;
    const bytes = new Uint8Array(0x10000);
    const view = new DataView(bytes.buffer);
    let next = 0x4000;
    const blocks = createProcessBlocks({
        allocate: size=>{
            const at = next;
            next += size + 15 & ~15;
            return at;
        },
        guest: guestOver(bytes),
        processId: 0x1234,
        version,
        imageBase: 0x400000,
    });
    const { teb } = blocks.createThreadBlock({ id: 1, stackBase: 0x3000, stackLimit: 0x2000 });
    const fns = createQueryFunctions({
        processors: testProcessors(),
        guest: guestOver(bytes),
        teb: ()=>teb,
        arena: { base: 0x400000, size: 0x100000 },
        version,
    });
    const types = VER.MAJORVERSION | VER.MINORVERSION | VER.SERVICEPACKMAJOR;
    const atLeast = [VER.MAJORVERSION, VER.MINORVERSION, VER.SERVICEPACKMAJOR]
        .reduce((mask, type)=>setCondition(mask, type, 3), 0n);
    /** @param {number} major @param {number} minor @param {number} [typeMask] */
    const ask = (major, minor, typeMask = types)=>{
        bytes.fill(0, BUFFER, BUFFER + OSVERSIONINFOEXW_SIZE);
        view.setUint32(BUFFER, OSVERSIONINFOEXW_SIZE, true);
        view.setUint32(BUFFER + 4, major, true);
        view.setUint32(BUFFER + 8, minor, true);
        return fns.RtlVerifyVersionInfo.handler([BUFFER, typeMask,
            Number(atLeast & 0xffffffffn), Number(atLeast >> 32n)]) >>> 0;
    };

    assert.equal(ask(10, 0), STATUS.SUCCESS, 'Windows 10 is at least 10.0');
    assert.equal(ask(6, 3), STATUS.SUCCESS);
    assert.equal(ask(10, 1), STATUS.REVISION_MISMATCH);
    assert.equal(ask(10, 0, 0), STATUS.INVALID_PARAMETER, 'a request that names nothing');
    assert.equal(argBytesOf(fns.RtlVerifyVersionInfo), 16);
});

test('NtQueryObject lists the object types whatever handle is given', ()=>{
    // Wine's test_query_object_types: asked with NULL, the size first, then
    // the list; each name follows its entry, and the next entry starts past
    // the name rounded to a pointer. A protection walks it for DebugObject.
    const host = fakeHost({ blocks: false });
    const fns = createQueryFunctions(host);

    assert.equal(fns.NtQueryObject.handler([0, 3, BUFFER, 4, RETURN_LENGTH]),
        STATUS.INFO_LENGTH_MISMATCH);
    const needed = host.view.getUint32(RETURN_LENGTH, true);
    assert.ok(needed > 4 && BUFFER + needed <= host.bytes.length, `size ${needed}`);

    assert.equal(fns.NtQueryObject.handler([0, 3, BUFFER, needed, RETURN_LENGTH]),
        STATUS.SUCCESS);
    const count = host.view.getUint32(BUFFER, true);
    /** @type {string[]} */
    const names = [];
    let entry = BUFFER + 4;
    for (let i = 0; i < count; i++)
    {
        const length = host.view.getUint16(entry, true);
        const maximum = host.view.getUint16(entry + 2, true);
        const text = host.view.getUint32(entry + 4, true);
        assert.equal(text, entry + 0x60, 'the name follows its entry');
        assert.equal(maximum, length + 2, 'and is terminated');
        assert.equal(host.bytes[entry + 0x52], i + 2, 'types are numbered from two');
        names.push(String.fromCharCode(...new Uint16Array(
            host.bytes.slice(text, text + length).buffer)));
        assert.equal(host.view.getUint32(entry + 8, true), 0, 'no objects counted');
        entry = text + ((maximum + 3) & ~3);
    }
    assert.equal(entry, BUFFER + needed, 'the entries fill the size told');
    assert.ok(names.includes('DebugObject') && names.includes('File'), names.join());
});

test('NtQueryObject answers the basic class for a handle that names something', ()=>{
    /** @type {string[]} */
    const said = [];
    const host = fakeHost();
    const fns = createQueryFunctions({
        ...host,
        handleType: handle=>(handle === 0x44 || handle === 0x4c ? 'event' : null),
        // 0x4c was opened for SYNCHRONIZE | EVENT_MODIFY_STATE; 0x44 with every right.
        handleAccess: handle=>(handle === 0x4c ? 0x00100002 : null),
        divergence: (api, detail)=>said.push(`${api}: ${detail}`),
    });
    assert.equal(argBytesOf(fns.NtQueryObject), 20);

    assert.equal(fns.NtQueryObject.handler([0x44, 0, BUFFER, 0x38, RETURN_LENGTH]),
        STATUS.SUCCESS);
    assert.equal(host.view.getUint32(RETURN_LENGTH, true), 0x38);
    assert.equal(host.view.getUint32(BUFFER + 4, true), 0x001f0003, 'EVENT_ALL_ACCESS');
    assert.equal(host.view.getUint32(BUFFER + 8, true), 1, 'one handle');
    assert.ok(said.some(line=>line.startsWith('NtQueryObject: handle and reference counts')),
        'the untracked counts are reported');
    assert.equal(fns.NtQueryObject.handler([0x4c, 0, BUFFER, 0x38, 0]), STATUS.SUCCESS);
    assert.equal(host.view.getUint32(BUFFER + 4, true), 0x00100002,
        'the rights the handle was granted');

    assert.equal(fns.NtQueryObject.handler([0xffffffff, 0, BUFFER, 0x38, 0]), STATUS.SUCCESS,
        'the current-process pseudo-handle names something without a table entry');
    assert.equal(fns.NtQueryObject.handler([0x44, 0, BUFFER, 0x37, RETURN_LENGTH]),
        STATUS.INFO_LENGTH_MISMATCH);
    assert.equal(host.view.getUint32(RETURN_LENGTH, true), 0x38, 'the size needed is still told');
    assert.equal(fns.NtQueryObject.handler([0x48, 0, BUFFER, 0x38, 0]), STATUS.INVALID_HANDLE);
    assert.equal(fns.NtQueryObject.handler([0x44, 4, BUFFER, 0x100, 0]),
        STATUS.INVALID_INFO_CLASS);
    assert.ok(said.some(line=>line.includes('class 4')), 'a refused class is reported');
});

test('NtQueryObject names the type of the object a handle names (test_shared_resource,'
    + ' d3d11.c: DxgkSharedResource)', ()=>{
    /** @type {string[]} */
    const said = [];
    const host = fakeHost();
    /** @type {Record<number, string>} */
    const kinds = { 0x44: 'event', 0x48: 'dxgk-shared-resource', 0x4c: 'find', 0x50: 'mutex' };
    const fns = createQueryFunctions({
        ...host,
        handleType: handle=>kinds[handle] ?? null,
        divergence: (api, detail)=>said.push(`${api}: ${detail}`),
    });
    /** @param {number} handle */
    const typeOf = handle=>{
        const status = fns.NtQueryObject.handler([handle, 2, BUFFER, 0x100, RETURN_LENGTH]);
        if (status !== STATUS.SUCCESS)
        {
            return status;
        }
        const length = host.view.getUint16(BUFFER, true);
        const text = host.view.getUint32(BUFFER + 4, true);
        assert.equal(text, BUFFER + 0x60, 'the name follows the structure');
        assert.equal(host.view.getUint32(RETURN_LENGTH, true), 0x60 + length + 2);
        return String.fromCharCode(...new Uint16Array(
            host.bytes.slice(text, text + length).buffer));
    };
    assert.equal(typeOf(0x44), 'Event');
    assert.equal(typeOf(0x48), 'DxgkSharedResource');
    assert.equal(typeOf(0x50), 'Mutant');
    assert.equal(typeOf(0xffffffff), 'Process', 'the current process');
    assert.equal(typeOf(0x4c), STATUS.INVALID_HANDLE, 'a find handle is no kernel object');
    assert.ok(said.some(line=>line.includes('find handle')), said.join());
    assert.equal(typeOf(0x54), STATUS.INVALID_HANDLE, 'a handle that names nothing');
    assert.equal(fns.NtQueryObject.handler([0x44, 2, BUFFER, 0x60, RETURN_LENGTH]),
        STATUS.INFO_LENGTH_MISMATCH, 'no room for the name');
    assert.equal(host.view.getUint32(RETURN_LENGTH, true), 0x60 + 12, 'the size needed told');
});

test('a thread is not opened by id, and says so', ()=>{
    /** @type {string[]} */
    const said = [];
    const fns = /** @type {Record<string, any>} */ (createQueryFunctions({ ...fakeHost(),
        divergence: api=>said.push(api) }));
    assert.equal(argBytesOf(fns.NtOpenThread), 16);
    assert.equal(fns.NtOpenThread.handler([0, 0, 0, 0]), STATUS.NOT_IMPLEMENTED);
    assert.deepEqual(said, ['NtOpenThread']);
});

test('SystemProcessInformation writes the exact range including idle, names and padding', ()=>{
    const host = fakeHost();
    const processes = [{ id: 0x1000, parent: 0, path: 'C:\\Games\\игра.exe',
        threads: [0x1004, 0x1008] },
    { id: 0x2010, parent: 0x1000, path: 'child.exe', threads: [] }];
    const fns = createQueryFunctions({ ...host, processes: ()=>processes });
    /** @param {number} address @param {number} size */
    const ask = (address, size)=>fns.NtQuerySystemInformation.handler(
        [5, address, size, RETURN_LENGTH]);
    const { view, bytes } = host;
    bytes.fill(0xa5, BUFFER, TEB_AT);
    assert.equal(ask(BUFFER, 8), STATUS.INFO_LENGTH_MISMATCH);
    const needed = view.getUint32(RETURN_LENGTH, true);
    assert.equal(needed, 0x100 + 0x150 + 0xd0);
    assert.equal(bytes[BUFFER], 0xa5);
    assert.equal(ask(0, needed), STATUS.INFO_LENGTH_MISMATCH);
    assert.equal(ask(BUFFER, needed - 1), STATUS.INFO_LENGTH_MISMATCH);
    assert.equal(bytes[BUFFER + needed - 1], 0xa5);
    host.guest.setBytes = ()=>assert.fail('an intermediate process chain was copied');
    assert.equal(ask(BUFFER, needed), STATUS.SUCCESS);
    const first = BUFFER + view.getUint32(BUFFER, true);
    assert.equal(first, BUFFER + 0x100);
    assert.equal(view.getUint32(BUFFER + 0x44, true), 0);
    assert.equal(view.getUint32(BUFFER + 0x3c, true), 0);
    assert.equal(view.getUint32(first + 4, true), 2);
    assert.equal(view.getUint32(first + 0x44, true), 0x1000);
    assert.equal(view.getUint32(first + 0xb8 + 0x40 + 0x24, true), 0x1008);
    assert.equal(view.getUint32(first + 0xb8 + 0x20, true), 0x1000);
    const name = view.getUint32(first + 0x3c, true);
    const length = view.getUint16(first + 0x38, true);
    assert.equal(view.getUint16(first + 0x3a, true), length + 2);
    assert.equal(String.fromCharCode(...new Uint16Array(bytes.buffer, name, length / 2)),
        'игра.exe');
    assert.equal(view.getUint16(name + length, true), 0);
    const last = first + view.getUint32(first, true);
    assert.equal(view.getUint32(last, true), 0);
    assert.equal(view.getUint32(last + 4, true), 0);
    assert.equal(view.getUint32(last + 0x48, true), 0x1000);
    assert.equal(bytes[BUFFER + needed - 1], 0);
    assert.equal(bytes[BUFFER + needed], 0xa5);
});

test('the system file cache is sized by a well-formed request, and nothing else is set', ()=>{
    // SystemFileCacheInformation (21) with its 36-byte structure is what a program
    // lifting the cache's bounds sends; there is no cache here to bound.
    const host = fakeHost();
    const fns = createQueryFunctions(host);
    assert.equal(argBytesOf(fns.NtSetSystemInformation), 12);
    assert.equal(fns.NtSetSystemInformation.handler([21, BUFFER, 36]), STATUS.SUCCESS);
    assert.equal(fns.NtSetSystemInformation.handler([21, BUFFER, 32]),
        STATUS.INFO_LENGTH_MISMATCH);
    assert.equal(fns.NtSetSystemInformation.handler([21, 0, 36]), STATUS.ACCESS_VIOLATION);
    assert.equal(fns.NtSetSystemInformation.handler([0, BUFFER, 0x2c]),
        STATUS.INVALID_INFO_CLASS);
});

test('a child\'s handle is answered by the child about itself, or from its record once gone',
    async()=>{
        // Wine's kernel32 process.c reads a child's PROCESS_BASIC_INFORMATION
        // through its handle: its own id, its parent, its block, and its exit
        // status once it has ended.
        const host = /** @type {any} */ (fakeHost());
        /** @type {any[]} */
        const asked = [];
        const answer = new Uint8Array(0x18);
        new DataView(answer.buffer).setUint32(0x04, 0x7ffd0000, true);
        new DataView(answer.buffer).setUint32(0x10, 0x2000, true);
        const child = { id: 0x2000, parentId: 0x1234, exitCode: 259 };
        host.processOf = (/** @type {number} */ handle)=>(handle === 0x40 ? child : null);
        host.askChild = (/** @type {any} */ record, /** @type {any} */ call)=>{
            asked.push([record, call]);
            return Promise.resolve({ result: 0, error: null,
                outs: [null, null, answer, null, new Uint8Array([0x18, 0, 0, 0])] });
        };
        const fns = createQueryFunctions(host);

        assert.equal(await fns.NtQueryInformationProcess.handler(
            [0x40, 0, BUFFER, 0x18, RETURN_LENGTH]), STATUS.SUCCESS);
        assert.deepEqual(asked, [[child, { call: 'NtQueryInformationProcess',
            args: [0xffffffff, 0, { out: 0x18 }, 0x18, { out: 4 }] }]]);
        assert.equal(host.view.getUint32(BUFFER + 0x04, true), 0x7ffd0000, 'the child\'s block');
        assert.equal(host.view.getUint32(BUFFER + 0x10, true), 0x2000);
        assert.equal(host.view.getUint32(RETURN_LENGTH, true), 0x18);

        // Ended: its record says what is left of it.
        Object.assign(child, { completed: true, exitCode: 7 });
        host.bytes.fill(0xcc, BUFFER, BUFFER + 0x18);
        assert.equal(fns.NtQueryInformationProcess.handler([0x40, 0, BUFFER, 0x18, 0]),
            STATUS.SUCCESS);
        assert.deepEqual([0, 4, 0x10, 0x14].map(at=>host.view.getUint32(BUFFER + at, true)),
            [7, 0, 0x2000, 0x1234], 'its code, no block, its id and its parent');
        assert.equal(fns.NtQueryInformationProcess.handler([0x40, 7, BUFFER, 4, 0]),
            STATUS.INVALID_INFO_CLASS, 'and no debug port');

        // Its name and priority class stay; its image went with its memory
        // (Wine's process.c test_dead_process).
        Object.assign(child, { imagePath: 'C:\\App\\child.exe' });
        host.imagePath = (/** @type {any} */ of)=>({ win32: of.imagePath,
            native: `\\Device\\HarddiskVolume1${of.imagePath.slice(2)}` });
        const named = createQueryFunctions(host).NtQueryInformationProcess.handler;
        for (const [wanted, name] of /** @type {[number, string][]} */ ([
            [27, '\\Device\\HarddiskVolume1\\App\\child.exe'], [43, 'C:\\App\\child.exe']]))
        {
            assert.equal(named([0x40, wanted, BUFFER, 0x100, 0]), STATUS.SUCCESS);
            assert.equal(String.fromCharCode(...new Uint16Array(host.bytes.slice(BUFFER + 8,
                BUFFER + 8 + host.view.getUint16(BUFFER, true)).buffer)), name);
        }
        assert.equal(named([0x40, 18, BUFFER, 2, 0]), STATUS.SUCCESS);
        assert.deepEqual([...host.bytes.subarray(BUFFER, BUFFER + 2)], [0, 2], 'normal');
        host.bytes.fill(0xcc, BUFFER, BUFFER + 4);
        assert.equal(named([0x40, 37, BUFFER, 0x30, 0]), STATUS.PROCESS_IS_TERMINATING);
        assert.equal(host.view.getUint32(BUFFER, true), 0xcccccccc, 'nothing written');
        assert.equal(asked.length, 1);
    });

test('NtQueryObject names a file under its volume device, an unnamed object nothing', ()=>{
    const host = fakeHost();
    const fns = createQueryFunctions({ ...host,
        handleType: handle=>(handle === 0x44 ? 'file' : handle === 0x48 ? 'event' : null),
        objectName: handle=>(handle === 0x44 ? '\\Device\\HarddiskVolume1\\a.txt' : null),
    });
    const name = '\\Device\\HarddiskVolume1\\a.txt';
    const size = 8 + (name.length + 1) * 2;
    assert.equal(fns.NtQueryObject.handler([0x44, 1, BUFFER, 8, RETURN_LENGTH]),
        STATUS.INFO_LENGTH_MISMATCH);
    assert.equal(host.view.getUint32(RETURN_LENGTH, true), size, 'the room it takes');
    assert.equal(fns.NtQueryObject.handler([0x44, 1, BUFFER, size, RETURN_LENGTH]),
        STATUS.SUCCESS);
    assert.equal(host.view.getUint16(BUFFER, true), name.length * 2);
    assert.equal(host.view.getUint32(BUFFER + 4, true), BUFFER + 8, 'the name right after it');
    assert.equal(String.fromCharCode(...Array.from({ length: name.length },
        (_, at)=>host.view.getUint16(BUFFER + 8 + at * 2, true))), name);

    host.bytes.fill(0xcd, BUFFER, BUFFER + 8);
    assert.equal(fns.NtQueryObject.handler([0x48, 1, BUFFER, 64, RETURN_LENGTH]),
        STATUS.SUCCESS);
    assert.deepEqual([host.view.getUint32(BUFFER, true), host.view.getUint32(BUFFER + 4, true)],
        [0, 0], 'no name: an empty string, no buffer');
});

test('SystemHandleInformation lists the process\'s kernel objects and tells its length', ()=>{
    const host = fakeHost();
    const event = {};
    const handles = [
        { handle: 0x40, type: 'event', object: event, access: 0x1f0003 },
        { handle: 0x44, type: 'find', object: {}, access: null },
        { handle: 0x48, type: 'event', object: event, access: null },
        { handle: 0x4c, type: 'file', object: {}, access: 0x120089 },
    ];
    host.guest.setBytes = ()=>assert.fail('a second handle table was copied');
    const fns = createQueryFunctions({ ...host, processId: 0x1234,
        visitHandles: each=>{
            for (const { handle, type, object, access } of handles)
            {
                each(handle, type, object, access);
            }
        },
    });
    const query = (/** @type {number} */ infoClass, /** @type {number} */ length)=>
        fns.NtQuerySystemInformation.handler([infoClass, BUFFER, length, RETURN_LENGTH]);
    const { view } = host;

    // One entry's room is not three entries': the length is told, nothing written.
    view.setUint32(BUFFER, 0xdeadbeef, true);
    assert.equal(query(16, 20), STATUS.INFO_LENGTH_MISMATCH);
    assert.equal(view.getUint32(RETURN_LENGTH, true), 4 + 3 * 16, 'the find handle is no object');
    assert.equal(view.getUint32(BUFFER, true), 0xdeadbeef);

    assert.equal(query(16, 4 + 3 * 16), STATUS.SUCCESS);
    assert.equal(view.getUint32(BUFFER, true), 3, 'the count');
    const entry = (/** @type {number} */ index)=>BUFFER + 4 + index * 16;
    assert.equal(view.getUint32(entry(0), true), 0x1234, 'the owner');
    assert.equal(host.bytes[entry(0) + 4], 10, 'Event is the ninth type, numbered from two');
    assert.equal(view.getUint16(entry(0) + 6, true), 0x40, 'the handle');
    assert.equal(view.getUint32(entry(0) + 12, true), 0x1f0003, 'the access granted');
    assert.equal(view.getUint32(entry(1) + 12, true), 0x1f0003, 'all of it, none narrowed');
    assert.ok(view.getUint32(entry(0) + 8, true) >= 0x80000000, 'an address the system\'s');
    assert.equal(view.getUint32(entry(1) + 8, true), view.getUint32(entry(0) + 8, true),
        'two handles of one object name one address');
    assert.notEqual(view.getUint32(entry(2) + 8, true), view.getUint32(entry(0) + 8, true));
    assert.equal(host.bytes[entry(2) + 4], 29, 'File');
    const fileObject = view.getUint32(entry(2) + 8, true);

    // The extended table: two words, then 28-byte entries.
    assert.equal(query(64, 8), STATUS.INFO_LENGTH_MISMATCH);
    assert.equal(view.getUint32(RETURN_LENGTH, true), 8 + 3 * 28);
    host.bytes.fill(0xff, BUFFER, BUFFER + 8 + 3 * 28 + 1);
    assert.equal(query(64, 8 + 3 * 28), STATUS.SUCCESS);
    assert.equal(view.getUint32(BUFFER + 4, true), 0);
    assert.equal(host.bytes[BUFFER + 8 + 3 * 28], 0xff);
    assert.equal(view.getUint32(BUFFER, true), 3);
    const wide = (/** @type {number} */ index)=>BUFFER + 8 + index * 28;
    assert.equal(view.getUint32(wide(2), true), fileObject,
        'the object at the address the short table gave it');
    assert.equal(view.getUint32(wide(2) + 4, true), 0x1234);
    assert.equal(view.getUint32(wide(2) + 8, true), 0x4c);
    assert.equal(view.getUint32(wide(2) + 12, true), 0x120089);
    assert.equal(view.getUint16(wide(2) + 18, true), 29);
    for (let i = 0; i < 3; i++)
    {
        assert.equal(view.getUint16(wide(i) + 16, true), 0);
        assert.equal(view.getUint32(wide(i) + 20, true), 0);
        assert.equal(view.getUint32(wide(i) + 24, true), 0);
    }
});

test('NtQuerySystemInformation refuses a buffer off a ULONG\'s alignment, writing nothing', ()=>{
    const host = fakeHost();
    const fns = createQueryFunctions(host);
    host.view.setUint32(RETURN_LENGTH, 0xdeadbeef, true);
    assert.equal(fns.NtQuerySystemInformation.handler([0, BUFFER + 1, 44, RETURN_LENGTH]),
        STATUS.DATATYPE_MISALIGNMENT);
    assert.equal(host.view.getUint32(RETURN_LENGTH, true), 0xdeadbeef);
    assert.equal(fns.NtQuerySystemInformation.handler([0, BUFFER + 1, 0, RETURN_LENGTH]),
        STATUS.INFO_LENGTH_MISMATCH, 'no length, no buffer to probe');
});

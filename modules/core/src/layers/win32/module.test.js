/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the configured display reaches.
 *
 * The libraries that answer for a screen -- GetSystemMetrics in user32,
 * GetDeviceCaps in gdi32 -- each take one and each fall back to 640x480 when
 * they are not given one. Both fallbacks are correct and both were reached,
 * because nothing handed the module's own `screen` down to either: a caller
 * that configured a display got it in the drawing layer alone, and a program
 * asking the system how big the desktop is was told something the device it
 * then created did not match.
 *
 * These assert the wiring rather than the answer -- the answer already has
 * tests of its own next to each library -- so what they pin is that a screen
 * put into the module's configuration comes back out of both tables.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accessorsOver } from './common/guest.fixture.js';
import { trackedRun } from '../../system/byte-range.fixture.js';
import { createLoopbackAdapter } from './wsock32/loopback.js';
import { addressKey } from './wsock32/sockaddr.js';
import { createBrought } from './brought.fixture.js';
import { CLSID_FILTER_GRAPH, CLSID_SYSTEM_CLOCK, IID_IREFERENCE_CLOCK } from './quartz/interfaces.js';
import { win32Module } from './module.js';
import { roomy } from '../cache/testing.fixture.js';
import { memoryLayerAnswers } from './memory.fixture.js';
import { kernelLayerAnswers } from './kernel.fixture.js';
import { argBytesOf } from '../../system/signature.js';
import { testRun } from '../log/testing.fixture.js';
import { testDirectory } from './user32/directory.fixture.js';

/** SM_CXSCREEN and SM_CYSCREEN, the two a program sizes itself from. */
const SM_CXSCREEN = 0;
const SM_CYSCREEN = 1;

/** HORZRES, VERTRES and BITSPIXEL, as GetDeviceCaps indexes them. */
const HORZRES = 8;
const VERTRES = 10;
const BITSPIXEL = 12;

/** Deliberately none of the fallbacks, so a fallback cannot pass by accident. */
const SCREEN = { width: 1024, height: 768, bitsPerPixel: 16 };

/**
 * The least of a module graph this layer can be built over.
 *
 * Every entry is a thunk the tables close over rather than something they call
 * while being built, so answering nothing is enough for the two questions asked
 * here -- and an answer invented for one of them would be the test agreeing
 * with itself.
 *
 * @returns {import('../../system/contract.js').ScopedModuleHost}
 */
function stubHost(){
    // Handles that tell each other apart: a DC taken twice is two contexts, and
    // a table that hands out zero for both cannot show that.
    /** @type {Map<number, { type: string, object: any }>} */
    const opened = new Map();
    let nextHandle = 0x100;
    /** @type {Record<string, any>} */
    const apis = {
        memory: {
            ...memoryLayerAnswers,
            readBytes: ()=>new Uint8Array(0),
            writeBytes: ()=>{},
            scanCString: ()=>0,
            scanWideString: ()=>0,
            readU32: ()=>0,
        },
        kernel: {
            ...kernelLayerAnswers,
            handles: {
                /** @param {string} type @param {any} object */
                open: (type, object)=>{
                    const handle = nextHandle++;
                    opened.set(handle, { type, object });
                    return handle;
                },
                /** @param {number} handle */
                close: handle=>(opened.delete(handle) ? true : null),
                /** @param {number} handle */
                resolve: handle=>opened.get(handle)?.object ?? null,
                /** @param {number} handle */
                typeOf: handle=>opened.get(handle)?.type ?? null,
            },
            timeNow: ()=>0, clock: { virtualTime: ()=>0 },
            currentThread: ()=>null,
            exitThread: ()=>{},
            setEvent: ()=>{},
            onTimeout: ()=>{},
            // What win32 asks of the kernel for its stacks and its threads,
            // answering as a kernel with none to lend does.
            lendStacks: ()=>{},
            allocateStack: ()=>null,
            releaseStack: ()=>{},
            forsake: ()=>{},
            answeredElsewhere: ()=>{},
        },
        bridge: {
            callerThread: ()=>apis.kernel.currentThread(),
            placeCode: ()=>{},
            register: ()=>0,
            park: ()=>0,
            useHeap: ()=>{},
            placeLongCall: ()=>{},
            publishInterface: ()=>0,
            onGuestFault: ()=>{},
            callbackCaller: ()=>null,
        },
        filesystem: {
            drives: ()=>[],
            stat: ()=>null,
            redirect: ()=>{},
            volume: ()=>null,
        },
        cache: roomy.api,
    };
    return /** @type {any} */ ({
        /** @param {string} name */
        requireApi: (/** @type {string} */ name)=>apis[name],
        provide: ()=>{},
    });
}

test('a process without a filter graph never samples the film clock', async t=>{
    const api = await win32Module.create({ run: testRun }, stubHost());
    t.after(()=>win32Module.dispose());
    let samples = 0;
    const now = ()=>++samples + 0.125;
    api.videoTick?.(now());
    assert.equal(samples, 0);
    await api.com().bring(CLSID_FILTER_GRAPH);
    assert.equal(api.videoTick?.(now()), null, 'the graph has no frame to show');
    assert.equal(samples, 1);
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`Quartz catches up to timeGetTime inside a turn at ${bits} bits`, async t=>{
        const { host, view } = hostWithMemory();
        let now = 238.75;
        const kernel = { ...host.requireApi('kernel'), timeNow: ()=>now,
            clock: { virtualTime: ()=>238.75 } };
        const api = await win32Module.create({ run: testRun, bits }, { ...host,
            requireApi: (/** @type {string} */ name)=>(name === 'kernel'
                ? kernel : host.requireApi(name)) });
        t.after(()=>win32Module.dispose());
        await api.com().bring(CLSID_SYSTEM_CLOCK);
        const clock = api.com().create(CLSID_SYSTEM_CLOCK);
        assert.ok(clock);
        const get = clock.interfaceFor(IID_IREFERENCE_CLOCK)?.methods.find(
            (/** @type {any} */ method)=>method.name === 'GetTime');
        assert.ok(get);
        assert.equal(get.invoke(clock, [0x100]), 0);
        assert.equal(view.getBigInt64(0x100, true), 2380000n);
        now += 0.5;
        const hr = get.invoke(clock, [0x100]);
        assert.equal(view.getBigInt64(0x100, true), 2390000n);
        assert.equal(hr, 0);
        assert.equal(get.invoke(clock, [0x100]), 1);
        clock.release();
    });
}

test('the system libraries allocate from the same heap the guest can inspect and free', async()=>{
    const api = await createBrought({ arena: { base: 0x100000, size: 0x1000000 } }, stubHost());
    try
    {
        const dll = api.libraries()['KERNEL32.dll'];
        const heap = dll.GetProcessHeap.handler([]);
        const block = api.processHeapAllocate(79);
        assert.ok(block);
        assert.equal(dll.HeapSize.handler([heap, 0, block]), 79);
        assert.equal(dll.HeapFree.handler([heap, 0, block]), 1);
        assert.equal(api.processHeapAllocate(2 ** 32 + 79), 0);
    }
    finally
    {
        await win32Module.dispose();
    }
});

test('a configured screen reaches the libraries that answer for one', async()=>{
    const api = await createBrought({ screen: SCREEN }, stubHost());
    const user32 = api.libraries()['USER32.dll'];
    const gdi32 = api.libraries()['GDI32.dll'];

    assert.equal(user32.GetSystemMetrics.handler([SM_CXSCREEN]), SCREEN.width);
    assert.equal(user32.GetSystemMetrics.handler([SM_CYSCREEN]), SCREEN.height);

    // A display DC: GetDC(NULL) is the desktop, which is the surface these
    // metrics describe.
    const dc = gdi32.GetDC.handler([0]);
    assert.equal(gdi32.GetDeviceCaps.handler([dc, HORZRES]), SCREEN.width);
    assert.equal(gdi32.GetDeviceCaps.handler([dc, VERTRES]), SCREEN.height);
    assert.equal(gdi32.GetDeviceCaps.handler([dc, BITSPIXEL]), SCREEN.bitsPerPixel);

    await win32Module.dispose();
});

test('WINMM\'s ordinal 2 is PlaySoundA, as winmm.spec numbers it', async()=>{
    // Exported by number and without a name on Windows; a program importing it
    // that way bound to timeBeginPeriod, which pops four bytes rather than
    // twelve.
    const api = await createBrought({ screen: SCREEN }, stubHost());
    assert.equal(api.ordinals()['WINMM.dll'][2], 'PlaySoundA');
    assert.equal(argBytesOf(api.libraries()['WINMM.dll'].PlaySoundA), 12);
    await win32Module.dispose();
});

test('cabinet.dll\'s numbered exports are its FCI and FDI entries, every one of them served',
    async()=>{
        // A setup engine imports FDICreate, FDICopy and FDIDestroy as #20, #22
        // and #23 and nothing else; an unresolved number ends it before its UI.
        const api = await createBrought({ screen: SCREEN }, stubHost());
        const ordinals = api.ordinals()['CABINET.dll'];
        assert.deepEqual([20, 22, 23].map(number=>ordinals[number]),
            ['FDICreate', 'FDICopy', 'FDIDestroy']);
        const cabinet = api.libraries()['CABINET.dll'];
        assert.deepEqual(Object.values(ordinals).filter(name=>!cabinet[name]), []);
        await win32Module.dispose();
    });

test('dsetup is a library here, so an autorun that loads it by name finds DirectX', async()=>{
    // An autorun that cannot load it reads the installed DirectX as none and
    // refuses to install, whatever the registry says.
    const api = await createBrought({ screen: SCREEN }, stubHost());
    const dsetup = api.libraries()['DSETUP.dll'];
    assert.ok(dsetup, 'in the table of libraries the loader synthesises');
    assert.deepEqual(['DirectXSetupA', 'DirectXSetupGetVersion']
        .map(name=>argBytesOf(dsetup[name])), [12, 8]);
    await win32Module.dispose();
});

test('a DC taken through user32 is one GDI answers for', async()=>{
    // A program asks the display about itself through a context user32
    // hands out: GetDeviceCaps on what came back. Both libraries live in
    // this module, so user32 hands out GDI's context rather than a null one
    // whose caps read as zero.
    const api = await createBrought({ screen: SCREEN }, stubHost());
    const user32 = api.libraries()['USER32.dll'];
    const gdi32 = api.libraries()['GDI32.dll'];

    const dc = user32.GetDC.handler([0]);
    assert.notEqual(dc, 0, 'the screen has a device context');
    assert.equal(gdi32.GetDeviceCaps.handler([dc, BITSPIXEL]), SCREEN.bitsPerPixel);
    assert.equal(gdi32.GetDeviceCaps.handler([dc, HORZRES]), SCREEN.width);
    assert.equal(user32.ReleaseDC.handler([0, dc]), 1);
    assert.equal(user32.ReleaseDC.handler([0, dc]), 0, 'released once, gone');
    assert.equal(user32.GetDC.handler([0x40b4]), 0,
        'a handle that names no window has none (dce.c test_destroyed_window)');

    await win32Module.dispose();
});

test('unattended, a message box answers its default button', async()=>{
    /** @type {string[]} */
    const said = [];
    const api = await createBrought({
        unattended: true,
        divergence: (/** @type {string} */ name, /** @type {string} */ detail)=>
            said.push(`${name}: ${detail}`),
    }, stubHost());
    const user32 = api.libraries()['USER32.dll'];
    // MB_YESNO | MB_DEFBUTTON2: the second button, No.
    assert.equal(user32.MessageBoxA.handler([0, 0, 0, 0x4 | 0x100]), 7, 'IDNO');
    assert.equal(said.length, 1);
    assert.match(said[0], /^MessageBox: unattended: answered 7/);
    await win32Module.dispose();
});

test('unattended, a message box is put to the answerer, and its choice is the answer', async()=>{
    /** @type {any[]} */
    const asked = [];
    const api = await createBrought({
        unattended: true,
        answer: (/** @type {any} */ dialog)=>{
            asked.push(dialog);
            return 6;
        },
    }, stubHost());
    const user32 = api.libraries()['USER32.dll'];
    assert.equal(user32.MessageBoxA.handler([0, 0, 0, 0x4 | 0x100]), 6, 'IDYES, as chosen');
    assert.deepEqual(asked[0].buttons.map((/** @type {any} */ button)=>
        [button.id, button.default]), [[6, false], [7, true]]);
    assert.equal(asked[0].kind, 'messagebox');
    await win32Module.dispose();
});

test('no configured screen leaves both libraries on the same fallback', async()=>{
    const api = await createBrought({}, stubHost());
    const user32 = api.libraries()['USER32.dll'];
    const gdi32 = api.libraries()['GDI32.dll'];
    const dc = gdi32.GetDC.handler([0]);

    assert.equal(user32.GetSystemMetrics.handler([SM_CXSCREEN]), 640);
    assert.equal(gdi32.GetDeviceCaps.handler([dc, HORZRES]), 640);

    await win32Module.dispose();
});

test('the C runtime family is cdecl and every other library is stdcall', async()=>{
    // What a stub for an export nobody wrote has to know before it may
    // return: the C runtime's caller cleans up, a Win32 library's callee
    // does. The list is by name, because the question is asked about
    // libraries this build does not have as much as the ones it does.
    const api = await createBrought({}, stubHost());

    for (const library of ['msvcrt.dll', 'MSVCRT.dll', 'msvcr71.dll', 'msvcr80d.dll',
        'msvcp60.dll', 'crtdll.dll', 'ucrtbase.dll'])
    {
        assert.equal(api.libraryConvention(library), 'cdecl', library);
    }
    for (const library of ['KERNEL32.dll', 'USER32.dll', 'ntdll.dll', 'OLEACC.dll',
        'msvcrtd.dll.bak', 'game.dll'])
    {
        assert.equal(api.libraryConvention(library), 'stdcall', library);
    }

    await win32Module.dispose();
});

test('the runtime\'s _sleep is Sleep, wired to kernel32', async()=>{
    // The runtime exports _sleep only once its thread seam can sleep; left
    // unwired it is an import bound to the missing-import stub, and a loop
    // that sleeps between polls spins.
    const api = await createBrought({}, stubHost());
    const sleep = api.libraries()['msvcrt.dll']._sleep;
    assert.ok(sleep, 'exported');
    assert.equal(sleep.convention, 'cdecl');
    assert.equal(argBytesOf(sleep), 4);

    await win32Module.dispose();
});

test('the KnownDLLs are the ones Windows never searches beside the program', async()=>{
    // The set decides which of our tables a program's own file may replace.
    // The system libraries are in it; every library a title is likely to have
    // brought -- the D3DX runtimes, Direct3D, DirectInput, common controls,
    // version -- is not, so a file of that name beside the program wins.
    const api = await createBrought({}, stubHost());
    const known = new Set(api.knownDlls()
        .map((/** @type {string} */ name)=>name.toLowerCase()));

    for (const library of ['KERNEL32.dll', 'USER32.dll', 'GDI32.dll', 'ADVAPI32.dll',
        'ole32.dll', 'OLEAUT32.dll', 'SHELL32.dll', 'COMDLG32.dll', 'RPCRT4.dll',
        'WS2_32.dll', 'SHLWAPI.dll', 'msvcrt.dll'])
    {
        assert.ok(known.has(library.toLowerCase()), library);
    }
    for (const library of ['d3dx9_26.dll', 'D3D9.dll', 'DDRAW.dll', 'DINPUT8.dll',
        'COMCTL32.dll', 'VERSION.dll', 'WINMM.dll', 'WSOCK32.dll'])
    {
        assert.ok(!known.has(library.toLowerCase()), library);
    }

    await win32Module.dispose();
});

test('DirectX\'s setup library is answered here even where the program brought its own', async()=>{
    // A disc's dsetup.dll installs XP's DirectX over the system's and asks for
    // a restart a game's installer stops at; the table answers it is in place.
    const api = await createBrought({}, stubHost());
    assert.deepEqual(api.runtimes(),
        ['DSETUP.dll', 'MSVCR80.dll', 'libcef.dll', 'steamclient.dll']);
    assert.ok('DSETUP.dll' in api.libraries(), 'with a table');
    // The Visual C++ 2005 runtime likewise: a program built with it reads
    // _acmdln through its import first thing, and a stub there is a pointer
    // to nothing.
    const vc8 = api.libraries()['MSVCR80.dll'];
    assert.ok(vc8._acmdln?.data, '_acmdln a variable, as msvcrt\'s');
    for (const name of ['_except_handler4_common', '_encode_pointer', '_decode_pointer',
        '_configthreadlocale', '_invoke_watson', '_crt_debugger_hook', '_controlfp_s',
        '_set_purecall_handler', '_vscprintf', '_vswprintf_c_l', '__getmainargs'])
    {
        assert.ok(vc8[name], name);
    }
    assert.equal(vc8._encode_pointer.handler([0x1234]), 0x1234);
    assert.equal(vc8._configthreadlocale.handler([1]), 2, 'per-thread locales start off');
    assert.equal(vc8._configthreadlocale.handler([0]), 1, 'and are on once asked');

    await win32Module.dispose();
});

test('the D3DX helpers and the VC runtimes are redistributables, Windows\' own are not', async()=>{
    // A bottle carries what an installation put in system32 except the
    // libraries the engine synthesises as Windows' own; these are the ones a
    // setup installs, whose table is only the fallback.
    const api = await createBrought({}, stubHost());
    const redistributable = api.redistributables();
    assert.equal(redistributable.length, 41);
    assert.deepEqual(redistributable.filter((/** @type {string} */ name)=>/^msvc/i.test(name)),
        ['MSVCR71.dll', 'MSVCP71.dll', 'MSVCP80.dll', 'MSVCR90.dll', 'MSVCP90.dll',
            'MSVCR120.dll', 'MSVCP120.dll', 'MSVCP140.dll'],
        'not MSVCR80, which is always the engine\'s');
    assert.ok(redistributable.includes('d3dx9_24.dll') && redistributable.includes('d3dx9_43.dll'));
    assert.ok(redistributable.includes('d3dx10_33.dll')
        && redistributable.includes('d3dx10_43.dll'));
    assert.ok(redistributable.includes('d3dx11_42.dll')
        && redistributable.includes('d3dx11_43.dll'));
    for (const name of redistributable)
    {
        assert.ok(name in api.libraries(), `${name} has a table`);
    }
    assert.ok(!redistributable.some((/** @type {string} */ name)=>/^(kernel32|user32|d3d9)/i
        .test(name)));
    await win32Module.dispose();
});

test('the d3dx9 versions share a table as far as their objects are laid out alike', async()=>{
    const api = await createBrought({}, stubHost());
    const libraries = api.libraries();
    const effectOf = (/** @type {number} */ version)=>
        libraries[`d3dx9_${version}.dll`].D3DXCreateEffect.handler;
    assert.equal(effectOf(24), effectOf(25));
    assert.equal(effectOf(27), effectOf(43));
    assert.equal(new Set([25, 26, 27].map(effectOf)).size, 3, 'ID3DXEffect of its own each');
    await win32Module.dispose();
});

test('shfolder is the shell folder call under the name a program linked against', async()=>{
    // The library Windows ships with exactly two exports, both forwarders.
    // A program that imported SHGetFolderPathA from it has to get shell32's
    // implementation, not a missing import and not a second copy.
    const api = await createBrought({}, stubHost());
    const libraries = /** @type {Record<string, any>} */ (api.libraries());

    assert.ok(libraries['SHFOLDER.dll'], 'shfolder.dll is a library this build has');
    assert.equal(libraries['SHFOLDER.dll'].SHGetFolderPathA,
        libraries['SHELL32.dll'].SHGetFolderPathA);
    assert.equal(libraries['SHFOLDER.dll'].SHGetFolderPathW,
        libraries['SHELL32.dll'].SHGetFolderPathW);

    await win32Module.dispose();
});

test('advapi32 walks the time zones with kernel32\'s one entry', async()=>{
    // Windows exports EnumDynamicTimeZoneInformation from advapi32; Wine's
    // kernel32:time imports it from there and stopped on a missing import.
    const api = await createBrought({}, stubHost());
    const libraries = /** @type {Record<string, any>} */ (api.libraries());
    assert.ok(libraries['KERNEL32.dll'].EnumDynamicTimeZoneInformation);
    assert.equal(libraries['ADVAPI32.dll'].EnumDynamicTimeZoneInformation,
        libraries['KERNEL32.dll'].EnumDynamicTimeZoneInformation);
});

test('msimg32 is gdi32\'s blending under the name a program linked against', async()=>{
    // Windows' msimg32 forwards its drawing exports to gdi32: a program that
    // imported AlphaBlend from it gets gdi32's implementation, not a missing
    // library and not a second copy.
    const api = await createBrought({}, stubHost());
    const libraries = /** @type {Record<string, any>} */ (api.libraries());

    for (const [name, target] of [['AlphaBlend', 'GdiAlphaBlend'],
        ['GradientFill', 'GdiGradientFill'], ['TransparentBlt', 'GdiTransparentBlt']])
    {
        assert.ok(libraries['GDI32.dll'][target], `gdi32 has ${target}`);
        assert.equal(libraries['MSIMG32.dll'][name], libraries['GDI32.dll'][target], name);
    }
    // olepro32 likewise, oleaut32's under its own numbers (Wine's olepro32.spec).
    const numbers = api.ordinals()['OLEPRO32.dll'];
    assert.deepEqual(numbers, { 250: 'OleCreatePropertyFrame', 251: 'OleLoadPicture',
        252: 'OleCreatePictureIndirect', 253: 'OleCreateFontIndirect', 254: 'OleTranslateColor' });
    for (const name of Object.values(numbers))
    {
        assert.ok(libraries['OLEAUT32.dll'][name], `oleaut32 has ${name}`);
        assert.equal(libraries['OLEPRO32.dll'][name], libraries['OLEAUT32.dll'][name], name);
    }

    await win32Module.dispose();
});

test('comctl32\'s _TrackMouseEvent is user32\'s TrackMouseEvent', async()=>{
    // comctl32 documents _TrackMouseEvent as calling TrackMouseEvent where the
    // system has one. A query shows it: user32 fills in what it tracks --
    // nothing -- where a request only accepted would leave the fields alone.
    const TME_QUERY = 0x40000000;
    const REQUEST = 0x100;
    const bytes = new Uint8Array(0x200);
    const view = new DataView(bytes.buffer);
    const host = stubHost();
    const memory = {
        ...memoryLayerAnswers,
        ...accessorsOver(bytes),
    };
    const api = await createBrought({}, /** @type {any} */ ({
        ...host,
        requireApi: (/** @type {string} */ name)=>(name === 'memory'
            ? memory : host.requireApi(name)),
    }));
    [16, TME_QUERY, 0xdeadbeef, 0xdeadbeef].forEach((value, index)=>
        view.setUint32(REQUEST + index * 4, value, true));

    assert.equal(api.libraries()['COMCTL32.dll']._TrackMouseEvent.handler([REQUEST]), 1);
    assert.deepEqual([4, 8, 12].map(at=>view.getUint32(REQUEST + at, true)), [0, 0, 0]);

    await win32Module.dispose();
});

/**
 * The stub host over a guest memory that holds what is written to it, for the
 * calls that answer by filling a structure.
 */
function hostWithMemory(){
    const bytes = new Uint8Array(0x2000);
    const view = new DataView(bytes.buffer);
    const host = stubHost();
    /** @param {number} at @param {number} limit @param {number} unit */
    const text = (at, limit, unit)=>{
        let result = '';
        for (let index = 0; index < limit; index++)
        {
            const code = unit === 1 ? bytes[at + index] : view.getUint16(at + index * 2, true);
            if (code === 0)
            {
                break;
            }
            result += String.fromCharCode(code);
        }
        return result;
    };
    const memory = {
        ...memoryLayerAnswers,
        ...accessorsOver(bytes),
    };
    return {
        bytes,
        view,
        /** @param {number} at @param {string} value */
        put: (at, value)=>{
            bytes.set([...value].map(character=>character.charCodeAt(0)).concat([0]), at);
            return at;
        },
        /** @param {number} at */
        text: at=>text(at, 260, 1),
        host: /** @type {any} */ ({
            ...host,
            requireApi: (/** @type {string} */ name)=>(name === 'memory'
                ? memory : host.requireApi(name)),
        }),
    };
}

test('the configured Windows is the one every library answers with', async()=>{
    // GetVersionEx, the registry, the environment, the shell's folders: a
    // program asks two of them and compares, so a setting that reached one
    // and not the others would be a machine that contradicts itself.
    const machine = hostWithMemory();
    /** @type {Record<string, number>} */
    const registers = {};
    const api = await createBrought({
        windows: 'win7',
        registers: {
            read: ()=>0,
            write: (/** @type {string} */ name, /** @type {number} */ value)=>{
                registers[name] = value;
            },
        },
    }, machine.host);
    const libraries = /** @type {Record<string, any>} */ (api.libraries());
    const kernel32 = libraries['KERNEL32.dll'];

    machine.view.setUint32(0x100, 156, true);
    assert.equal(kernel32.GetVersionExA.handler([0x100]), 1);
    assert.deepEqual([4, 8, 12].map(at=>machine.view.getUint32(0x100 + at, true)), [6, 1, 7601]);
    assert.equal(machine.text(0x100 + 20), 'Service Pack 1');

    const size = kernel32.GetEnvironmentVariableA.handler([machine.put(0x300, 'APPDATA'),
        0x400, 260]);
    assert.equal(machine.text(0x400), 'C:\\Users\\User\\AppData\\Roaming');
    assert.equal(size, 'C:\\Users\\User\\AppData\\Roaming'.length);

    const CSIDL_APPDATA = 0x1a;
    assert.equal(libraries['SHELL32.dll'].SHGetFolderPathA.handler([0, CSIDL_APPDATA, 0, 0,
        0x600]), 0);
    assert.equal(machine.text(0x600), 'C:\\Users\\User\\AppData\\Roaming');

    const hive = api.registry();
    const key = hive.open(/** @type {any} */ (hive.root(0x80000002)),
        'SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion');
    const current = key && hive.getValue(key, 'CurrentVersion');
    assert.equal(current && String.fromCharCode(...current.data.subarray(0, 3)), '6.1');

    const winver = libraries['msvcrt.dll']._winver.data();
    assert.equal(new DataView(winver.buffer).getUint32(0, true), 0x0601,
        'the C runtime\'s own copy of the version');

    assert.ok(kernel32.VerSetConditionMask, 'the 64-bit answer has registers to go to');
    kernel32.VerSetConditionMask.handler([0, 0, 0x80, 1]);
    assert.equal(registers.edx, 0);

    await win32Module.dispose();
});

test('the kernel\'s processors are the ones every library counts, and one mask is the process\'s',
    async()=>{
        // GetSystemInfo, the native query, the environment, the registry and
        // the processor a thread is on, from the one count the kernel gives;
        // the process's mask set through kernel32 is the one ntdll reports and
        // the one a thread's starts from.
        const machine = hostWithMemory();
        const self = { id: 1 };
        const other = { id: 2 };
        const kernel = { ...machine.host.requireApi('kernel'), processors: ()=>4,
            processorOf: (/** @type {any} */ thread)=>(thread === self ? 2 : 0),
            threads: ()=>[self, other], currentThread: ()=>self };
        const api = await createBrought({}, { ...machine.host,
            requireApi: (/** @type {string} */ name)=>(name === 'kernel' ? kernel
                : name === 'bridge' ? { ...machine.host.requireApi(name), callerThread: ()=>self }
                    : machine.host.requireApi(name)) });
        const libraries = /** @type {Record<string, any>} */ (api.libraries());
        const kernel32 = libraries['KERNEL32.dll'];
        const ntdll = libraries['ntdll.dll'];

        kernel32.GetSystemInfo.handler([0x100]);
        assert.deepEqual([machine.view.getUint32(0x110, true), machine.view.getUint32(0x114, true)],
            [0xf, 4]);
        ntdll.NtQuerySystemInformation.handler([0, 0x200, 0x2c, 0]);
        assert.equal(machine.bytes[0x228], 4);
        kernel32.GetEnvironmentVariableA.handler([machine.put(0x300, 'NUMBER_OF_PROCESSORS'),
            0x400, 16]);
        assert.equal(machine.text(0x400), '4');
        const hive = api.registry();
        const processors = hive.open(/** @type {any} */ (hive.root(0x80000002)),
            'HARDWARE\\DESCRIPTION\\System\\CentralProcessor');
        assert.deepEqual(processors && hive.subkeys(processors), ['0', '1', '2', '3']);
        assert.equal(kernel32.GetCurrentProcessorNumber.handler([]), 2);
        assert.equal(ntdll.NtGetCurrentProcessorNumber.handler([]), 2);

        assert.equal(kernel32.SetProcessAffinityMask.handler([0xffffffff, 6]), 1);
        ntdll.NtQueryInformationProcess.handler([0xffffffff, 0, 0x500, 0x18, 0]);
        assert.equal(machine.view.getUint32(0x508, true), 6, 'ntdll reads what kernel32 set');
        assert.equal(kernel32.SetThreadAffinityMask.handler([0xfffffffe, 4]), 6,
            'the thread had the process\'s');
        assert.deepEqual([self, other].map(thread=>/** @type {any} */ (thread).affinityMask),
            [4, 6]);
        await win32Module.dispose();
    });

test('the C runtime\'s copy of the environment starts as the process\'s', async()=>{
    const machine = hostWithMemory();
    const api = await createBrought({ arena: { base: 0x1000, size: 0x1000 } }, machine.host);
    const libraries = /** @type {Record<string, any>} */ (api.libraries());
    const kernel32 = libraries['KERNEL32.dll'];
    const name = machine.put(0x300, 'APPDATA');
    kernel32.GetEnvironmentVariableA.handler([name, 0x400, 260]);
    const value = libraries['msvcrt.dll'].getenv.handler([name]);
    assert.ok(value >= 0x1000, 'on the heap');
    assert.equal(machine.text(value), machine.text(0x400));
    await win32Module.dispose();
});

test('a program Windows 10 knows nothing of is told 6.2, and the machine stays 10', async()=>{
    const machine = hostWithMemory();
    const api = await createBrought({
        windows: 'win10',
        compatibility: { supportedOS: [], imageVersion: { major: 4, minor: 0 } },
    }, machine.host);
    const libraries = /** @type {Record<string, any>} */ (api.libraries());

    machine.view.setUint32(0x100, 148, true);
    assert.equal(libraries['KERNEL32.dll'].GetVersionExA.handler([0x100]), 1);
    assert.deepEqual([4, 8, 12].map(at=>machine.view.getUint32(0x100 + at, true)),
        [6, 2, 9200]);

    const hive = api.registry();
    const key = hive.open(/** @type {any} */ (hive.root(0x80000002)),
        'SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion');
    const major = key && hive.getValue(key, 'CurrentMajorVersionNumber');
    assert.deepEqual(major && [...major.data], [10, 0, 0, 0]);

    await win32Module.dispose();
});

test('a Windows that is not one of the four is refused when the layer is made', async()=>{
    await assert.rejects(win32Module.create({ run: testRun, windows: 'win98' }, stubHost()),
        /win2000, winxp, win7, win10/);
});

test('a DirectX that is not one of the three is refused when the layer is made', async()=>{
    await assert.rejects(win32Module.create({ run: testRun, directx: '6' }, stubHost()),
        /unknown DirectX "6": the choices are 7, 8, 9/);
});

test('the configured Windows\'s profile folders are made on the volume at start', async()=>{
    // The folders the registry and the environment name for this Windows, and
    // not the other layout's.
    /** @type {string[]} */
    const made = [];
    const host = stubHost();
    const filesystem = {
        drives: ()=>[],
        stat: ()=>null,
        createDirectory: (/** @type {string} */ path)=>{
            made.push(path);
        },
    };
    await win32Module.create({ run: testRun, windows: 'win7' }, /** @type {any} */ ({
        ...host,
        requireApi: (/** @type {string} */ name)=>(name === 'filesystem'
            ? filesystem : host.requireApi(name)),
    }));
    assert.ok(made.includes('C:\\Users\\User\\AppData\\Roaming'));
    assert.ok(made.includes('C:\\ProgramData'));
    assert.ok(!made.some(path=>path.startsWith('C:\\Documents and Settings')));
    await win32Module.dispose();
});

// The machine's memory is charged before the guest's memory is made to hold a block, and
// given back where that fails: a block refused leaves nothing charged, and a charge refused
// leaves the memory unmade (in a space larger than the RAM, frames given for nothing).
for (const [refusal, backs, charges] of /** @type {[string, boolean, boolean][]} */ ([
    ['the memory cannot hold', false, true],
    ['the machine has no room for', true, false],
]))
{
    test(`a heap block ${refusal} leaves the machine's memory and the guest's as they were`,
        async()=>{
            const host = stubHost();
            let charged = 0;
            let backed = 0;
            const memory = {
                ...host.requireApi('memory'),
                back: ()=>{
                    backed++;
                    return backs;
                },
                charge: (/** @type {number} */ bytes)=>{
                    if (charges)
                    {
                        charged += bytes;
                    }
                    return charges;
                },
                uncharge: (/** @type {number} */ bytes)=>{
                    charged -= bytes;
                },
            };
            const api = await createBrought({ arena: { base: 0x1000000, size: 0x8000000 } },
                /** @type {any} */ ({
                    ...host,
                    requireApi: (/** @type {string} */ name)=>(name === 'memory'
                        ? memory : host.requireApi(name)),
                }));
            const before = backed;
            assert.equal(api.heap().allocate(0x100000), 0, 'refused');
            assert.equal(charged, 0, 'nothing left charged for it');
            if (!charges)
            {
                assert.equal(backed, before, 'no memory made for a block the machine refused');
            }
            await win32Module.dispose();
        });
}

test('a configured name provider preserves a probe that will not open a handle', async t=>{
    const { host, put } = hostWithMemory();
    const seen = /** @type {string[]} */ ([]);
    const objects = {
        /** @param {string} kind @param {string} name @param {boolean} [probe] */
        peek(kind, name, probe){
            assert.equal(probe, true);
            assert.equal(name, 'Ready');
            seen.push(kind);
            return true;
        },
    };
    const api = await createBrought({ steam: { apps: [] },
        system: { objects, namedObjects: new Map(), registry: null } }, host);
    t.after(()=>win32Module.dispose());
    const library = api.libraries()['KERNEL32.dll'];
    const ptr = put(0x100, 'Ready');
    for (const call of ['OpenEventA', 'OpenMutexA', 'OpenSemaphoreA'])
    {
        assert.equal(library[call].handler([0, 0, ptr]), 0);
    }
    assert.deepEqual(seen, ['event', 'mutex', 'semaphore']);
});

test('Win32 owns unread loopback data until the process leaves its network', async()=>{
    const run = await trackedRun();
    const network = createLoopbackAdapter();
    const { host, view, put } = hostWithMemory();
    // Its windows are the run's to give back, not the process's.
    const api = await createBrought({ run, network, system: /** @type {any} */ (
        { windows: testDirectory() }) }, host);
    const key = addressKey(false, { host: 0x7f000001, port: 6112 });
    try
    {
        const ws = api.libraries()['WS2_32.dll'];
        assert.equal(ws.WSAStartup.handler([0x0202, 0]), 0);
        const receiver = ws.socket.handler([2, 2, 0]);
        const sender = ws.socket.handler([2, 2, 0]);
        view.setUint16(0x100, 2, true);
        view.setUint16(0x102, 6112, false);
        view.setUint32(0x104, 0x7f000001, false);
        assert.equal(ws.bind.handler([receiver, 0x100, 16]), 0);
        const before = run.count();
        assert.equal(ws.sendto.handler([sender, put(0x200, 'data'), 4, 0, 0x100, 16]), 4);
        assert.equal(run.count(), before + 1);
        assert.ok(network.find(key));
    }
    finally
    {
        await win32Module.dispose();
    }
    assert.equal(network.find(key), null);
    run.close();
});

test('Win32 disposal leaves pending AcceptEx and WSARecv memory untouched', async()=>{
    const { host, view, bytes } = hostWithMemory();
    const api = await createBrought({ network: createLoopbackAdapter() }, host);
    const ws = api.libraries()['WS2_32.dll'];
    const ms = api.libraries()['MSWSOCK.dll'];
    const accept = 0x300;
    const receive = 0x400;
    let pending;
    try
    {
        assert.equal(ws.WSAStartup.handler([0x0202, 0]), 0);
        const listener = ws.socket.handler([2, 1, 0]);
        const target = ws.socket.handler([2, 1, 0]);
        const receiver = ws.socket.handler([2, 2, 0]);
        assert.equal(ws.listen.handler([listener, 1]), 0);
        assert.equal(ms.AcceptEx.handler([listener, target, 0x500, 0, 32, 32, 0, accept]), 0);
        view.setUint16(0x140, 2, true); // AF_INET, any port of any address
        assert.equal(ws.bind.handler([receiver, 0x140, 16]), 0);
        view.setUint32(0x100, 8, true);
        view.setUint32(0x104, 0x200, true);
        assert.equal(ws.WSARecv.handler([receiver, 0x100, 1, 0, 0x120, receive, 0]),
            0xffffffff);
        assert.equal(view.getUint32(accept, true), 0x103);
        assert.equal(view.getUint32(receive, true), 0x103);
        pending = bytes.slice();
    }
    finally
    {
        await win32Module.dispose();
    }
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(bytes, pending);
});

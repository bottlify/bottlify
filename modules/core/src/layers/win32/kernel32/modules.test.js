/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What LoadLibrary answers at run time.
 *
 * Two decisions meet here. The kernel32 layer knows the entry points but not
 * how a name is found; whoever assembled the process owns the volume and the
 * module table, and is handed in as `host.load`. That separation is what lets
 * a title's own `d3dx9_26.dll` beside the program win over the handful of
 * maths functions we would otherwise synthesise for the name: LoadLibrary
 * asks the assembler, and the assembler looks beside the program first for
 * everything that is not a KnownDLL.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordingGuest } from '../common/guest.fixture.js';
import { createModuleFunctions, searchesBesideProgram, DLL_SEARCH_PATH } from './modules.js';
import { argBytesOf } from '../../../system/signature.js';

/**
 * A module record with the two lookups a load path never reaches here.
 *
 * @param {string} name @param {number} base
 */
const record = (name, base)=>({
    name,
    base,
    addressOf: ()=>null,
    addressOfOrdinal: ()=>null,
});

/**
 * The least of a module host these entry points call.
 *
 * @param {Object} [options]
 * @param {Record<string, number>} [options.lookup]  Name to table base.
 * @param {(name: string, flags?: number) => number} [options.load]  What the assembler answers.
 */
function hostFor({ lookup = {}, load } = {}, pointerSize = /** @type {4 | 8} */ (4)){
    /** @type {Map<string, ReturnType<typeof record>>} */
    const byName = new Map(Object.entries(lookup)
        .map(([name, base])=>[name.toLowerCase(), record(name, base)]));
    /** @type {Map<number, string>} */
    const strings = new Map();
    let lastError = 0;
    // What each call wrote, by address; a name said reads as its text.
    const memory = recordingGuest({ names: strings, pointerSize });

    const host = {
        guest: memory.guest,
        /** @param {string | null} name */
        find: name=>name === null ? null : byName.get(String(name).toLowerCase()) ?? null,
        /** @param {number} base */
        byBase: base=>[...byName.values()].find(module=>module.base === base) ?? null,
        /** @param {number} code */
        setLastError: code=>{ lastError = code; },
        imagePath: ()=>'C:\\App\\speedDemo.exe',
        load: load ?? (()=>0),
        resolved: ()=>{},
    };
    return {
        host,
        /** @param {number} address @param {string} text */
        say: (address, text)=>{ strings.set(address, text); },
        lastError: ()=>lastError,
        written: memory.written,
        plant: memory.plant,
        use: memory.use,
    };
}

test('the search beside the program is skipped for a KnownDLL, and for a file already mapped', ()=>{
    assert.equal(searchesBesideProgram(false, false), true,
        'an ordinary name is looked for beside the program');
    assert.equal(searchesBesideProgram(true, false), false,
        'a KnownDLL is never looked for beside the program');
    assert.equal(searchesBesideProgram(false, true), false,
        'a library already mapped out of a file is not searched for again');
    assert.equal(searchesBesideProgram(true, true), false);
});

test('a run-time load asks the assembler, so the program\'s own file beats our table', ()=>{
    // The table has a synthesised d3dx9_26 at 0x1000; the assembler found the
    // runtime the title shipped and mapped it at 0x2000. LoadLibrary has to
    // answer 0x2000: the file beside the program is the module.
    const f = hostFor({ lookup: { 'd3dx9_26.dll': 0x1000 }, load: ()=>0x2000 });
    const fns = createModuleFunctions(f.host);
    f.say(0x400000, 'd3dx9_26.dll');

    assert.equal(fns.LoadLibraryA.handler([0x400000]), 0x2000);
});

test('a KnownDLL answers from the table even though a file of that name exists', ()=>{
    // The assembler ignores a kernel32.dll beside the program and answers with
    // the synthesised module; the entry point still comes through this path so
    // its DllMain runs on the calling thread.
    const f = hostFor({ lookup: { 'kernel32.dll': 0x1000 }, load: ()=>0x1000 });
    const fns = createModuleFunctions(f.host);
    f.say(0x400000, 'kernel32.dll');

    assert.equal(fns.LoadLibraryA.handler([0x400000]), 0x1000);
});

test('a module already in the table answers when the loader finds no file', ()=>{
    // The name is one we provide but the program did not bring: the table is
    // the fallback, and the answer is its base.
    const f = hostFor({ lookup: { 'version.dll': 0x1000 }, load: ()=>0 });
    const fns = createModuleFunctions(f.host);
    f.say(0x400000, 'version.dll');

    assert.equal(fns.LoadLibraryA.handler([0x400000]), 0x1000);
});

test('GetProcAddress answers what the forwarder resolver finds, waiting while it loads',
    async()=>{
        const f = hostFor({ lookup: { 'f.dll': 0x1000 } });
        /** @type {[string, string | null, number | null][]} */
        const asked = [];
        const fns = createModuleFunctions({
            ...f.host,
            exportOf: (module, name, ordinal)=>{
                asked.push([module.name, name, ordinal]);
                return name === 'later' ? Promise.resolve({ address: 0x2004 })
                    : name === 'loop' ? { error: 193 } : { address: 0x2000 };
            },
        });
        f.say(0x400000, 'func');
        f.say(0x400010, 'later');
        f.say(0x400020, 'loop');
        assert.equal(fns.GetProcAddress.handler([0x1000, 0x400000]), 0x2000);
        assert.equal(fns.GetProcAddress.handler([0x1000, 2]), 0x2000, 'by ordinal too');
        assert.equal(await fns.GetProcAddress.handler([0x1000, 0x400010]), 0x2004,
            'a forwarder\'s target loaded first');
        assert.equal(fns.GetProcAddress.handler([0x1000, 0x400020]), 0);
        assert.equal(f.lastError(), 193, 'the resolver\'s error is the one left');
        assert.deepEqual(asked, [['f.dll', 'func', null], ['f.dll', null, 2],
            ['f.dll', 'later', null], ['f.dll', 'loop', null]]);
    });

test('a name nothing provides is zero and sets ERROR_MOD_NOT_FOUND', ()=>{
    const f = hostFor({ lookup: {}, load: ()=>0 });
    const fns = createModuleFunctions(f.host);
    f.say(0x400000, 'absent.dll');

    assert.equal(fns.LoadLibraryA.handler([0x400000]), 0);
    assert.equal(f.lastError(), 126);
});

test('FreeLibrary gives one reference back to the module, which decides when it is unloaded',
    ()=>{
        const f = hostFor({ lookup: { 'probe.dll': 0x10000000, 'kernel32.dll': 0x77000000 } });
        /** @type {string[]} */
        const released = [];
        const probe = /** @type {any} */ (f.host.byBase(0x10000000));
        probe.release = ()=>{
            released.push(probe.name);
            return 1;
        };
        const fns = createModuleFunctions(f.host);

        assert.equal(fns.FreeLibrary.handler([0x10000000]), 1);
        assert.deepEqual(released, ['probe.dll']);
        assert.equal(fns.FreeLibrary.handler([0x77000000]), 1,
            'a module with no count of its own stays');
        assert.equal(fns.FreeLibrary.handler([0x12345678]), 0, 'and nothing is not a module');
        assert.equal(f.lastError(), 126, 'ERROR_MOD_NOT_FOUND');
    });

test('FreeLibraryAndExitThread gives the reference back, then ends the thread that called it',
    async()=>{
        // The thread ends only once the library's detach has run, and it ends
        // whether or not there was a library to give back. A detach to wait for
        // suspends the call, and by the time it is done another thread is on
        // the processor and the call is no longer in flight to be parked: the
        // caller, held from the start, is ended outright and the call only
        // answers. With nothing to wait for it ends as ExitThread ends it.
        const f = hostFor({ lookup: { 'probe.dll': 0x10000000 } });
        /** @type {string[]} */
        const steps = [];
        let running = 'worker';
        const probe = /** @type {any} */ (f.host.byBase(0x10000000));
        probe.release = ()=>Promise.resolve().then(()=>{
            steps.push('released');
            running = 'main';
            return 1;
        });
        const fns = createModuleFunctions({
            ...f.host,
            currentThread: ()=>running,
            endThread: (thread, code)=>{
                steps.push(`end ${thread} ${code}`);
                return null;
            },
            exitThread: code=>{
                steps.push(`exit ${running} ${code}`);
                return 'parked';
            },
        });

        assert.equal(argBytesOf(fns.FreeLibraryAndExitThread), 8);
        assert.equal(await fns.FreeLibraryAndExitThread.handler([0x10000000, 3]), 0);
        assert.deepEqual(steps, ['released', 'end worker 3'],
            'the caller, not main, and not parked');
        assert.equal(fns.FreeLibraryAndExitThread.handler([0x12345678, 4]), 'parked');
        assert.equal(f.lastError(), 126, 'ERROR_MOD_NOT_FOUND');
        assert.deepEqual(steps.at(-1), 'exit main 4');
    });

test('FreeLibraryAndExitThread answers only once the libraries still loaded are told of the'
    + ' thread\'s end', async()=>{
    // Ending the thread runs their DLL_THREAD_DETACH on it, as ExitThread
    // does; answered before that, the suspended call would resume the thread
    // under its own detach.
    const f = hostFor({ lookup: { 'probe.dll': 0x10000000 } });
    /** @type {string[]} */
    const steps = [];
    const probe = /** @type {any} */ (f.host.byBase(0x10000000));
    probe.release = ()=>Promise.resolve().then(()=>{
        steps.push('released');
        return 1;
    });
    const fns = createModuleFunctions({
        ...f.host,
        currentThread: ()=>'worker',
        // Told on a later turn of the loop, as a detach that runs guest code is.
        endThread: thread=>new Promise(resolve=>setTimeout(()=>{
            steps.push(`told of ${thread}'s end`);
            resolve(0);
        }, 0)),
    });

    const answer = fns.FreeLibraryAndExitThread.handler([0x10000000, 3]);
    assert.equal(await answer, 0);
    assert.deepEqual(steps, ['released', 'told of worker\'s end'], 'the answer after the detach');
});

test('DisableThreadLibraryCalls hands a loaded library to the loader, and nothing else', ()=>{
    const f = hostFor({ lookup: { 'probe.dll': 0x10000000 } });
    /** @type {number[]} */
    const disabled = [];
    const fns = createModuleFunctions({ ...f.host, disableThreadCalls: base=>{
        disabled.push(base);
    } });

    assert.equal(argBytesOf(fns.DisableThreadLibraryCalls), 4);
    assert.equal(fns.DisableThreadLibraryCalls.handler([0x10000000]), 1);
    assert.deepEqual(disabled, [0x10000000]);
    assert.equal(fns.DisableThreadLibraryCalls.handler([0x12345678]), 0);
    assert.equal(f.lastError(), 126, 'ERROR_MOD_NOT_FOUND');
    assert.deepEqual(disabled, [0x10000000], 'nothing handed on for no module');
});

test('the wide entry point reaches the same loader', ()=>{
    /** @type {string[]} */
    const asked = [];
    const f = hostFor({ lookup: {}, load: name=>{ asked.push(name); return 0; } });
    const fns = createModuleFunctions(f.host);
    f.say(0x400000, 'Straight.dll');

    assert.equal(fns.LoadLibraryW.handler([0x400000]), 0);
    assert.deepEqual(asked, ['Straight.dll']);
});

test('LoadLibraryEx hands its flags to the loader, in both spellings', ()=>{
    // How a library is loaded -- as data, or mapped without its imports
    // resolved -- is the loader's to act on; this layer only has to pass the
    // request through rather than drop it.
    /** @type {[string, number | undefined][]} */
    const asked = [];
    const f = hostFor({ load: (name, flags)=>{
        asked.push([name, flags]);
        return 0x10000001;
    } });
    const fns = createModuleFunctions(f.host);
    f.say(0x400000, 'probe.dll');
    const LOAD_LIBRARY_AS_DATAFILE = 0x2;
    const DONT_RESOLVE_DLL_REFERENCES = 0x1;

    assert.equal(fns.LoadLibraryExA.handler([0x400000, 0, LOAD_LIBRARY_AS_DATAFILE]), 0x10000001);
    assert.equal(fns.LoadLibraryExW.handler([0x400000, 0, DONT_RESOLVE_DLL_REFERENCES]),
        0x10000001);
    assert.deepEqual(asked, [
        ['probe.dll', LOAD_LIBRARY_AS_DATAFILE], ['probe.dll', DONT_RESOLVE_DLL_REFERENCES],
    ]);
});

test('LoadLibraryEx refuses a file handle, which is reserved and must be NULL', ()=>{
    // Wine's module test: a handle in hFile fails the load, with
    // ERROR_INVALID_PARAMETER on every Windows since XP.
    /** @type {string[]} */
    const asked = [];
    const f = hostFor({ load: name=>{ asked.push(name); return 0x1000; } });
    const fns = createModuleFunctions(f.host);
    f.say(0x400000, 'kernel32.dll');

    assert.equal(fns.LoadLibraryExA.handler([0x400000, 0xdeadbeef, 0]), 0);
    assert.equal(f.lastError(), 87);
    assert.equal(fns.LoadLibraryExW.handler([0x400000, 0xdeadbeef, 0]), 0);
    assert.deepEqual(asked, [], 'nothing was loaded');
});

test('a NULL name loads nothing and reads nothing: ERROR_INVALID_PARAMETER', ()=>{
    /** @type {string[]} */
    const asked = [];
    const f = hostFor({ load: name=>{ asked.push(name); return 0x1000; } });
    const fns = createModuleFunctions(f.host);
    for (const call of [fns.LoadLibraryA, fns.LoadLibraryW])
    {
        assert.equal(call.handler([0]), 0);
        assert.equal(f.lastError(), 87);
    }
    for (const call of [fns.LoadLibraryExA, fns.LoadLibraryExW])
    {
        assert.equal(call.handler([0, 0, 0]), 0);
        assert.equal(f.lastError(), 87);
    }
    f.say(0x400000, '');
    assert.equal(fns.LoadLibraryExA.handler([0x400000, 0, 0]), 0, 'nor does an empty one');
    assert.equal(f.lastError(), 126, 'ERROR_MOD_NOT_FOUND');
    assert.deepEqual(asked, []);
});

test('a name longer than MAX_PATH reaches the loader whole, never cut to another', ()=>{
    // Windows reads a library's name to its terminator; one cut at 260
    // characters names some other file.
    /** @type {string[]} */
    const asked = [];
    const f = hostFor({ load: name=>{ asked.push(name); return 0; } });
    const fns = createModuleFunctions(f.host);
    const name = `C:\\${'long\\'.repeat(60)}lib.dll`;
    f.say(0x400000, name);
    fns.LoadLibraryA.handler([0x400000]);
    fns.LoadLibraryExA.handler([0x400000, 0, 0]);
    assert.deepEqual(asked.map(text=>text.length), [name.length, name.length]);
});

test('FreeLibrary takes back a data file by the handle LoadLibraryEx gave out', ()=>{
    // A library loaded as data is no module -- GetModuleHandle does not find
    // it -- so its handle, the base with a low bit set, is looked up apart.
    // A handle with those bits that names nothing is a bad image, as Wine's
    // module test has it, rather than a module not found.
    const f = hostFor({});
    /** @type {number[]} */
    const released = [];
    const host = /** @type {any} */ (f.host);
    host.dataFile = (/** @type {number} */ handle)=>(handle === 0x10000001
        ? { ...record('probe.dll', 0x10000000), release: ()=>{
            released.push(handle);
            return 1;
        } }
        : null);
    const fns = createModuleFunctions(f.host);

    assert.equal(fns.FreeLibrary.handler([0x10000001]), 1);
    assert.deepEqual(released, [0x10000001]);
    assert.equal(fns.FreeLibrary.handler([0x10001231]), 0);
    assert.equal(f.lastError(), 193, 'ERROR_BAD_EXE_FORMAT');
});

test('the program\'s file name is written in the ANSI page', ()=>{
    // The euro sign is 0x80 there, the trade mark 0x99 and an em dash 0x97,
    // as the ANSI calls read those bytes; a program installed under such a
    // name finds the same bytes in its own path.
    const f = hostFor({});
    const host = /** @type {any} */ (f.host);
    host.find = (/** @type {string | null} */ name)=>(name === null
        ? record('app.exe', 0x400000) : null);
    host.imagePath = ()=>'C:\\\u20ac\u2122\u2014\u00e9\\app.exe';
    const fns = createModuleFunctions(f.host);

    assert.equal(fns.GetModuleFileNameA.handler([0, 0x1000, 64]), 15);
    assert.deepEqual([...(f.written.get(0x1000) ?? new Uint8Array(0)).subarray(3, 8)],
        [0x80, 0x99, 0x97, 0xe9, 0x5c]);
});

test("K32GetModuleInformation reads a module's base, size and entry from its own headers", ()=>{
    // d3d9's device.c test_vtbl_hook asks for d3d9.dll's image to scan it.
    const { host, lastError, plant } = hostFor({ lookup: { 'd3d9.dll': 0x10000 } });
    const image = new Uint8Array(0x400);
    const view = new DataView(image.buffer);
    view.setUint32(0x3c, 0x80, true);
    view.setUint32(0x80 + 24 + 16, 0x1234, true);
    view.setUint32(0x80 + 24 + 56, 0x9000, true);
    plant(0x10000, image);
    const fns = createModuleFunctions({ ...host,
        list: ()=>[{ base: 0x10000, name: 'd3d9.dll' }] });
    const entry = fns.K32GetModuleInformation;
    assert.equal(argBytesOf(entry), 16);
    assert.equal(entry.handler([0xffffffff, 0x10000, 0x500, 12]), 1);
    assert.deepEqual([0, 4, 8].map(at=>host.guest.u32(0x500 + at)), [0x10000, 0x9000, 0x11234]);
    assert.equal(entry.handler([0xffffffff, 0x10000, 0x500, 8]), 0);
    assert.equal(lastError(), 122, 'ERROR_INSUFFICIENT_BUFFER');
    assert.equal(entry.handler([0xffffffff, 0x20000, 0x500, 12]), 0);
    assert.equal(lastError(), 6, 'ERROR_INVALID_HANDLE');
});

test('a 64-bit K32GetModuleInformation answers MODULEINFO with pointers of eight bytes', ()=>{
    // { LPVOID lpBaseOfDll; DWORD SizeOfImage; LPVOID EntryPoint; }: 24 bytes at 64 bits.
    const { host, lastError, plant } = hostFor({ lookup: { 'x.dll': 0x10000 } }, 8);
    const image = new Uint8Array(0x400);
    const view = new DataView(image.buffer);
    view.setUint32(0x3c, 0x80, true);
    view.setUint32(0x80 + 24 + 16, 0x1234, true);
    view.setUint32(0x80 + 24 + 56, 0x9000, true);
    plant(0x10000, image);
    plant(0x500, new Uint8Array(24).fill(0xcc));
    const entry = createModuleFunctions({ ...host, pointerSize: 8,
        list: ()=>[{ base: 0x10000, name: 'x.dll' }] }).K32GetModuleInformation;
    assert.equal(entry.handler([-1, 0x10000, 0x500, 16]), 0, 'sixteen bytes are short');
    assert.equal(lastError(), 122, 'ERROR_INSUFFICIENT_BUFFER');
    assert.equal(entry.handler([-1, 0x10000, 0x500, 24]), 1);
    assert.deepEqual([host.guest.ptr(0x500), host.guest.u32(0x508), host.guest.ptr(0x510)],
        [0x10000, 0x9000, 0x11234]);
});

test('a path cut by a short buffer ends in its terminator, answers nSize and says so', ()=>{
    const f = hostFor({});
    const host = /** @type {any} */ (f.host);
    host.find = (/** @type {string | null} */ name)=>(name === null
        ? record('app.exe', 0x400000) : null);
    const fns = createModuleFunctions(f.host);
    // C:\App\speedDemo.exe is 20 characters.
    assert.equal(fns.GetModuleFileNameW.handler([0, 0x1000, 8]), 8);
    assert.equal(f.lastError(), 122, 'ERROR_INSUFFICIENT_BUFFER');
    const cut = f.written.get(0x1000) ?? new Uint8Array(0);
    assert.equal(cut.length, 16, 'seven characters and the terminator');
    assert.equal(cut[14] | cut[15], 0);
    assert.equal(fns.GetModuleFileNameA.handler([0, 0x1000, 21]), 20);
    assert.equal(f.lastError(), 0, 'a whole path clears the error');
    assert.equal(fns.GetModuleFileNameA.handler([0, 0x1000, 0]), 0);
    assert.equal(f.lastError(), 122);
});

test('AddDllDirectory\'s directories are searched for a bare name until removed', ()=>{
    /** @type {string[]} */
    const asked = [];
    const loader = (/** @type {string} */ name)=>{
        asked.push(name);
        return name === 'E:\\Plugins\\fx.dll' ? 0x30000000 : 0;
    };
    const { host, say, lastError } = hostFor({ load: /** @type {any} */ (loader) });
    const fns = createModuleFunctions(/** @type {any} */ ({ ...host,
        pathThere: (/** @type {string} */ path)=>(/^(E:)?\\Plugins$/.test(path)
            ? 'E:\\Plugins' : null) }));
    say(0x100, 'fx.dll');
    say(0x200, '\\Plugins');
    say(0x340, 'E:\\None');
    assert.equal(fns.AddDllDirectory.handler([0x340]), 0);
    assert.equal(lastError(), 2, 'nothing there: ERROR_FILE_NOT_FOUND');
    say(0x300, 'relative\\dir');
    assert.equal(fns.AddDllDirectory.handler([0x300]), 0, 'a relative path is refused');
    assert.equal(lastError(), 87);
    const cookie = fns.AddDllDirectory.handler([0x200]);
    assert.notEqual(cookie, 0);
    assert.equal(fns.LoadLibraryW.handler([0x100]), 0x30000000);
    assert.deepEqual(asked, ['fx.dll', 'E:\\Plugins\\fx.dll']);
    assert.equal(fns.RemoveDllDirectory.handler([cookie]), 1);
    assert.equal(fns.RemoveDllDirectory.handler([cookie]), 0, 'only once');
    asked.length = 0;
    assert.equal(fns.LoadLibraryW.handler([0x100]), 0);
    assert.deepEqual(asked, ['fx.dll']);
});

test('LOAD_LIBRARY_SEARCH_* flags are the whole search, the default one too', ()=>{
    /** @type {any[]} */
    const asked = [];
    /** @param {string} name @param {number} flags @param {any} search */
    const loader = (name, flags, search)=>{
        asked.push([name, flags, search]);
        return 0;
    };
    const { host, say, lastError } = hostFor({ load: /** @type {any} */ (loader) });
    const fns = createModuleFunctions(/** @type {any} */ (host));
    say(0x100, '1\\x.dll');
    say(0x200, 'D:\\Mine');
    say(0x300, 'E:\\Added');
    fns.SetDllDirectoryA.handler([0x200]);
    fns.AddDllDirectory.handler([0x300]);
    // A relative name under LOAD_LIBRARY_SEARCH_SYSTEM32 is looked for in
    // the system directory alone, and not found is ERROR_MOD_NOT_FOUND.
    assert.equal(fns.LoadLibraryExA.handler([0x100, 0, 0x800]), 0);
    assert.equal(lastError(), 126);
    assert.deepEqual(asked.pop(), ['1\\x.dll', 0,
        { application: false, user: [], system: true, loadDirectory: false }]);
    // DEFAULT_DIRS is the program's, the user's and the system directory; AddDllDirectory's
    // before SetDllDirectory's.
    fns.LoadLibraryExA.handler([0x100, 0, 0x1000 | 0x2]);
    assert.deepEqual(asked.pop(), ['1\\x.dll', 0x2,
        { application: true, user: ['E:\\Added', 'D:\\Mine'], system: true,
            loadDirectory: false }], 'the other flags handed on');
    assert.equal(fns.LoadLibraryExA.handler([0x100, 0, 0x800 | 0x8]), 0);
    assert.equal(lastError(), 87, 'with LOAD_WITH_ALTERED_SEARCH_PATH: ERROR_INVALID_PARAMETER');
    assert.equal(asked.length, 0, 'and nothing looked for');
    // The library's own folder is only of a path from the root.
    assert.equal(fns.LoadLibraryExA.handler([0x100, 0, 0x100]), 0);
    assert.equal(lastError(), 87, 'DLL_LOAD_DIR with a relative name: ERROR_INVALID_PARAMETER');
    assert.equal(asked.length, 0);

    assert.equal(fns.SetDefaultDllDirectories.handler([0x100]), 0,
        'a flag LoadLibraryEx alone takes is not a default');
    assert.equal(lastError(), 87);
    fns.LoadLibraryA.handler([0x100]);
    assert.equal(asked.pop()[2], undefined, 'the standard search until a default is set');
    assert.equal(fns.SetDefaultDllDirectories.handler([0x200]), 1);
    fns.LoadLibraryA.handler([0x100]);
    assert.deepEqual(asked.pop()[2], { application: true, user: [], system: false,
        loadDirectory: false }, 'then the default for a load that names no places');
    fns.LoadLibraryExA.handler([0x100, 0, 0x8]);
    assert.equal(asked.pop()[2], undefined, 'LOAD_WITH_ALTERED_SEARCH_PATH keeps the standard one');
});

test('the directories a library is looked for in, as LdrGetDllPath hands them out', ()=>{
    const { host, say } = hostFor({});
    const environment = /** @type {any} */ (host);
    environment.environmentVariable = (/** @type {string} */ name)=>
        (name === 'PATH' ? 'C:\\Tools;;D:\\Bin' : undefined);
    const fns = createModuleFunctions(/** @type {any} */ (host));
    const searchPath = /** @type {any} */ (fns)[DLL_SEARCH_PATH];
    assert.deepEqual(searchPath('', 0), ['C:\\App', 'C:\\WINDOWS\\system32',
        'C:\\WINDOWS\\system', 'C:\\WINDOWS', '.', 'C:\\Tools', 'D:\\Bin'],
    'the standard search, the current directory as "."');
    assert.deepEqual(searchPath('E:\\Lib\\a.dll', 0x8)[0], 'E:\\Lib',
        'the library\'s own directory first for LOAD_WITH_ALTERED_SEARCH_PATH');
    say(0x200, 'D:\\Mine');
    fns.SetDllDirectoryA.handler([0x200]);
    assert.deepEqual(searchPath('', 0).slice(1, 5), ['D:\\Mine', 'C:\\WINDOWS\\system32',
        'C:\\WINDOWS\\system', 'C:\\WINDOWS'], 'SetDllDirectory\'s, and no current directory');
    assert.deepEqual(searchPath('E:\\Lib\\a.dll', 0x100 | 0x800), ['E:\\Lib',
        'C:\\WINDOWS\\system32'], 'DLL_LOAD_DIR and SYSTEM32');
    assert.deepEqual(searchPath('', 0x1000), ['C:\\App', 'D:\\Mine', 'C:\\WINDOWS\\system32'],
        'DEFAULT_DIRS');
});

test('SetDllDirectory adds its directory to a bare name\'s search; NULL takes it away', async()=>{
    /** @type {string[]} */
    const asked = [];
    const loader = (/** @type {string} */ name)=>{
        asked.push(name);
        if (name === 'D:\\Game\\bin\\engine.dll')
        {
            return 0x10000000;
        }
        return name === 'D:\\Game\\bin\\late.dll' ? Promise.resolve(0x20000000) : 0;
    };
    const { host, say, lastError } = hostFor({ load: /** @type {any} */ (loader) });
    const fns = createModuleFunctions(/** @type {any} */ (host));
    say(0x100, 'engine.dll');
    say(0x200, 'D:\\Game\\bin\\');
    say(0x300, 'late.dll');
    say(0x400, 'C:\\Other\\engine.dll');

    assert.equal(fns.LoadLibraryA.handler([0x100]), 0, 'not found with the default search');
    assert.equal(lastError(), 126);
    assert.equal(argBytesOf(fns.SetDllDirectoryW), 4);
    assert.equal(fns.SetDllDirectoryA.handler([0x200]), 1);
    asked.length = 0;
    assert.equal(fns.LoadLibraryA.handler([0x100]), 0x10000000);
    assert.deepEqual(asked, ['engine.dll', 'D:\\Game\\bin\\engine.dll'],
        'the usual search first, then the directory');
    assert.equal(await fns.LoadLibraryA.handler([0x300]), 0x20000000, 'a load that waits');
    asked.length = 0;
    assert.equal(fns.LoadLibraryA.handler([0x400]), 0);
    assert.deepEqual(asked, ['C:\\Other\\engine.dll'], 'a path is not searched for');

    assert.equal(fns.SetDllDirectoryW.handler([0]), 1);
    asked.length = 0;
    assert.equal(fns.LoadLibraryA.handler([0x100]), 0);
    assert.deepEqual(asked, ['engine.dll'], 'NULL puts the default search back');
});

test('GetDllDirectory answers as the path calls do', ()=>{
    const bytes = new Uint8Array(0x400);
    const { host, say, use } = hostFor();
    use(bytes);
    const fns = createModuleFunctions(host);
    assert.equal(argBytesOf(fns.GetDllDirectoryA), 8);
    assert.equal(fns.GetDllDirectoryA.handler([16, 0x100]), 0, 'none set: an empty string');
    assert.equal(bytes[0x100], 0);
    say(0x10, 'C:\\Libs');
    fns.SetDllDirectoryA.handler([0x10]);
    bytes.fill(0x41, 0x100, 0x110);
    assert.equal(fns.GetDllDirectoryA.handler([0, 0x100]), 8, 'no room: the size needed');
    assert.equal(bytes[0x100], 0x41, 'and nothing written');
    assert.equal(fns.GetDllDirectoryA.handler([4, 0x100]), 8, 'too small: the size needed');
    assert.equal(bytes[0x100], 0, 'and an empty string');
    bytes.fill(0x41, 0x200, 0x210);
    assert.equal(fns.GetDllDirectoryW.handler([7, 0x200]), 8);
    assert.deepEqual([bytes[0x200], bytes[0x201], bytes[0x202]], [0, 0, 0x41]);
    assert.equal(fns.GetDllDirectoryA.handler([8, 0x100]), 7);
    assert.equal(String.fromCharCode(...bytes.subarray(0x100, 0x108)), 'C:\\Libs\0');
    assert.equal(fns.GetDllDirectoryW.handler([8, 0x200]), 7);
    assert.equal(String.fromCharCode(...new Uint16Array(bytes.slice(0x200, 0x210).buffer)),
        'C:\\Libs\0');
});

test('K32EnumProcessModules hands out the image first and the bytes all of them take', ()=>{
    const { host, lastError, written } = hostFor({
        lookup: { 'game.exe': 0x400000, 'engine.dll': 0x10000000 },
    });
    const fns = createModuleFunctions({
        ...host,
        list: ()=>[
            { base: 0x400000, name: 'game.exe', path: 'C:\\App\\game.exe' },
            { base: 0x10000000, name: 'engine.dll', path: 'C:\\App\\engine.dll' },
        ],
    });
    const u32 = (/** @type {number} */ address, at = 0)=>host.guest.u32(address + at);
    const enumerate = fns.K32EnumProcessModules;
    assert.equal(argBytesOf(enumerate), 16);
    // The sizing call: nothing fits, the whole is still said.
    assert.equal(enumerate.handler([0xffffffff, 0x500, 0, 0x600]), 1);
    assert.equal(written.has(0x500), false);
    assert.equal(u32(0x600), 8);
    assert.equal(enumerate.handler([0xffffffff, 0x500, 4, 0x600]), 1);
    assert.equal(written.get(0x500)?.length, 4);
    assert.equal(u32(0x500), 0x400000);
    assert.equal(enumerate.handler([0xffffffff, 0x500, 8, 0x600]), 1);
    assert.deepEqual([u32(0x500), u32(0x500, 4)], [0x400000, 0x10000000]);
    assert.equal(enumerate.handler([0xffffffff, 0x500, 8, 0]), 0);
    assert.equal(lastError(), 998, 'ERROR_NOACCESS');
});

test('a 64-bit process\'s module handles are quadwords, EnumProcessModulesEx\'s as its own', ()=>{
    const { host, plant } = hostFor({ lookup: { 'game.exe': 0x400000 } }, 8);
    const fns = createModuleFunctions({
        ...host,
        pointerSize: 8,
        list: ()=>[{ base: 0x400000, name: 'game.exe', path: 'C:\\App\\game.exe' },
            { base: 0x10000000, name: 'engine.dll', path: 'C:\\App\\engine.dll' }],
    });
    const u32 = (/** @type {number} */ address, at = 0)=>host.guest.u32(address + at);
    for (const name of /** @type {const} */ (['K32EnumProcessModules', 'K32EnumProcessModulesEx']))
    {
        plant(0x500, new Uint8Array(16).fill(0xcc));
        assert.equal(fns[name].handler([0xffffffff, 0x500, 16, 0x600, 3]), 1);
        assert.equal(u32(0x600), 16, `${name}: two handles of eight bytes`);
        assert.deepEqual([0, 4, 8, 12].map(at=>u32(0x500, at)), [0x400000, 0, 0x10000000, 0]);
    }
});

for (const width of /** @type {(4 | 8)[]} */ ([4, 8]))
{
    test(`psapi answers for the process it is handed, ${width * 8}-bit`, async()=>{
        const { host, lastError } = hostFor({ lookup: {} }, width);
        const [OWN, CHILD, QUERY_ONLY] = [0xffffffff, 0x80, 0x84];
        const ERROR_ACCESS_DENIED = 5;
        const ERROR_NOACCESS = 998;
        const fns = createModuleFunctions({
            ...host,
            pointerSize: width,
            list: ()=>[{ base: 0x400000, name: 'parent.exe', path: 'C:\\App\\parent.exe' }],
            processTarget: process=>(process === OWN ? { here: true }
                : process === CHILD ? { child: {} } : { error: ERROR_ACCESS_DENIED }),
            askChild: ()=>Promise.resolve({ result: 1, error: null, outs: [], modules: [
                { base: 0x500000, size: 0x3000, path: 'C:\\App\\child.exe', entry: 0x501000 }] }),
        });
        const [LIST, NEEDED, INFO] = [0x500, 0x600, 0x700];
        assert.equal(await fns.K32EnumProcessModules.handler([CHILD, LIST, 2 * width, NEEDED]), 1);
        assert.deepEqual([host.guest.ptr(LIST), host.guest.u32(NEEDED)], [0x500000, width]);
        assert.equal(await fns.K32GetModuleBaseNameA.handler([CHILD, 0x500000, LIST, 64]), 9);
        assert.equal(host.guest.cstr(LIST, 64), 'child.exe');
        assert.equal(await fns.K32GetModuleInformation.handler([CHILD, 0, INFO, 3 * width]), 1);
        assert.deepEqual([host.guest.ptr(INFO), host.guest.u32(INFO + width),
            host.guest.ptr(INFO + 2 * width)], [0x500000, 0x3000, 0x501000]);

        assert.equal(fns.K32EnumProcessModules.handler([QUERY_ONLY, 0, 0, NEEDED]), 0);
        assert.equal(lastError(), ERROR_ACCESS_DENIED);
        // The handles are written before the count that has nowhere to go.
        assert.equal(fns.K32EnumProcessModules.handler([OWN, LIST, width, 0]), 0);
        assert.deepEqual([lastError(), host.guest.ptr(LIST)], [ERROR_NOACCESS, 0x400000]);
        host.setLastError(0);
        assert.equal(fns.K32EnumProcessModules.handler([OWN, 0, width, NEEDED]), 0);
        assert.equal(lastError(), ERROR_NOACCESS);
        assert.equal(fns.K32EnumProcessModulesEx.handler([OWN, LIST, width, NEEDED, 0x400]), 0);
        assert.equal(lastError(), 87, 'ERROR_INVALID_PARAMETER');
        assert.equal(fns.K32EnumProcessModulesEx.handler([OWN, LIST, width, NEEDED, 1]), 1);
        assert.equal(host.guest.u32(NEEDED), width === 8 ? 0 : 4, 'the 32-bit ones');
    });
}

test('K32GetModuleFileNameEx and K32GetModuleBaseName answer a path and its file name', ()=>{
    const { host, lastError, written } = hostFor({ lookup: { 'engine.dll': 0x10000000 } });
    const fns = createModuleFunctions({
        ...host,
        list: ()=>[{ base: 0x400000, name: 'speedDemo.exe', path: 'C:\\App\\speedDemo.exe' },
            { base: 0x10000000, name: 'engine.dll', path: 'C:\\App\\engine.dll' }],
    });
    /** The text written there and its terminator. @param {number} address */
    const ansi = address=>{
        const text = host.guest.cstr(address, 260);
        return host.guest.u8(address + text.length) === 0 ? `${text}\0` : text;
    };
    const image = [0xffffffff, 0, 0x500, 260];
    const engine = [0xffffffff, 0x10000000, 0x500, 260];
    assert.equal(fns.K32GetModuleFileNameExA.handler(image), 20);
    assert.equal(ansi(0x500), 'C:\\App\\speedDemo.exe\0');
    assert.equal(fns.K32GetModuleBaseNameA.handler(image), 13);
    assert.equal(ansi(0x500), 'speedDemo.exe\0');
    assert.equal(fns.K32GetModuleBaseNameA.handler(engine), 10);
    assert.equal(ansi(0x500), 'engine.dll\0');
    // Cut to the buffer, the terminator inside it.
    assert.equal(fns.K32GetModuleBaseNameA.handler([0xffffffff, 0x10000000, 0x500, 4]), 3);
    assert.equal(ansi(0x500), 'eng\0');
    assert.equal(fns.K32GetModuleBaseNameW.handler(engine), 10);
    const wide = written.get(0x500) ?? new Uint8Array(4);
    assert.deepEqual([...wide.subarray(0, 4)], [0x65, 0, 0x6e, 0]);
    assert.equal(fns.K32GetModuleFileNameExA.handler([0xffffffff, 0x20000000, 0x500, 260]), 0);
    assert.equal(lastError(), 6, 'ERROR_INVALID_HANDLE');
});

test('DelayLoadFailureHook offers no stand-in, leaving the delay-load helper to raise', ()=>{
    const fns = /** @type {any} */ (createModuleFunctions(hostFor().host));
    assert.equal(argBytesOf(fns.DelayLoadFailureHook), 8);
    assert.equal(fns.DelayLoadFailureHook.handler([0x1000, 0x2000]), 0);
});

test('K32GetMappedFileName names the image an address lies in, as the object manager does', ()=>{
    // A DRM wrapper resolves psapi's GetMappedFileNameA and checks its own
    // image with it; without the export it gave up on starting the game.
    const { host, lastError, plant, written } = hostFor();
    const image = new Uint8Array(0x400);
    const view = new DataView(image.buffer);
    view.setUint32(0x3c, 0x80, true);
    view.setUint32(0x80 + 24 + 56, 0x9000, true);
    plant(0x400000, image);
    const fns = createModuleFunctions({
        ...host,
        list: ()=>[{ base: 0x400000, name: 'gta-vc.exe', path: 'C:\\App\\gta-vc.exe' }],
        nativePath: path=>`\\Device\\HarddiskVolume1${path.slice(2)}`,
    });
    const wanted = '\\Device\\HarddiskVolume1\\App\\gta-vc.exe';
    assert.equal(argBytesOf(fns.K32GetMappedFileNameA), 16);
    assert.equal(fns.K32GetMappedFileNameA.handler([0xffffffff, 0x401234, 0x500, 260]),
        wanted.length);
    assert.equal(String.fromCharCode(...written.get(0x500) ?? []).replace(/\0$/, ''), wanted);
    assert.equal(fns.K32GetMappedFileNameW.handler([0xffffffff, 0x408fff, 0x500, 260]),
        wanted.length, 'the last byte of the image');
    assert.equal(fns.K32GetMappedFileNameA.handler([0xffffffff, 0x409000, 0x500, 260]), 0,
        'past SizeOfImage');
    assert.equal(lastError(), 59, 'ERROR_UNEXP_NET_ERR: no file is mapped there');
    assert.equal(fns.K32GetMappedFileNameW.handler([0x44, 0x401234, 0x500, 260]), 0);
    assert.equal(lastError(), 6, 'another process\'s memory: ERROR_INVALID_HANDLE');
    assert.equal(fns.K32GetMappedFileNameA.handler([0xffffffff, 0x401234, 0x500, 0]), 0);
    assert.equal(lastError(), 122, 'no room at all');
});

test('K32GetMappedFileName names one of the system\'s libraries by the folder it is in', ()=>{
    // A library the engine makes has no file of its own: it is where
    // GetModuleFileName says it is, as ntdll's test reads it.
    const { host, plant, written } = hostFor();
    const image = new Uint8Array(0x400);
    const view = new DataView(image.buffer);
    view.setUint32(0x3c, 0x80, true);
    view.setUint32(0x80 + 24 + 56, 0x2000, true);
    plant(0x7c900000, image);
    const fns = createModuleFunctions({
        ...host,
        list: ()=>[{ base: 0x7c900000, name: 'ntdll.dll' }],
        nativePath: path=>`\\Device\\HarddiskVolume1${path.slice(2)}`,
    });
    const wanted = '\\Device\\HarddiskVolume1\\Windows\\System32\\ntdll.dll';
    assert.equal(fns.K32GetMappedFileNameA.handler([0xffffffff, 0x7c9004d2, 0x500, 260]),
        wanted.length);
    assert.equal(String.fromCharCode(...written.get(0x500) ?? []).replace(/\0$/, ''), wanted);
});

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import {
    createSpawner, createSpawnFunctions, writeThroughProtection,
} from './spawn.js';
import { pagesBy } from './page-state.fixture.js';
import { createProcessTable } from '../../kernel/internal/processes.js';
import { VIRTUAL_READ, VIRTUAL_WRITE } from './cross-process.js';
import { argBytesOf } from '../../../system/signature.js';

const ERROR_SUCCESS = 0;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_INVALID_HANDLE = 6;
const CREATE_SUSPENDED = 0x00000004;
const CURRENT_PROCESS = 0xffffffff;
const WINEXEC_SUCCESS = 33;

/**
 * The kernel's process records as its api hands them: the table, a process
 * of the run found by id and a child's exit recorded.
 *
 * @param {ReturnType<typeof createProcessTable>} table
 */
const processesOf = table=>({
    ...table,
    /** @param {number} id */
    find: id=>table.all().find(record=>record.id === id) ?? null,
    /** @param {any} record @param {number} code */
    finish: (record, code)=>{
        record.exitCode = code >>> 0;
        record.completed = true;
    },
});

/**
 * @param {Object} [options]
 * @param {string[]} [options.files]  Paths on the volume. Matched by fold, the
 *        way the real volume matches them.
 * @param {string} [options.imagePath]
 * @param {string} [options.cwd]  The current directory a relative name is taken
 *        against, as the volume takes it.
 * @param {string[]} [options.directories]  Full paths that are directories.
 * @param {4 | 8} [options.width]  The process's pointers.
 */
function fakeHost({ files = [], imagePath = 'C:\\App\\launcher.exe', cwd = 'C:\\',
    directories = [], width = /** @type {4 | 8} */ (4) } = {})
{
    const bytes = new Uint8Array(0x2000);
    /** @type {number[]} */
    const errors = [];
    /** @type {any[]} */
    const requests = [];
    /** @type {Map<number, { type: string, object: any, access: number | null }>} */
    const handles = new Map();
    let nextHandle = 0x40;
    const present = new Set(files.map(path=>path.toLowerCase()));
    const folders = new Set(directories.map(path=>path.toLowerCase()));

    /** @param {string} path */
    const qualify = path=>(/^[A-Za-z]:[\\/]/.test(path) ? path : `${cwd}${path}`);

    return {
        bytes,
        errors,
        requests,
        handles,
        cwd,
        view: new DataView(bytes.buffer),
        kernel: {
            processes: processesOf(createProcessTable()),
            handles: {
                /**
                 * @param {string} type @param {any} object
                 * @param {number | null} [access]  null for every right
                 */
                open(type, object, access = null){
                    const handle = nextHandle;
                    nextHandle += 4;
                    handles.set(handle, { type, object, access });
                    return handle;
                },
                /** @param {number} handle @param {string} [type] */
                resolve(handle, type){
                    const held = handles.get(handle);
                    if (!held || (type && held.type !== type))
                    {
                        throw new Error(`bad handle ${handle}`);
                    }
                    return held.object;
                },
                /** @param {number} handle */
                close: handle=>handles.delete(handle),
                /** @param {number} handle */
                access: handle=>handles.get(handle)?.access ?? null,
            },
        },
        /** @param {number} address @param {number} length */
        guest: guestOver(bytes, width),
        /** @param {number} code */
        setLastError: code=>errors.push(code),
        /** @param {string} path */
        stat: path=>(present.has(qualify(path).toLowerCase())
            ? { exists: true, isDirectory: false }
            : folders.has(qualify(path).toLowerCase()) ? { exists: true, isDirectory: true }
                : null),
        resolve: qualify,
        imagePath: ()=>imagePath,
        /** @param {any} request */
        spawned: (/** @type {any} */ request)=>requests.push(request),
    };
}

/** @param {any} host @param {number} at @param {string} text */
function putAnsi(host, at, text){
    for (let index = 0; index < text.length; index++)
    {
        host.bytes[at + index] = text.charCodeAt(index);
    }
    host.bytes[at + text.length] = 0;
    return at;
}

/** @param {any} host @param {number} at @param {string} text */
function putWide(host, at, text){
    for (let index = 0; index < text.length; index++)
    {
        host.bytes[at + index * 2] = text.charCodeAt(index) & 0xff;
        host.bytes[at + index * 2 + 1] = text.charCodeAt(index) >>> 8;
    }
    host.bytes[at + text.length * 2] = 0;
    host.bytes[at + text.length * 2 + 1] = 0;
    return at;
}

/**
 * The child that is to take this process's place, asserted to be there. Every
 * test below reads a field off it, and a null would report as a type error
 * rather than as the recording having failed.
 *
 * @param {any} host
 * @param {{ suspended?: boolean }} [options]  Read a child that is not pending yet.
 */
function pending(host, options){
    const child = options?.suspended
        ? host.kernel.processes.all()[0]
        : host.kernel.processes.pending();
    assert.ok(child, 'a child was recorded');
    return child;
}

test('a child is found however the caller spelled its name', ()=>{
    // Win32 paths do not distinguish case and the names in a bundle do. A
    // launcher naming `war3.exe` for an entry stored as `War3.exe` used to fall
    // through to the manifest's entry point -- itself -- and loop for ever.
    const host = fakeHost({ files: ['C:\\App\\War3.exe'] });
    const fns = createSpawnFunctions(host);

    assert.equal(fns.CreateProcessA.handler(
        [putAnsi(host, 0x100, 'war3.exe'), 0, 0, 0, 0, 0, 0, 0, 0, 0]), 1);
    // The caller's spelling is what travels on, because every lookup after this
    // folds case too. What matters is that the lookup found the entry at all
    // rather than falling through to whatever the manifest names.
    assert.equal(pending(host).imagePath, 'C:\\App\\war3.exe');
});

test('a bare name is looked for beside the program that asked for it', ()=>{
    const host = fakeHost({
        files: ['C:\\App\\child.exe'], imagePath: 'C:\\App\\launcher.exe',
    });
    const fns = createSpawnFunctions(host);

    assert.equal(fns.CreateProcessA.handler(
        [putAnsi(host, 0x100, 'child.exe'), 0, 0, 0, 0, 0, 0, 0, 0, 0]), 1);
    assert.equal(pending(host).imagePath, 'C:\\App\\child.exe');
});

test('a child is recorded with a full path, however the caller spelled it', ()=>{
    // Everything downstream reads a location off the child's image -- the
    // directory it starts in, first of all -- and reads it against the child. A
    // bare name left relative puts the child wherever the next program happens
    // to look, which is not where the file is.
    const host = fakeHost({
        files: ['C:\\App\\setup.exe'], imagePath: 'C:\\Other\\sfx.exe', cwd: 'C:\\App\\',
    });
    const fns = createSpawnFunctions(host);

    assert.equal(fns.CreateProcessA.handler(
        [putAnsi(host, 0x100, 'setup.exe'), 0, 0, 0, 0, 0, 0, 0, 0, 0]), 1);
    assert.equal(pending(host).imagePath, 'C:\\App\\setup.exe');
    assert.equal(pending(host).commandLine, '"C:\\App\\setup.exe"',
        'and the line composed for it names the same full path');
});

test('CreateProcess refuses a malformed name before it looks for a file', ()=>{
    // Wine's kernel32 test_CommandLine: what Windows answers to each spelling.
    const ERROR_PATH_NOT_FOUND = 3;
    const ERROR_INVALID_PARAMETER = 87;
    const host = fakeHost({ files: ['C:\\App\\child.exe'] });
    const fns = createSpawnFunctions(host);
    /** @param {number} application @param {string} line */
    const refusal = (application, line)=>{
        assert.equal(fns.CreateProcessA.handler(
            [application, putAnsi(host, 0x200, line), 0, 0, 0, 0, 0, 0, 0, 0]), 0, line);
        return host.errors.at(-1);
    };

    assert.equal(refusal(putAnsi(host, 0x100, ''), 'child.exe'), ERROR_PATH_NOT_FOUND,
        'an empty application name, as against none');
    assert.equal(refusal(putAnsi(host, 0x100, ''), ''), ERROR_PATH_NOT_FOUND);
    for (const line of ['', ' ', ' child.exe', '\tchild.exe', '""', '" "'])
    {
        assert.equal(refusal(0, line), ERROR_INVALID_PARAMETER, JSON.stringify(line));
    }
    // Blanks inside the quotes but before the name are part of it.
    for (const line of ['"\t"', '" child.exe"', '"\tchild.exe"', '"child\t"'])
    {
        assert.equal(refusal(0, line), ERROR_FILE_NOT_FOUND, JSON.stringify(line));
    }
    assert.equal(host.kernel.processes.all().length, 0, 'and none of them started anything');

    // A refusal, and a file not there, leave nothing in PROCESS_INFORMATION.
    for (const line of [' child.exe', 'missing.exe'])
    {
        host.bytes.fill(0x0a, 0x300, 0x310);
        assert.equal(fns.CreateProcessA.handler(
            [0, putAnsi(host, 0x200, line), 0, 0, 0, 0, 0, 0, 0, 0x300]), 0);
        assert.deepEqual([...host.bytes.subarray(0x300, 0x310)], new Array(16).fill(0), line);
    }

    // Trailing spaces inside the quotes are not, and .exe is still added.
    assert.equal(fns.CreateProcessA.handler(
        [0, putAnsi(host, 0x200, '"child " /s'), 0, 0, 0, 0, 0, 0, 0, 0]), 1);
    assert.equal(pending(host).imagePath, 'C:\\App\\child.exe');
});

test('QueryFullProcessImageName answers this process\'s image and a child\'s', ()=>{
    // Wine's kernel32 test_QueryFullProcessImageNameA/W.
    const ERROR_INVALID_PARAMETER = 87;
    const ERROR_INSUFFICIENT_BUFFER = 122;
    const host = fakeHost({ files: ['C:\\App\\child.exe'] });
    const fns = /** @type {Record<string, any>} */ (createSpawnFunctions(host));
    const view = new DataView(host.bytes.buffer);
    const own = 'C:\\App\\launcher.exe';
    /** @param {string} name @param {number[]} args @param {number} room */
    const ask = (name, args, room)=>{
        view.setUint32(0x300, room, true);
        return fns[name].handler([...args.slice(0, 2), args[2], 0x300]);
    };
    const ansi = ()=>new TextDecoder().decode(host.bytes.subarray(0x400,
        host.bytes.indexOf(0, 0x400)));

    assert.equal(ask('QueryFullProcessImageNameA', [CURRENT_PROCESS, 0, 0x400], 260), 1);
    assert.equal(ansi(), own);
    assert.equal(view.getUint32(0x300, true), own.length, 'the length without the terminator');

    assert.equal(ask('QueryFullProcessImageNameW', [CURRENT_PROCESS, 0, 0x600], 260), 1);
    let wide = '';
    for (let at = 0x600; view.getUint16(at, true) !== 0; at += 2)
    {
        wide += String.fromCharCode(view.getUint16(at, true));
    }
    assert.equal(wide, own);

    host.bytes.fill(0x41, 0x400, 0x410);
    host.bytes[0x410] = 0;
    assert.equal(ask('QueryFullProcessImageNameA', [CURRENT_PROCESS, 0, 0x400], own.length), 0,
        'no room for the terminator');
    assert.equal(host.errors.at(-1), ERROR_INSUFFICIENT_BUFFER);
    assert.equal(view.getUint32(0x300, true), own.length, 'the size left as it was');
    assert.equal(ansi(), 'A'.repeat(16), 'and the buffer');
    assert.equal(ask('QueryFullProcessImageNameW', [CURRENT_PROCESS, 0, 0], 0), 0);
    assert.equal(host.errors.at(-1), ERROR_INSUFFICIENT_BUFFER);
    assert.equal(ask('QueryFullProcessImageNameA', [CURRENT_PROCESS, 0, 0], 1024), 0);
    assert.equal(host.errors.at(-1), ERROR_INVALID_PARAMETER, 'room, and nowhere to put it');
    assert.equal(ask('QueryFullProcessImageNameW', [CURRENT_PROCESS, 2, 0x600], 260), 0);
    assert.equal(host.errors.at(-1), ERROR_INVALID_PARAMETER, 'a flag that is not one');
    assert.equal(ask('QueryFullProcessImageNameA', [0x999, 0, 0x400], 260), 0);
    assert.equal(host.errors.at(-1), ERROR_INVALID_HANDLE);

    fns.CreateProcessA.handler([putAnsi(host, 0x100, 'child.exe'), 0, 0, 0, 0, 0, 0, 0, 0, 0x200]);
    const child = view.getUint32(0x200, true);
    assert.equal(ask('QueryFullProcessImageNameA', [child, 0, 0x400], 260), 1);
    assert.equal(ansi(), 'C:\\App\\child.exe');
    assert.equal(argBytesOf(fns.QueryFullProcessImageNameW), 16);

    // A handle OpenProcess gave for this process's own id is this process, though
    // the run's record of it carries no image.
    /** @type {any} */ (host.kernel.processes).find = (/** @type {number} */ id)=>
        (id === 0x1000 ? { id, kind: 'process' } : undefined);
    const limited = fns.OpenProcess.handler([0x1000, 0, 0x1000]);
    assert.equal(ask('QueryFullProcessImageNameA', [limited, 0, 0x400], 260), 1);
    assert.equal(ansi(), own);
    const terminate = fns.OpenProcess.handler([0x0001, 0, 0x1000]);
    assert.equal(ask('QueryFullProcessImageNameA', [terminate, 0, 0x400], 260), 0);
    assert.equal(host.errors.at(-1), 5, 'neither query right: ERROR_ACCESS_DENIED');
});

test('GetProcessImageFileName answers the image by its volume\'s device', ()=>{
    // Wine's psapi test_GetProcessImageFileName.
    const ERROR_INSUFFICIENT_BUFFER = 122;
    const host = /** @type {any} */ (fakeHost());
    host.nativePath = (/** @type {string} */ path)=>`\\Device\\HarddiskVolume1${path.slice(2)}`;
    const fns = /** @type {Record<string, any>} */ (createSpawnFunctions(host));
    const native = '\\Device\\HarddiskVolume1\\App\\launcher.exe';
    assert.equal(argBytesOf(fns.K32GetProcessImageFileNameA), 12);
    assert.equal(fns.K32GetProcessImageFileNameA.handler([CURRENT_PROCESS, 0x400, 260]),
        native.length, 'the characters, without the terminator');
    assert.equal(new TextDecoder().decode(host.bytes.subarray(0x400, 0x400 + native.length + 1)),
        `${native}\0`);
    assert.equal(fns.K32GetProcessImageFileNameW.handler([CURRENT_PROCESS, 0x600, 260]),
        native.length);
    assert.equal(host.bytes[0x600], 0x5c, 'an NT path');
    assert.equal(fns.K32GetProcessImageFileNameW.handler([CURRENT_PROCESS, 0, 0]), 0);
    assert.equal(host.errors.at(-1), ERROR_INSUFFICIENT_BUFFER);
    assert.equal(fns.K32GetProcessImageFileNameA.handler([0, 0x400, 260]), 0);
    assert.equal(host.errors.at(-1), ERROR_INVALID_HANDLE);
});

test('PROCESS_NAME_NATIVE names the image by its volume\'s device, as the drives say', ()=>{
    // Wine's kernel32 test_QueryFullProcessImageNameA/W, with the native flag.
    const host = /** @type {any} */ (fakeHost());
    /** @type {string[]} */
    const asked = [];
    host.nativePath = (/** @type {string} */ path)=>{
        asked.push(path);
        return `\\Device\\HarddiskVolume1${path.slice(2)}`;
    };
    const fns = /** @type {Record<string, any>} */ (createSpawnFunctions(host));
    const view = new DataView(host.bytes.buffer);
    view.setUint32(0x300, 260, true);
    assert.equal(fns.QueryFullProcessImageNameA.handler([CURRENT_PROCESS, 1, 0x400, 0x300]), 1);
    const native = '\\Device\\HarddiskVolume1\\App\\launcher.exe';
    assert.equal(new TextDecoder().decode(host.bytes.subarray(0x400, 0x400 + native.length)),
        native);
    assert.equal(view.getUint32(0x300, true), native.length);
    assert.deepEqual(asked, ['C:\\App\\launcher.exe']);

    // A path no drive holds has no native name.
    host.nativePath = ()=>null;
    view.setUint32(0x300, 260, true);
    assert.equal(fns.QueryFullProcessImageNameA.handler([CURRENT_PROCESS, 1, 0x400, 0x300]), 0);
    assert.equal(host.errors.at(-1), 50);
});

test('the child is handed the STARTUPINFO its parent gave, a NULL desktop the parent\'s', ()=>{
    // Wine's kernel32 test_Startup reads it back in the child.
    const host = /** @type {any} */ (fakeHost({ files: ['C:\\App\\child.exe'] }));
    host.startup = ()=>({ desktop: 'winsta0\\default' });
    const fns = createSpawnFunctions(host);
    const view = new DataView(host.bytes.buffer);
    view.setUint32(0x400, 68, true);
    view.setUint32(0x400 + 12, putAnsi(host, 0x500, 'I\'m the title string'), true);
    view.setUint32(0x400 + 16, 0x34343434, true);
    view.setUint32(0x400 + 44, 1, true);
    view.setUint16(0x400 + 48, 1, true);

    assert.equal(fns.CreateProcessA.handler(
        [putAnsi(host, 0x100, 'child.exe'), 0, 0, 0, 0, 0, 0, 0, 0x400, 0]), 1);
    const { startup } = host.kernel.processes.all()[0];
    assert.equal(startup.title, 'I\'m the title string');
    assert.equal(startup.desktop, 'winsta0\\default', 'none named: the parent\'s own');
    assert.equal(startup.x, 0x34343434);
    assert.equal(startup.flags, 1);
    assert.equal(startup.showWindow, 1);
    assert.equal(host.kernel.processes.all()[0].parentId, host.processId ?? 0,
        'and the process that started it');

    view.setUint32(0x400 + 12, putWide(host, 0x600, 'wide'), true);
    assert.equal(fns.CreateProcessW.handler(
        [putWide(host, 0x100, 'child.exe'), 0, 0, 0, 0, 0, 0, 0, 0x400, 0]), 1);
    assert.equal(host.kernel.processes.all()[1].startup.title, 'wide', 'read in the call\'s width');
    assert.equal(fns.CreateProcessA.handler(
        [putAnsi(host, 0x100, 'child.exe'), 0, 0, 0, 0, 0, 0, 0, 0, 0]), 1);
    assert.equal(host.kernel.processes.all()[2].startup, null, 'no STARTUPINFO, nothing handed');
});

test('the child\'s environment is the block its parent handed, or the parent\'s own', ()=>{
    // Wine's kernel32 test_Environment.
    const host = /** @type {any} */ (fakeHost({ files: ['C:\\App\\child.exe'] }));
    host.environment = ()=>({ PATH: 'C:\\WINDOWS', FOO: 'set by the parent' });
    const fns = createSpawnFunctions(host);
    const block = '=C:=C:\\FOO\\BAR\0PATH=C:\\MY\\OWN\\DIR\0FOO=BAR\0EMPTY=\0\0';
    putAnsi(host, 0x700, block.slice(0, -1));
    const childOf = (/** @type {number} */ at)=>host.kernel.processes.all()[at].environment;

    fns.CreateProcessA.handler([putAnsi(host, 0x100, 'child.exe'), 0, 0, 0, 0, 0, 0x700, 0, 0, 0]);
    assert.deepEqual(childOf(0), { '=C:': 'C:\\FOO\\BAR', PATH: 'C:\\MY\\OWN\\DIR', FOO: 'BAR',
        EMPTY: '' }, 'the per-drive directory\'s name begins with its \'=\'');

    // CreateProcessW reads an ANSI block unless told the block is wide.
    fns.CreateProcessW.handler([putWide(host, 0x100, 'child.exe'), 0, 0, 0, 0, 0, 0x700, 0, 0, 0]);
    assert.equal(childOf(1).FOO, 'BAR');
    putWide(host, 0x900, 'FOO=wide');
    host.bytes[0x900 + 18] = 0;
    host.bytes[0x900 + 19] = 0;
    fns.CreateProcessW.handler([putWide(host, 0x100, 'child.exe'), 0, 0, 0, 0, 0x400, 0x900, 0, 0,
        0]);
    assert.deepEqual(childOf(2), { FOO: 'wide' }, 'CREATE_UNICODE_ENVIRONMENT');

    fns.CreateProcessA.handler([putAnsi(host, 0x100, 'child.exe'), 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    assert.equal(childOf(3).FOO, 'set by the parent', 'no block: the parent\'s variables now');
});

test('a name with no extension gets .exe, as CreateProcess gives it', ()=>{
    const host = fakeHost({ files: ['C:\\App\\setup.exe'] });
    const fns = createSpawnFunctions(host);

    assert.equal(fns.CreateProcessA.handler(
        [putAnsi(host, 0x100, 'setup'), 0, 0, 0, 0, 0, 0, 0, 0, 0]), 1);
    assert.equal(pending(host).imagePath, 'C:\\App\\setup.exe');
});

test('an unquoted command line with a space in the path still finds the image', ()=>{
    // `C:\Program Files\Setup.exe /S` could be `C:\Program` with three
    // arguments. Windows tries each prefix in turn, and so does this -- without
    // it, every unquoted path containing a space names nothing.
    const host = fakeHost({ files: ['C:\\Program Files\\Setup.exe'] });
    const fns = createSpawnFunctions(host);

    assert.equal(fns.WinExec.handler(
        [putAnsi(host, 0x100, 'C:\\Program Files\\Setup.exe /S'), 0]), WINEXEC_SUCCESS);
    assert.equal(pending(host).imagePath, 'C:\\Program Files\\Setup.exe');
});

test('a quoted first token is taken whole and needs no guessing', ()=>{
    const host = fakeHost({ files: ['C:\\App\\Frozen Throne.exe'] });
    const fns = createSpawnFunctions(host);

    assert.equal(fns.WinExec.handler(
        [putAnsi(host, 0x100, '"C:\\App\\Frozen Throne.exe" -launch'), 0]), WINEXEC_SUCCESS);
    assert.equal(pending(host).imagePath, 'C:\\App\\Frozen Throne.exe');
});

test('a command line we compose ourselves quotes argv[0]', ()=>{
    // A child is handed one string, and its argv[0] ends at the first space.
    // Unquoted, a launcher that strips argv[0] to build its next command line
    // keeps the tail of its own path and re-appends it every restart.
    const host = fakeHost({ files: ['C:\\App\\Frozen Throne.exe'] });
    const fns = createSpawnFunctions(host);

    fns.CreateProcessA.handler(
        [putAnsi(host, 0x100, 'C:\\App\\Frozen Throne.exe'), 0, 0, 0, 0, 0, 0, 0, 0, 0]);

    assert.equal(pending(host).commandLine,
        '"C:\\App\\Frozen Throne.exe"');
});

test('a command line the caller gave is passed through untouched', ()=>{
    const host = fakeHost({ files: ['C:\\App\\war3.exe'] });
    const fns = createSpawnFunctions(host);

    fns.CreateProcessA.handler([
        putAnsi(host, 0x100, 'C:\\App\\war3.exe'),
        putAnsi(host, 0x200, 'war3.exe -opengl'),
        0, 0, 0, 0, 0, 0, 0, 0,
    ]);

    assert.equal(pending(host).commandLine, 'war3.exe -opengl');
});

test('PROCESS_INFORMATION comes back filled in with usable handles', ()=>{
    const host = fakeHost({ files: ['C:\\App\\child.exe'] });
    const fns = createSpawnFunctions(host);
    const information = 0x300;

    assert.equal(fns.CreateProcessA.handler(
        [putAnsi(host, 0x100, 'child.exe'), 0, 0, 0, 0, 0, 0, 0, 0, information]), 1);
    assert.deepEqual(host.errors, [ERROR_SUCCESS]);

    const child = pending(host);
    assert.equal(host.view.getUint32(information + 0, true), child.handle);
    assert.equal(host.view.getUint32(information + 4, true), child.threadHandle);
    assert.equal(host.view.getUint32(information + 8, true), child.id);
    assert.equal(host.view.getUint32(information + 12, true), child.threadId);

    assert.equal(host.kernel.handles.resolve(child.handle, 'process'), child);
    assert.equal(host.kernel.handles.resolve(child.threadHandle, 'process-thread').process, child,
        'the child\'s first thread');
});

test('a 64-bit process\'s PROCESS_INFORMATION has its handles eight bytes wide', ()=>{
    // processthreadsapi.h under _WIN64: hProcess 0, hThread 8, the ids at 16
    // and 20, 24 bytes in all, the handles' high halves zero.
    const host = fakeHost({ files: ['C:\\App\\child.exe'], width: 8 });
    const fns = createSpawnFunctions(host);
    const information = 0x300;
    host.bytes.fill(0xee, information, information + 24);
    assert.equal(fns.CreateProcessA.handler(
        [putAnsi(host, 0x100, 'child.exe'), 0, 0, 0, 0, 0, 0, 0, 0, information]), 1);
    const child = pending(host);
    assert.deepEqual([0, 4, 8, 12, 16, 20].map(at=>host.view.getUint32(information + at, true)),
        [child.handle, 0, child.threadHandle, 0, child.id, child.threadId]);
});

test('OpenProcess finds the program itself, its children and the run\'s other processes', ()=>{
    const host = fakeHost({ files: ['C:\\App\\child.exe'] });
    const fns = createSpawnFunctions(host);
    const ERROR_INVALID_PARAMETER = 87;
    const PROCESS_ALL_ACCESS = 0x1f0fff;
    fns.CreateProcessA.handler([putAnsi(host, 0x100, 'child.exe'), 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const child = pending(host);

    assert.equal(argBytesOf(fns.OpenProcess), 12);
    const opened = fns.OpenProcess.handler([PROCESS_ALL_ACCESS, 0, child.id]);
    assert.notEqual(opened, 0);
    assert.notEqual(opened, child.handle, 'a handle of its own');
    assert.equal(host.kernel.handles.resolve(opened, 'process'), child);
    const itself = fns.OpenProcess.handler([PROCESS_ALL_ACCESS, 0, 0x1000]);
    assert.notEqual(itself, CURRENT_PROCESS, 'the program itself, by a real handle');
    assert.equal(host.kernel.handles.resolve(itself, 'process')?.current, true);
    assert.equal(fns.OpenProcess.handler([PROCESS_ALL_ACCESS, 0, 0x7777]), 0);
    assert.equal(host.errors.at(-1), ERROR_INVALID_PARAMETER);

    // A process of the run another process started, as the kernel finds it.
    const elsewhere = { id: 0x7778, exitCode: 259 };
    const kernel = /** @type {any} */ (host.kernel);
    kernel.processes.find = (/** @type {number} */ id)=>(id === elsewhere.id ? elsewhere : null);
    const beside = fns.OpenProcess.handler([PROCESS_ALL_ACCESS, 0, elsewhere.id]);
    assert.notEqual(beside, 0, 'a process beside it, not its child');
    assert.equal(host.kernel.handles.resolve(beside, 'process'), elsewhere);
});

test('an image that is not there is refused rather than recorded', ()=>{
    const host = fakeHost({ files: [] });
    const fns = createSpawnFunctions(host);

    assert.equal(fns.CreateProcessA.handler(
        [putAnsi(host, 0x100, 'missing.exe'), 0, 0, 0, 0, 0, 0, 0, 0, 0x300]), 0);
    assert.deepEqual(host.errors, [ERROR_FILE_NOT_FOUND]);
    assert.equal(host.kernel.processes.pending(), null);
    assert.equal(host.view.getUint32(0x300, true), 0, 'and nothing was written back');

    assert.equal(fns.WinExec.handler([putAnsi(host, 0x100, 'missing.exe'), 0]),
        ERROR_FILE_NOT_FOUND, 'WinExec answers below 32 with the error itself');
});

test('CREATE_SUSPENDED records the child for the run to start, its first thread held', ()=>{
    const host = fakeHost({ files: ['C:\\App\\child.exe'] });
    const fns = createSpawnFunctions(host);

    assert.equal(fns.CreateProcessA.handler(
        [putAnsi(host, 0x100, 'child.exe'), 0, 0, 0, 0, CREATE_SUSPENDED, 0, 0, 0, 0x300]), 1);
    assert.equal(host.kernel.processes.pending(), host.kernel.processes.all()[0]);
    assert.equal(host.kernel.processes.all()[0].suspended, true);
});

test('the wide spelling starts the same child as the narrow one', ()=>{
    const host = fakeHost({ files: ['C:\\App\\child.exe'] });
    const fns = createSpawnFunctions(host);

    assert.equal(fns.CreateProcessW.handler(
        [putWide(host, 0x100, 'child.exe'), 0, 0, 0, 0, 0, 0, 0, 0, 0]), 1);
    assert.equal(pending(host).imagePath, 'C:\\App\\child.exe');
});

/**
 * A host whose calls into a child are answered by `answer`, each one kept.
 *
 * @param {(call: any) => any} answer
 */
function askingHost(answer){
    const host = /** @type {any} */ (fakeHost({ files: ['C:\\App\\child.exe'] }));
    /** @type {any[]} */
    const asked = [];
    const caller = { name: 'caller' };
    /** @type {[any, number][]} */
    const errorsFor = [];
    Object.assign(host, {
        askChild: (/** @type {any} */ record, /** @type {any} */ call)=>{
            asked.push({ record, call });
            return Promise.resolve(answer(call));
        },
        currentThread: ()=>caller,
        setLastErrorFor: (/** @type {any} */ thread, /** @type {number} */ code)=>
            errorsFor.push([thread, code]),
    });
    return { host, asked, caller, errorsFor };
}

test('a write into a child is made in the child, and its answer comes back to the caller',
    async()=>{
        // A launcher hollowing its child: the bytes cross, the write is made
        // in the child over its own pages, made writable there where they
        // only execute (`process-memory.js`).
        const { host, asked, caller, errorsFor } = askingHost(()=>({ result: 0, error: null,
            outs: [null, null, null, null, null, new Uint8Array([3, 0, 0, 0, 0, 0, 0, 0])] }));
        const fns = createSpawnFunctions(host);
        fns.CreateProcessA.handler(
            [putAnsi(host, 0x100, 'child.exe'), 0, 0, 0, 0, CREATE_SUSPENDED, 0, 0, 0, 0x300]);
        const child = host.kernel.processes.all()[0];

        host.bytes.set([0x90, 0xcc, 0x90], 0x400);
        const written = fns.WriteProcessMemory.handler([child.handle, 0x401000, 0x400, 3, 0x500]);
        // Copied when asked, not viewed: the caller may write its buffer again.
        host.bytes[0x400] = 0xff;
        assert.equal(await written, 1);
        assert.equal(asked[0].record, child);
        assert.deepEqual(asked[0].call.call, VIRTUAL_WRITE);
        const [base, data, have, size, lift, out] = asked[0].call.args;
        assert.deepEqual([base, [...data.in], have, size, lift, out],
            [0x401000, [0x90, 0xcc, 0x90], 3, 3, 1, { out: 8 }],
            'room for a SIZE_T of a child of either width');
        assert.equal(host.view.getUint32(0x500, true), 3, 'the count the child wrote');
        assert.deepEqual(errorsFor, [], 'nothing set on the thread that asked');
        void caller;
    });

test('a child the run cannot reach is refused, and a handle that is none is invalid', ()=>{
    const host = fakeHost({ files: ['C:\\App\\child.exe'] });
    const fns = createSpawnFunctions(host);
    fns.CreateProcessA.handler(
        [putAnsi(host, 0x100, 'child.exe'), 0, 0, 0, 0, CREATE_SUSPENDED, 0, 0, 0, 0x300]);
    const child = host.kernel.processes.all()[0];
    assert.equal(fns.WriteProcessMemory.handler([child.handle, 0x401000, 0x400, 3, 0]), 0);
    assert.equal(host.errors.at(-1), 5, 'ERROR_ACCESS_DENIED');
    assert.equal(fns.ReadProcessMemory.handler([0x1234, 0x400, 0x800, 2, 0]), 0);
    assert.equal(host.errors.at(-1), ERROR_INVALID_HANDLE);
});

test('a write against this process writes memory, as it always did', ()=>{
    const host = fakeHost();
    const fns = createSpawnFunctions(host);
    host.bytes.set([1, 2, 3, 4], 0x400);

    assert.equal(fns.WriteProcessMemory.handler(
        [CURRENT_PROCESS, 0x600, 0x400, 4, 0]), 1);
    assert.deepEqual([...host.bytes.slice(0x600, 0x604)], [1, 2, 3, 4]);
});

test('a write into this process goes through code that only executes, and puts it back', ()=>{
    // A heap library replacing the C runtime's malloc writes a jump over its
    // first bytes, which lie in a region that is read and execute only;
    // Windows lifts the protection for the write. Nowhere mapped is refused.
    const bytes = new Uint8Array(0x100);
    /** @type {{ name: string, base: number, size: number, access: string }[]} */
    const regions = [{ name: 'msvcrt.dll', base: 0x40, size: 0x40, access: 'rx' },
        { name: 'data', base: 0x80, size: 0x40, access: 'rw' }];
    /** @type {string[]} */
    const changes = [];
    const memory = {
        find: (/** @type {number} */ address)=>regions.find(region=>address >= region.base
            && address < region.base + region.size),
        protect: (/** @type {string} */ name, /** @type {string} */ access)=>{
            changes.push(`${name} ${access}`);
            Object.assign(/** @type {any} */ (regions.find(region=>region.name === name)), { access });
        },
        writeBytes: (/** @type {number} */ address, /** @type {Uint8Array} */ data)=>{
            assert.ok(memory.find(address)?.access.includes('w'), 'written only while writable');
            bytes.set(data, address);
        },
    };
    assert.equal(writeThroughProtection(memory, 0x50, Uint8Array.of(0xe9, 1, 2, 3, 4)), true);
    assert.deepEqual([...bytes.subarray(0x50, 0x55)], [0xe9, 1, 2, 3, 4]);
    assert.deepEqual(changes, ['msvcrt.dll rwx', 'msvcrt.dll rx'], 'lifted, then put back');
    assert.equal(writeThroughProtection(memory, 0x90, Uint8Array.of(7)), true);
    assert.equal(changes.length, 2, 'a writable page is written as it is');
    assert.equal(writeThroughProtection(memory, 0x10, Uint8Array.of(7)), false, 'nothing there');
    assert.equal(writeThroughProtection(memory, 0x7e, Uint8Array.of(1, 2, 3, 4)), false,
        'running out of the region');

    /** @type {unknown[][]} */
    const copies = [];
    writeThroughProtection(memory, 0x50, 0x30, 8, (...args)=>copies.push(args));
    assert.deepEqual(copies, [[0x50, 0x30, 8, true]]);
    assert.equal(writeThroughProtection(memory, 0x7e, 0x30, 8, ()=>assert.fail('partial')), false);
    assert.throws(()=>writeThroughProtection(memory, 0x50, 0x30, 8, ()=>{
        throw Error('move failed');
    }), /move failed/);
    assert.equal(regions[0].access, 'rx');
    const host = fakeHost();
    /** @type {any} */ (host).patchMemory = (/** @type {number} */ address)=>address === 0x600;
    // The page at 0x0 is committed and writable, the one at 0x1000 not there.
    /** @type {any} */ (host).pageState = pagesBy(page=>(page === 0
        ? { state: 0x1000, protect: 0x04 } : { state: 0x10000, protect: 0 }));
    const fns = createSpawnFunctions(host);
    assert.equal(fns.WriteProcessMemory.handler([CURRENT_PROCESS, 0x600, 0x400, 4, 0]), 1);
    assert.equal(fns.WriteProcessMemory.handler([CURRENT_PROCESS, 0x1900, 0x400, 4, 0]), 0);
    assert.equal(host.errors.at(-1), 998, 'ERROR_NOACCESS');
});

test('a write against a handle that is not a process fails', ()=>{
    const host = fakeHost();
    const fns = createSpawnFunctions(host);

    assert.equal(fns.WriteProcessMemory.handler([0x1234, 0x600, 0x400, 4, 0]), 0);
    assert.deepEqual(host.errors, [ERROR_INVALID_HANDLE]);
});

test('every request is reported while the stack that made it still stands', ()=>{
    // A replacement erases the logs of the run that asked for it, so the record
    // has to leave this process at the moment of the call.
    const host = fakeHost({ files: ['C:\\App\\child.exe'] });
    const fns = createSpawnFunctions(host);

    fns.CreateProcessA.handler(
        [putAnsi(host, 0x100, 'child.exe'), 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    fns.WinExec.handler([putAnsi(host, 0x100, 'C:\\App\\child.exe'), 0]);

    assert.deepEqual(host.requests.map((/** @type {any} */ r)=>r.imagePath),
        ['C:\\App\\child.exe', 'C:\\App\\child.exe']);
});

test('argument sizes match what the guest compiled against', ()=>{
    const fns = createSpawnFunctions(fakeHost());

    assert.equal(argBytesOf(fns.CreateProcessA), 40);
    assert.equal(argBytesOf(fns.CreateProcessW), 40);
    assert.equal(argBytesOf(fns.WinExec), 8);
    assert.equal(argBytesOf(fns.WriteProcessMemory), 20);
});

test('the launcher every spelling shares finds one image and opens the handles', ()=>{
    // CreateProcess, WinExec and the shell's launch all resolve an image the same
    // way, because a program started through the shell has to be the one that was
    // named. A caller that asked to wait on the child needs a handle on it
    // whichever spelling started it, so the record carries one from the start.
    const host = fakeHost({
        files: ['C:\\App\\child.exe'], imagePath: 'C:\\App\\launcher.exe',
    });
    const spawner = createSpawner(host);

    assert.equal(spawner.imageOf('child.exe'), 'C:\\App\\child.exe',
        'a bare name is the one beside the program that asked');
    assert.equal(spawner.imageOf('C:\\App\\child.exe'), 'C:\\App\\child.exe');
    assert.equal(spawner.imageOf('missing.exe'), null);

    const made = spawner.launch('C:\\App\\child.exe', '"C:\\App\\child.exe" /s', 0);
    assert.equal(pending(host), made);
    assert.equal(made.commandLine, '"C:\\App\\child.exe" /s');
    assert.notEqual(made.handle, 0);
    assert.equal(host.kernel.handles.resolve(made.handle, 'process'), made);
    assert.equal(host.kernel.handles.resolve(made.threadHandle, 'process-thread').process, made);
    assert.deepEqual(host.requests.map((/** @type {any} */ r)=>r.imagePath),
        ['C:\\App\\child.exe'], 'and the request left the process as it was recorded');
});

test('an installer named oalinst.exe is a child like any other: it runs', ()=>{
    // No file name is answered for: the installer puts its runtime where it
    // puts it, and the process that started it finds it there.
    const host = fakeHost({ files: ['C:\\App\\oalinst.exe'] });
    const fns = createSpawnFunctions(host);

    assert.equal(fns.CreateProcessA.handler(
        [putAnsi(host, 0x100, 'oalinst.exe'), 0, 0, 0, 0, 0, 0, 0, 0, 0]), 1);
    const made = host.kernel.processes.all()[0];
    assert.equal(made.completed, false);
    assert.equal(host.kernel.processes.pending(), made, 'it is a process to run');

    const viaExec = fakeHost({ files: ['C:\\App\\oalinst.exe'] });
    assert.equal(createSpawnFunctions(viaExec).WinExec.handler(
        [putAnsi(viaExec, 0x100, 'oalinst.exe /s'), 0]), WINEXEC_SUCCESS);
    assert.equal(viaExec.kernel.processes.all()[0].completed, false);
});

test('the .NET Framework setup a title starts runs as the child it is', ()=>{
    // A game's installer starts the Framework's setup and waits for it: the
    // runtime is what that setup installs, so it runs.
    const host = fakeHost({ files: ['C:\\App\\_CommonRedist\\dotNetFx40_Full_x86_x64.exe'] });
    const fns = createSpawnFunctions(host);
    assert.equal(fns.CreateProcessA.handler([0, putAnsi(host, 0x100,
        'C:\\App\\_CommonRedist\\dotNetFx40_Full_x86_x64.exe /q /norestart'),
    0, 0, 0, 0, 0, 0, 0, 0]), 1);
    const made = host.kernel.processes.all()[0];
    assert.equal(made.completed, false);
    assert.equal(host.kernel.processes.pending(), made, 'it is a process to run');
});

test('DXSETUP runs as the child it is, and installs the runtime itself', ()=>{
    // The libraries a title links against beyond Direct3D itself (d3dx9 and
    // the rest) are the DirectX setup's to put in system32, as on a machine
    // that never had them; the engine carries none of its own.
    const host = fakeHost({ files: ['C:\\Install\\DirectX\\DXSETUP.exe'] });
    const fns = createSpawnFunctions(host);

    assert.equal(fns.CreateProcessA.handler(
        [putAnsi(host, 0x100, 'C:\\Install\\DirectX\\DXSETUP.exe'), 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    1);
    const made = host.kernel.processes.all()[0];
    assert.equal(made.completed, false);
    assert.equal(host.kernel.processes.pending()?.imagePath, 'C:\\Install\\DirectX\\DXSETUP.exe');
});

test('an ordinary child is still held pending for the replacement', ()=>{
    const host = fakeHost({ files: ['C:\\App\\game.exe'] });
    const fns = createSpawnFunctions(host);

    fns.CreateProcessA.handler(
        [putAnsi(host, 0x100, 'game.exe'), 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    assert.equal(host.kernel.processes.all()[0].completed, false);
    assert.equal(host.kernel.processes.pending()?.imagePath, 'C:\\App\\game.exe');
});

test('ReadProcessMemory reads this process, and a child\'s memory in the child', async()=>{
    const { host, asked } = askingHost(call=>({ result: 0, error: null, outs: [null,
        new Uint8Array([0x22, 0x33]).subarray(0, call.args[1].out), null,
        new Uint8Array([2, 0, 0, 0, 0, 0, 0, 0])] }));
    const fns = createSpawnFunctions(host);
    host.bytes.set([5, 6, 7, 8], 0x400);
    assert.equal(fns.ReadProcessMemory.handler([CURRENT_PROCESS, 0x400, 0x600, 4, 0x700]), 1);
    assert.deepEqual([...host.bytes.slice(0x600, 0x604)], [5, 6, 7, 8]);
    assert.equal(host.view.getUint32(0x700, true), 4);

    fns.CreateProcessA.handler(
        [putAnsi(host, 0x100, 'child.exe'), 0, 0, 0, 0, CREATE_SUSPENDED, 0, 0, 0, 0x300]);
    const child = host.kernel.processes.all()[0];
    assert.equal(await fns.ReadProcessMemory.handler([child.handle, 0x401001, 0x800, 2, 0x700]),
        1);
    assert.deepEqual(asked[0].call, { call: VIRTUAL_READ,
        args: [0x401001, { out: 2 }, 2, { out: 8 }] });
    assert.deepEqual([...host.bytes.slice(0x800, 0x802)], [0x22, 0x33]);
    assert.equal(host.view.getUint32(0x700, true), 2);
    assert.equal(argBytesOf(fns.ReadProcessMemory), 20);
});

test('ReadProcessMemory of this process where nothing is mapped is ERROR_PARTIAL_COPY', ()=>{
    // A crash handler walks the stack through it wherever a frame pointer
    // leads; the read faulted the engine instead of answering FALSE.
    const host = fakeHost({ files: [] });
    // Nothing from 0x900 on is mapped.
    host.guest = guestOver(host.bytes.subarray(0, 0x900));
    const fns = createSpawnFunctions(host);
    host.view.setUint32(0x700, 0xaaaaaaaa, true);
    assert.equal(fns.ReadProcessMemory.handler([CURRENT_PROCESS, 0x971, 0x600, 4, 0x700]), 0);
    assert.equal(host.view.getUint32(0x700, true), 0, 'nothing read');
    assert.equal(host.errors.at(-1), 299);
});

test('a STARTUPINFO\'s files the child inherits are its standard handles, nothing apart', ()=>{
    // winetest hands each test its log this way and reads what the test wrote:
    // the log is a handle the child inherits, the parent's own open file.
    const host = /** @type {any} */ (fakeHost({ files: ['C:\\App\\test.exe'] }));
    const log = { path: 'C:\\App\\log.txt', node: {}, read: true, write: true, position: 12 };
    const handed = [{ handle: 0x30, type: 'file', object: log }];
    host.inheritedHandles = ()=>handed;
    const fns = createSpawnFunctions(host);
    const startup = 0x400;
    host.view.setUint32(startup + 44, 0x100, true); // STARTF_USESTDHANDLES
    host.view.setUint32(startup + 60, 0x30, true);
    host.view.setUint32(startup + 64, 0x34, true);

    assert.equal(fns.CreateProcessA.handler(
        [0, putAnsi(host, 0x100, 'test.exe --list'), 0, 0, 1, 0, 0, 0, startup, 0]), 1);
    const request = pending(host);
    assert.deepEqual(request.standardHandles, { input: 0, output: 0x30, error: 0x34 },
        'the inherited file is its output; a handle it does not inherit names nothing there');
    assert.equal(request.inheritedHandles, handed, 'the list is handed over once');
    assert.equal(request.inheritedHandles[0].object, log,
        'the same open file, so its position is shared');
    assert.equal('standardFiles' in request, false, 'no second way of handing a file');
});

test('a STARTUPINFO\'s pipe ends the child inherits are its standard handles', ()=>{
    // .NET's Process with RedirectStandardOutput reads what the child writes
    // to the pipe it handed it; the child wrote to the console instead.
    const host = /** @type {any} */ (fakeHost({ files: ['C:\\App\\dxinfo.exe'] }));
    host.inheritedHandles = ()=>[{ handle: 0x8c, type: 'pipe', object: {} },
        { handle: 0x94, type: 'pipe', object: {} }];
    const fns = createSpawnFunctions(host);
    const startup = 0x400;
    host.view.setUint32(startup + 44, 0x100, true); // STARTF_USESTDHANDLES
    host.view.setUint32(startup + 56, 0x90, true);  // not inherited: names nothing there
    host.view.setUint32(startup + 60, 0x8c, true);
    host.view.setUint32(startup + 64, 0x94, true);
    assert.equal(fns.CreateProcessA.handler(
        [0, putAnsi(host, 0x100, 'dxinfo.exe'), 0, 0, 1, 0, 0, 0, startup, 0]), 1);
    // Wine's test_StdHandleInheritance: a handle the child does not inherit
    // is copied all the same, dangling there.
    assert.deepEqual(pending(host).standardHandles, { input: 0x90, output: 0x8c, error: 0x94 });

    assert.equal(fns.CreateProcessA.handler(
        [0, putAnsi(host, 0x100, 'dxinfo.exe'), 0, 0, 0, 0, 0, 0, startup, 0]), 1);
    assert.deepEqual(host.requests.at(-1).standardHandles, { input: 0, output: 0, error: 0 },
        'bInheritHandles FALSE: nothing is inherited, and the STARTUPINFO\'s handles are NULL');
});

test('without STARTF_USESTDHANDLES a child takes its parent\'s standard handles it inherits', ()=>{
    // Wine's process.c test_StdHandleInheritance: a parent that redirects its
    // own output (SetStdHandle) and starts a child inheriting handles hands
    // the child that output.
    const host = /** @type {any} */ (fakeHost({ files: ['C:\\App\\child.exe'] }));
    host.inheritedHandles = ()=>[{ handle: 0x8c, type: 'file', object: {} }];
    host.standardHandle = (/** @type {number} */ which)=>(which === -11 ? 0x8c : 0x90);
    const fns = createSpawnFunctions(host);
    assert.equal(fns.CreateProcessA.handler(
        [0, putAnsi(host, 0x100, 'child.exe'), 0, 0, 1, 0, 0, 0, 0, 0]), 1);
    assert.deepEqual(pending(host).standardHandles, { input: 0x90, output: 0x8c, error: 0x90 },
        'its output, inherited; its input and error copied all the same, dangling there');
});

test('a child that inherits nothing is handed duplicates of its parent\'s standard handles,'
    + ' for a console program to take', ()=>{
    // Wine's test_StdHandleInheritance, nothing_cui: a console child started
    // without bInheritHandles holds its parent's standard handles, each as
    // the parent's flags have it; a window program none (decided where it
    // starts, by its image's subsystem: app.js handedDown).
    const host = /** @type {any} */ (fakeHost({ files: ['C:\\App\\child.exe'] }));
    const log = { path: 'C:\\App\\log.txt' };
    host.standardHandle = (/** @type {number} */ which)=>(which === -11 ? 0x8c : 2);
    host.duplicates = (/** @type {number[]} */ handles)=>handles.includes(0x8c)
        ? [{ handle: 0x8c, type: 'file', object: log, flags: 2 }] : [];
    const fns = createSpawnFunctions(host);
    assert.equal(fns.CreateProcessA.handler(
        [0, putAnsi(host, 0x100, 'child.exe'), 0, 0, 0, 0, 0, 0, 0, 0]), 1);
    const request = pending(host);
    assert.equal(request.standardHandles, undefined, 'the child\'s subsystem decides');
    assert.deepEqual(request.consoleHandles, { input: 2, output: 0x8c, error: 2 });
    assert.deepEqual(request.inheritedHandles.map((/** @type {any} */ one)=>
        [one.handle, one.object, one.flags, one.consoleOnly]), [[0x8c, log, 2, true]]);
});

test('a job list names the jobs a child is made in: a handle of no job, or a job that refuses it,'
    + ' fails CreateProcess', ()=>{
    // Wine's kernel32 process.c test_job_list_attribute.
    const host = /** @type {any} */ (fakeHost({ files: ['C:\\App\\child.exe'] }));
    const jobA = { kind: 'job' };
    host.jobsListed = (/** @type {number[]} */ handles)=>(handles.every(one=>one === 0x40)
        ? handles.map(()=>jobA) : null);
    const spawned = host.spawned;
    let refuse = false;
    host.spawned = (/** @type {any} */ request)=>{
        spawned(request);
        // As the jobs refuse it (`process-policy.js`): it never runs.
        if (refuse)
        {
            request.refused = 5;
            request.completed = true;
        }
    };
    const fns = createSpawnFunctions(host);
    const startup = 0x400;
    const LIST = 0x600;
    const JOBS = 0x700;
    host.view.setUint32(startup + 68, LIST, true);
    host.view.setUint32(0x7f0, 0x100, true);
    assert.equal(fns.InitializeProcThreadAttributeList.handler([LIST, 1, 0, 0x7f0]), 1);
    host.view.setUint32(JOBS, 0x44, true);
    fns.UpdateProcThreadAttribute.handler([LIST, 0, 0x2000d, JOBS, 4, 0, 0]);
    const create = ()=>fns.CreateProcessA.handler(
        [0, putAnsi(host, 0x100, 'child.exe'), 0, 0, 0, 0x80000, 0, 0, startup, 0]);
    const made = host.requests.length;
    assert.equal(create(), 0, 'a handle that names no job');
    assert.equal(host.errors.at(-1), 6, 'ERROR_INVALID_HANDLE');
    assert.equal(host.requests.length, made, 'and nothing is made');
    host.view.setUint32(JOBS, 0x40, true);
    assert.equal(create(), 1);
    assert.deepEqual(host.requests.at(-1).jobList, [jobA], 'the jobs go with the child');
    refuse = true;
    assert.equal(create(), 0, 'a job of another hierarchy refuses it');
    assert.equal(host.errors.at(-1), 5, 'ERROR_ACCESS_DENIED');
});

test('a parent the attribute list names is the child\'s, and a handle of no process or without'
    + ' the right makes nothing', ()=>{
    // Wine's kernel32 process.c test_parent_process_attribute.
    for (const width of /** @type {const} */ ([4, 8]))
    {
        const host = /** @type {any} */ (fakeHost({ files: ['C:\\App\\child.exe'], width }));
        /** @type {string[]} */
        const diverged = [];
        host.divergence = (/** @type {string} */ api)=>diverged.push(api);
        host.inheritedHandles = ()=>[{ handle: 0x44, type: 'event', object: {} }];
        const fns = createSpawnFunctions(host);
        const [startup, list, parent, size] = [0x400, 0x600, 0x700, 0x7f0];
        host.guest.setPtr(size, 0x100);
        assert.equal(fns.InitializeProcThreadAttributeList.handler([list, 1, 0, size]), 1);
        assert.equal(fns.UpdateProcThreadAttribute.handler(
            [list, 0, 0x20000, parent, width, 0, 0]), 1);
        host.guest.setPtr(startup + (width === 8 ? 104 : 68), list);
        const create = (/** @type {number} */ handle, inherit = 0)=>{
            host.guest.setPtr(parent, handle);
            return fns.CreateProcessA.handler([0, putAnsi(host, 0x100, 'child.exe'), 0, 0,
                inherit, 0x80000, 0, 0, startup, 0]);
        };
        const other = host.kernel.processes.create({ imagePath: 'C:/App/other.exe',
            commandLine: '' });
        const made = host.requests.length;
        for (const [handle, error] of [[0xdeadbeef, 6], [0, 6],
            [host.kernel.handles.open('process', other, 0x1000), 5]])
        {
            assert.equal(create(handle), 0, `a parent handle of ${handle}`);
            assert.equal(host.errors.at(-1), error);
        }
        assert.equal(host.requests.length, made, 'and nothing is made');
        assert.equal(create(CURRENT_PROCESS, 1), 1, 'this process, as its own parent');
        assert.equal(host.requests.at(-1).parentId, host.processId ?? 0);
        assert.equal(host.requests.at(-1).inheritedHandles.length, 1);
        assert.deepEqual(diverged, []);
        assert.equal(create(host.kernel.handles.open('process', other), 1), 1);
        assert.equal(host.requests.at(-1).parentId, other.id, 'another process is its parent');
        assert.deepEqual(host.requests.at(-1).inheritedHandles, [],
            'none of this process\'s handles are that one\'s');
        assert.deepEqual(diverged, ['CreateProcess'], 'that process\'s own are not inherited');
    }
});

test('a 64-bit STARTUPINFOEX is read at its width: standard handles, the list and what it names',
    ()=>{
        const host = /** @type {any} */ (fakeHost({ files: ['C:\\App\\child.exe'], width: 8 }));
        /** @type {any} */
        let listed = 'not asked';
        host.inheritedHandles = (/** @type {any} */ handles)=>{
            listed = handles;
            return [];
        };
        const fns = createSpawnFunctions(host);
        const [startup, list, names, size] = [0x400, 0x600, 0x700, 0x7f0];
        host.guest.setPtr(size, 0x100);
        assert.equal(fns.InitializeProcThreadAttributeList.handler([list, 1, 0, size]), 1);
        assert.equal(host.guest.ptr(size), 48, 'a header and an entry, 24 bytes each');
        host.guest.setPtr(names, 0x44);
        host.guest.setPtr(names + 8, 0x48);
        assert.equal(fns.UpdateProcThreadAttribute.handler([list, 0, 0x20002, names, 12, 0, 0]), 0,
            'a handle and a half');
        assert.equal(fns.UpdateProcThreadAttribute.handler([list, 0, 0x20002, names, 16, 0, 0]), 1);
        host.guest.set32(startup + 60, 0x100); // STARTF_USESTDHANDLES
        [2, 0x44, 0x48].forEach((handle, at)=>host.guest.setPtr(startup + 80 + at * 8, handle));
        host.guest.setPtr(startup + 104, list);
        assert.equal(fns.CreateProcessA.handler(
            [0, putAnsi(host, 0x100, 'child.exe'), 0, 0, 1, 0x80000, 0, 0, startup, 0]), 1);
        assert.deepEqual(pending(host).standardHandles, { input: 2, output: 0x44, error: 0x48 });
        assert.deepEqual(listed, [0x44, 0x48]);
        assert.deepEqual([pending(host).startup.stdOutput, pending(host).startup.flags],
            [0x44, 0x100]);
    });

test('this process and its children are in the interactive session, and no other id is', ()=>{
    // Wine's kernel32 process.c test_session_info.
    const host = fakeHost();
    const fns = createSpawnFunctions(host);
    const child = host.kernel.processes.create({ imagePath: 'C:/App/child.exe', commandLine: '' });
    const table = /** @type {any} */ (host.kernel.processes);
    /** @param {string} mode */
    table.all = mode=>{
        assert.equal(mode, 'walk');
        return table.walk();
    };
    for (const id of [0x1000, child.id])
    {
        host.view.setUint32(0x100, 0xdeadbeef, true);
        assert.equal(fns.ProcessIdToSessionId.handler([id, 0x100]), 1);
        assert.equal(host.view.getUint32(0x100, true), 1);
    }
    assert.equal(fns.ProcessIdToSessionId.handler([0x7777, 0x100]), 0);
    assert.equal(host.errors.at(-1), 87);
    assert.equal(fns.WTSGetActiveConsoleSessionId.handler(), 1);
    assert.equal(argBytesOf(fns.ProcessIdToSessionId), 8);
});

test('a process-thread attribute list is laid out as Windows lays it, each kind once', ()=>{
    // Wine's kernel32 process.c test_ProcThreadAttributeList and
    // test_handle_list_attribute, which called the missing entry blind.
    const host = fakeHost();
    const fns = createSpawnFunctions(host);
    const LIST = 0x400;
    const SIZE = 0x100;
    const VALUE = 0x200;
    host.bytes.fill(0xcc, LIST, LIST + 0x100);
    host.view.setUint32(SIZE, 0, true);
    assert.equal(fns.InitializeProcThreadAttributeList.handler([0, 3, 0, SIZE]), 0);
    assert.equal(host.errors.at(-1), 122, 'ERROR_INSUFFICIENT_BUFFER');
    assert.equal(host.view.getUint32(SIZE, true), 20 + 3 * 12);
    assert.equal(fns.InitializeProcThreadAttributeList.handler([LIST, 3, 0, SIZE]), 1);
    const word = (/** @type {number} */ at)=>host.view.getUint32(LIST + at, true);
    assert.deepEqual([0, 4, 8, 12, 16].map(word), [0, 3, 0, 0xcccccccc, 0],
        'mask, room, count, an untouched pad, a zero word');

    const update = (/** @type {number} */ attribute, /** @type {number} */ size)=>
        fns.UpdateProcThreadAttribute.handler([LIST, 0, attribute, VALUE, size, 0, 0]);
    assert.equal(update(0xcafe, 4), 0);
    assert.equal(host.errors.at(-1), 50, 'ERROR_NOT_SUPPORTED');
    assert.equal(update(0x20000, 2), 0);
    assert.equal(host.errors.at(-1), 24, 'ERROR_BAD_LENGTH');
    assert.equal(update(0x20000, 4), 1, 'the parent process');
    assert.equal(update(0x20000, 4), 0);
    assert.equal(host.errors.at(-1), 698, 'ERROR_OBJECT_NAME_EXISTS');
    assert.equal(update(0x20002, 15), 0, 'a handle list of part of a handle');
    assert.equal(update(0x20002, 16), 1);
    assert.equal(update(0x30003, 12), 1, 'group affinity');
    assert.equal(update(0x30005, 4), 0, 'no room left');
    assert.equal(host.errors.at(-1), 31, 'ERROR_GEN_FAILURE');
    assert.deepEqual([0, 8].map(word), [(1 << 0 | 1 << 2 | 1 << 3) >>> 0, 3]);
    assert.deepEqual([20, 24, 28, 32, 36, 40].map(word),
        [0x20000, 4, VALUE, 0x20002, 16, VALUE], 'each entry its number, size and value');
    assert.deepEqual([argBytesOf(fns.InitializeProcThreadAttributeList),
        argBytesOf(fns.UpdateProcThreadAttribute), argBytesOf(fns.DeleteProcThreadAttributeList)],
    [16, 28, 4]);
});

test('a system program is found by bare name, in any case, with no file for it', ()=>{
    // `msiexec /i setup.msi`, `MsiExec.exe /X{...}`, `RunDll32 x,y`: the name
    // an installer writes, found in the system folder as CreateProcess looks
    // there after the program's own directory and the current one.
    const host = fakeHost({ cwd: 'C:\\App\\' });
    const spawner = createSpawner({ ...host, currentDirectory: ()=>'C:\\App' });
    assert.equal(spawner.imageOf('msiexec'), 'C:\\WINDOWS\\system32\\msiexec.exe');
    assert.equal(spawner.imageOf('RunDll32.EXE x,y'), 'C:\\WINDOWS\\system32\\RunDll32.EXE');
    assert.equal(spawner.imageOf('C:\\Windows\\System32\\regsvr32.exe /s a.dll'),
        'C:\\Windows\\System32\\regsvr32.exe', 'a full path, spelled as the caller spelled it');
    assert.equal(spawner.imageOf('C:\\App\\msiexec.exe'), null,
        'only in the system folder: anywhere else it is a file that is not there');
    assert.equal(spawner.imageOf('calc.exe'), null, 'and only the programs the engine has');
    assert.equal(spawner.imageOf('C:\\WINDOWS\\Notepad.exe readme.txt'),
        'C:\\WINDOWS\\Notepad.exe', 'Notepad in the Windows directory as well');

    const made = spawner.launch('', 'msiexec /i setup.msi /qn', 0);
    assert.equal(made.imagePath, 'C:\\WINDOWS\\system32\\msiexec.exe');
    assert.equal(made.commandLine, 'msiexec /i setup.msi /qn', 'its line as the caller gave it');
    assert.equal(made.startDirectory, 'C:\\App',
        'it starts in its parent\'s current directory, where `setup.msi` is');
    assert.equal(pending(host), made, 'a process like any other, waiting to run');
});

test('a file the volume has wins over the program the engine provides, and starts as any child',
    ()=>{
        const host = fakeHost({ files: ['C:\\WINDOWS\\system32\\msiexec.exe',
            'C:\\WINDOWS\\system32\\tool.exe'] });
        const spawner = createSpawner({ ...host, currentDirectory: ()=>'C:\\App' });
        const made = spawner.launch('', 'msiexec /i x.msi', 0);
        assert.equal(made.imagePath, 'C:\\WINDOWS\\system32\\msiexec.exe');
        assert.equal(made.startDirectory, 'C:\\App', 'its parent\'s directory, as for any child');
        assert.equal(spawner.launch('C:\\WINDOWS\\system32\\tool.exe', '', 0).startDirectory,
            'C:\\App', 'a program of its own, too: a library it loads by bare name is found there');
        assert.equal(spawner.imageOf('tool'), 'C:\\WINDOWS\\system32\\tool.exe',
            'and any bare name is looked for in the system folder too');
        assert.equal(spawner.imageOf('sub\\tool.exe'), null,
            'but a name with a directory in it is not searched for');
    });

test('CreateProcess\'s current directory is where a system program starts', ()=>{
    const host = fakeHost({ cwd: 'C:\\App\\', directories: ['C:\\Libraries', 'C:\\App\\Other'] });
    const fns = createSpawnFunctions({ ...host, currentDirectory: ()=>'C:\\App' });
    const line = putAnsi(host, 0x100, 'regsvr32 /s x.dll');
    const directory = putAnsi(host, 0x200, 'C:\\Libraries');
    assert.equal(fns.CreateProcessA.handler([0, line, 0, 0, 0, 0, 0, directory, 0, 0x300]), 1);
    assert.equal(pending(host).startDirectory, 'C:\\Libraries');
    const wide = putWide(host, 0x400, 'rundll32 x.dll,Entry');
    const there = putWide(host, 0x600, 'Other');
    assert.equal(fns.CreateProcessW.handler([0, wide, 0, 0, 0, 0, 0, there, 0, 0x300]), 1);
    assert.equal(/** @type {any} */ (host.kernel.processes.all()[1]).startDirectory,
        'C:\\App\\Other',
        'a relative one taken against the parent\'s');
    // Wine's process test_Directory: a directory that is not one is refused.
    const nowhere = putAnsi(host, 0x700, 'non\\existent\\directory');
    assert.equal(fns.CreateProcessA.handler([0, line, 0, 0, 0, 0, 0, nowhere, 0, 0x300]), 0);
    assert.equal(host.errors.at(-1), 267, 'ERROR_DIRECTORY');
    assert.equal(host.kernel.processes.all().length, 2, 'and nothing is made');
});

test('a child may break away only from the jobs that let it', ()=>{
    // Wine's process test_BreakawayOk: CREATE_BREAKAWAY_FROM_JOB from a job
    // that allows no breaking away is refused.
    const CREATE_BREAKAWAY_FROM_JOB = 0x01000000;
    let refused = true;
    const host = fakeHost({});
    const fns = createSpawnFunctions({ ...host, breakawayRefused: ()=>refused });
    const line = putAnsi(host, 0x100, 'regsvr32 /s x.dll');
    const create = (/** @type {number} */ flags)=>fns.CreateProcessA.handler(
        [0, line, 0, 0, 0, flags, 0, 0, 0, 0x300]);
    assert.equal(create(CREATE_BREAKAWAY_FROM_JOB), 0);
    assert.equal(host.errors.at(-1), 5, 'ERROR_ACCESS_DENIED');
    assert.equal(host.kernel.processes.all().length, 0, 'nothing is made');
    assert.equal(create(0), 1, 'a child that stays is made');
    const kept = /** @type {any} */ (host.kernel.processes.all()[0]);
    assert.equal(kept.breakaway, false);
    refused = false;
    assert.equal(create(CREATE_BREAKAWAY_FROM_JOB), 1);
    assert.equal(/** @type {any} */ (host.kernel.processes.all()[1]).breakaway, true,
        'its record says it asked, for its parent\'s jobs to let it go');
});

test('an unquoted image name with a space reaches the child quoted, as CreateProcess quotes it',
    ()=>{
        const host = fakeHost({ files: ['C:\\Program Files\\Game\\game.exe'] });
        const spawner = createSpawner(host);

        // The child's runtime ends argv[0] at the first unquoted space, so the
        // caller's spelling would give WinMain `Files\Game\game.exe` as its
        // lpCmdLine.
        const bare = spawner.launch('', 'C:\\Program Files\\Game\\game.exe', 0);
        assert.equal(bare.imagePath, 'C:\\Program Files\\Game\\game.exe');
        assert.equal(bare.commandLine, '"C:\\Program Files\\Game\\game.exe"');

        const withArguments = spawner.launch('', 'C:\\Program Files\\Game\\game.exe -w  x', 0);
        assert.equal(withArguments.commandLine, '"C:\\Program Files\\Game\\game.exe" -w  x',
            'the arguments as the caller spaced them');

        const quoted = spawner.launch('', '"C:\\Program Files\\Game\\game.exe" -w', 0);
        assert.equal(quoted.commandLine, '"C:\\Program Files\\Game\\game.exe" -w',
            'a line already quoted is left alone');

        const named = spawner.launch('C:\\Program Files\\Game\\game.exe',
            'C:\\Program Files\\Game\\game.exe', 0);
        assert.equal(named.commandLine, 'C:\\Program Files\\Game\\game.exe',
            'with an application name the line is the caller\'s, verbatim');

        assert.equal(spawner.imageOf('C:\\Program Files\\Game\\game.exe -w'),
            'C:\\Program Files\\Game\\game.exe');
    });

test('an unquoted image name without a space keeps the caller\'s line', ()=>{
    const host = fakeHost({ files: ['C:\\App\\child.exe'] });
    const made = createSpawner(host).launch('', 'C:\\App\\child.exe /s', 0);
    assert.equal(made.commandLine, 'C:\\App\\child.exe /s');
});

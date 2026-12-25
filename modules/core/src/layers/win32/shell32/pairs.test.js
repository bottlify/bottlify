/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every pair of shell32, its A against its W (`common/text.fixture.js`), and the two forms of
 * the shell's own classes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bothWidths, gatePairs, sideOf } from '../common/text.fixture.js';
import { WIN32_FIND_DATA } from '../common/find-data.js';
import { createShellFunctions } from './functions.js';
import { registerInternetShortcutClass } from './internet-shortcut.js';
import { registerShellLinkClasses } from './shelllink.js';
import { SHELLEXECUTEINFO, fileOperationAt } from './structs.js';
import { callExportAt } from '../../bridge/internal/host-call.js';

const CSIDL_PROGRAM_FILES = 0x26;
const FOLDER = 'C:\\Program Files';

/**
 * shell32 at one width, over a volume that holds the files a test names (`held`) and tells
 * `seen` every other path it is asked for.
 *
 * @param {{ wide: boolean, base?: number, pointerSize?: 4 | 8 }} at
 */
const side = at=>sideOf({ ...at, make: guest=>{
    let heap = 0x60000;
    /** @type {any[]} */
    const seen = [];
    /** @type {number[]} */
    const errors = [];
    /** @type {Set<string>} */
    const held = new Set();
    const allocate = (/** @type {number} */ size)=>{
        const lent = heap;
        heap += (size + 0x1f) & ~0xf;
        return lent;
    };
    const has = (/** @type {string} */ path)=>held.has(path.replace(/\\+$/, ''));
    const volume = {
        drives: ()=>['C'],
        stat: (/** @type {string} */ path)=>{
            seen.push(path);
            return /^c:\\?$/i.test(path) || has(path)
                ? { exists: true, isDirectory: !/\.\w+$/.test(path), size: 7, modified: 0 } : null;
        },
        list: ()=>[],
        open: (/** @type {string} */ path)=>({ path }), close: ()=>{},
        read: ()=>new Uint8Array(0), write: ()=>0, remove: ()=>true,
        mkdir: (/** @type {string} */ path)=>{
            seen.push(`made ${path}`);
            held.add(path);
            return true;
        },
        rename: ()=>true, currentDirectory: ()=>'C:\\',
    };
    /** kernel32's, as far as the shell's calls reach it: one block, and a path as its expansion. */
    const kernel32 = {
        GlobalLock: { handler: (/** @type {number[]} */ [block])=>block },
        GlobalUnlock: { handler: ()=>1 },
        GlobalSize: { handler: ()=>0x400 },
        GetProcessHeap: { handler: ()=>1 },
        HeapAlloc: { handler: (/** @type {number[]} */ [, , size])=>allocate(size) },
        HeapFree: { handler: ()=>1 },
        GlobalAlloc: { handler: (/** @type {number[]} */ [, size])=>allocate(size) },
        GlobalFree: { handler: ()=>0 },
        ...Object.fromEntries([['A', guest.A], ['W', guest.W]].map(([letter, text])=>[
            `ExpandEnvironmentStrings${letter}`, { handler: (/** @type {number[]} */ [from, to])=>
                (/** @type {any} */ (text)).write(to, (/** @type {any} */ (text)).read(from)
                    .replace('%P%', FOLDER)) + 1 }])),
    };
    const fns = /** @type {Record<string, any>} */ (createShellFunctions(/** @type {any} */ ({
        guest, volume, allocate, free: ()=>{}, folders: { ProgramFiles: FOLDER },
        resolve: (/** @type {string} */ path)=>path,
        publish: ()=>0,
        icon: ()=>9,
        callExport: callExportAt(4),
        library: (/** @type {string} */ name)=>(name === 'KERNEL32.dll' ? kernel32
            : name === 'USER32.dll' ? { MessageBoxW: { handler: (/** @type {number[]} */ args)=>{
                seen.push(guest.W.read(args[1]), guest.W.read(args[2]));
                return 1;
            } } }
                : { CoTaskMemAlloc: { handler: (/** @type {number[]} */ [size])=>allocate(size) } }),
        setLastError: (/** @type {number} */ code)=>errors.push(code),
    })));
    return { fns, seen, errors, held, allocate, files: volume };
} });

/** @typedef {ReturnType<typeof side>} Side */

/** A text as a file's name, in a page both widths have. @param {Side} s @param {string} text */
const named = (s, text)=>`f${s.guest.A.decode(s.guest.A.encode(text)).replace(/[\\/:*?"<>|. ]/g,
    '')}`;

/** The volume was asked for this path. @param {Side} s @param {string} path */
const asked = (s, path)=>assert.ok(s.seen.includes(path), `${path} of ${s.seen}`);

/** @param {string} base @param {(path: number, s: Side) => number[]} args */
const byPath = (base, args)=>async(/** @type {Side} */ s, /** @type {string} */ raw)=>{
    const path = `C:\\${named(s, raw)}.ico`;
    s.held.add(path);
    const answer = await s.call(base, ...args(s.put(path), s));
    asked(s, path);
    return answer;
};

/** @param {string} base @param {(s: Side, at: number) => number[]} args */
const folder = (base, args)=>(/** @type {Side} */ s)=>{
    const at = s.buffer(260);
    const answer = s.call(base, ...args(s, at));
    s.holds(at, FOLDER, 260);
    return [answer, s.call(base, ...args(s, 0))];
};

/** A list of the item a path names. @param {Side} s @param {string} path */
const listOf = (s, path)=>{
    s.held.add(path);
    return s.call('ILCreateFromPath', s.put(path));
};

/** Two names, each ended, and the end of the list. @param {Side} s @param {string[]} paths */
const pathList = (s, paths)=>{
    const whole = `${paths.join('\0')}\0`;
    const at = s.buffer(s.text.length(whole) + 1);
    s.text.write(at, whole);
    return at;
};

/** @type {Record<string, (s: Side, text: string) => any>} */
const CASES = {
    ShellExecute: byPath('ShellExecute', path=>[0, 0, path, 0, 0, 1]),
    ShellExecuteEx: byPath('ShellExecuteEx', (path, s)=>[s.record(
        SHELLEXECUTEINFO.at(s.guest.pointerSize), { lpFile: path, nShow: 1 })]),
    FindExecutable: (s, raw)=>{
        const path = `C:\\${named(s, raw)}.exe`;
        s.held.add(path);
        const at = s.buffer(260);
        const answer = s.call('FindExecutable', s.put(path), 0, at);
        s.holds(at, path, 260);
        const none = s.buffer(260);
        s.call('FindExecutable', s.put(`${path}x`), 0, none);
        s.holds(none, '', 260);
        return answer;
    },
    ExtractIcon: byPath('ExtractIcon', path=>[0, path, 0]),
    ExtractIconEx: byPath('ExtractIconEx', path=>[path, -1, 0, 0, 0]),
    ExtractAssociatedIcon: byPath('ExtractAssociatedIcon', (path, s)=>[0, path, s.dwords([0])]),
    ExtractAssociatedIconEx: byPath('ExtractAssociatedIconEx',
        (path, s)=>[0, path, s.dwords([0]), 0]),
    SHDefExtractIcon: byPath('SHDefExtractIcon', (path, s)=>[path, 0, 0, s.dwords([0]), 0, 32]),
    SHPathPrepareForWrite: byPath('SHPathPrepareForWrite', path=>[0, 0, path, 0]),
    ILCreateFromPath: (s, raw)=>{
        const path = `C:\\${named(s, raw)}`;
        const at = s.buffer(260);
        assert.equal(s.call('SHGetPathFromIDList', listOf(s, path), at), 1);
        s.holds(at, path, 260);
        return s.call('ILCreateFromPath', s.put(`${path}?`));
    },
    SHGetPathFromIDList: (s, raw)=>{
        const at = s.buffer(260);
        const answer = s.call('SHGetPathFromIDList', listOf(s, `C:\\${named(s, raw)}`), at);
        s.holds(at, `C:\\${named(s, raw)}`, 260);
        return [answer, s.call('SHGetPathFromIDList', 0, s.buffer(260))];
    },
    SHGetDataFromIDList: (s, raw)=>{
        const layout = WIN32_FIND_DATA.at(4, s.text.unit);
        const list = listOf(s, `C:\\${named(s, raw)}.txt`);
        const at = s.buffer(600);
        assert.equal(s.call('SHGetDataFromIDList', 0, list, 1, at, layout.SIZE), 0);
        assert.equal(s.text.read(at + layout.cFileName), `${named(s, raw)}.txt`);
        assert.equal(s.guest.u8(at + layout.SIZE), 0xcd);
        return [s.guest.u32(at + layout.nFileSizeLow), s.guest.u32(at + layout.dwFileAttributes),
            s.call('SHGetDataFromIDList', 0, list, 1, at, layout.SIZE - 1)];
    },
    SHGetSpecialFolderPath: folder('SHGetSpecialFolderPath',
        (_s, at)=>[0, at, CSIDL_PROGRAM_FILES, 0]),
    SHGetFolderPath: folder('SHGetFolderPath', (_s, at)=>[0, CSIDL_PROGRAM_FILES, 0, 0, at]),
    SHGetFolderPathAndSubDir: async(s, raw)=>{
        const path = `${FOLDER}\\${named(s, raw)}`;
        s.held.add(path);
        const at = s.buffer(260);
        const answer = await s.call('SHGetFolderPathAndSubDir', 0, CSIDL_PROGRAM_FILES, 0, 0,
            s.put(named(s, raw)), at);
        s.holds(at, path, s.text.length(path) + 1);
        return answer;
    },
    SHCreateDirectoryEx: (s, raw)=>{
        const path = `C:\\${named(s, raw)}`;
        const answer = s.call('SHCreateDirectoryEx', 0, s.put(path), 0);
        asked(s, `made ${path}`);
        return answer;
    },
    SHFileOperation: async(s, raw)=>{
        const names = [`C:\\${named(s, raw)}.a`, `C:\\${named(s, raw)}.b`];
        names.forEach(name=>s.held.add(name));
        const FO_DELETE = 3;
        const answer = await s.call('SHFileOperation', s.record(
            fileOperationAt(s.guest.pointerSize), { wFunc: FO_DELETE, pFrom: pathList(s, names),
                fFlags: 0x414 }));
        names.forEach(name=>asked(s, name));
        return answer;
    },
    DragQueryFile: async(s, raw)=>{
        const names = [`C:\\${named(s, raw)}`, 'C:\\b'];
        const list = pathList(s, names);
        const drop = s.buffer(20 + 400);
        s.guest.set32s(drop, [20, 1, 2, 0, s.wide ? 1 : 0]);
        s.guest.copy(drop + 20, list, (s.text.length(names.join('.')) + 2) * s.text.unit);
        assert.equal(await s.call('DragQueryFile', drop, 0xffffffff, 0, 0), 2);
        assert.equal(await s.call('DragQueryFile', drop, 0, 0, 0), s.text.length(names[0]));
        for (const room of [1, 2, s.text.length(names[0]), s.text.length(names[0]) + 1, 80])
        {
            const at = s.buffer(room);
            assert.equal(await s.call('DragQueryFile', drop, 0, at, room),
                s.holds(at, names[0], room));
        }
        return s.call('DragQueryFile', drop, 2, 0, 0);
    },
    // The A form asks for a character to spare, its declared difference: one more room, one alike.
    DoEnvironmentSubst: async(s, raw)=>{
        const text = named(s, raw);
        const expanded = `${FOLDER}\\${text}`;
        const needed = s.text.length(expanded) + 1;
        const spare = s.wide ? 0 : 1;
        const at = s.buffer(needed + spare);
        s.text.write(at, `%P%\\${text}`);
        assert.equal(await s.call('DoEnvironmentSubst', at, needed + spare - 1),
            needed + spare - 1, 'short');
        assert.equal(s.text.read(at), `%P%\\${text}`, 'left as it was');
        assert.equal(await s.call('DoEnvironmentSubst', at, needed + spare), 0x10000 | needed);
        assert.equal(s.text.read(at), expanded);
    },
    SHGetNewLinkInfo: (s, raw)=>{
        const target = `C:\\${named(s, raw)}.exe`;
        s.held.add(target);
        const at = s.buffer(260);
        const answer = s.call('SHGetNewLinkInfo', s.put(target), s.put('C:\\D'), at,
            s.dwords([0]), 0);
        s.holds(at, `C:\\D\\${named(s, raw)}.exe - Shortcut.lnk`, 200);
        return answer;
    },
    ShellAbout: (s, text)=>{
        const answer = s.call('ShellAbout', 0, s.put(`n${text}`), s.put(text), 0);
        assert.ok(s.seen.join('|').includes(s.kept(`n${text}`)));
        return answer;
    },
    SHBrowseForFolder: s=>s.call('SHBrowseForFolder', 0),
    SHGetFileInfo: s=>s.call('SHGetFileInfo', s.put('C:\\'), 0, 0, 0, 0),
    Shell_NotifyIcon: s=>{
        const data = s.dwords([88, 5, 6, 0, 0]);
        return [0, 0, 1, 2, 2].map(message=>s.call('Shell_NotifyIcon', message, data));
    },
};

gatePairs(side, CASES, 22);

/**
 * A class's methods in the interface of this width.
 *
 * @param {Side} s @param {(registry: any, host: any) => void} register
 */
const methodsOf = (s, register)=>{
    /** @type {any} */
    let make;
    register({ registerClass: (/** @type {string} */ _id, /** @type {any} */ made)=>{
        make = made;
    } }, { guest: s.guest, files: s.files, allocate: s.allocate, free: ()=>{} });
    const { state, interfaces } = make();
    const { methods } = interfaces[s.wide ? 1 : 0];
    return (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
        methods.find((/** @type {any} */ one)=>one.name === name).invoke({ state }, args);
};

test('a shell link\'s two interfaces keep and hand back the same strings', ()=>bothWidths(side,
    (s, raw)=>{
        const link = methodsOf(s, registerShellLinkClasses);
        const text = s.kept(raw);
        for (const name of ['Description', 'WorkingDirectory', 'Arguments'])
        {
            assert.equal(link(`Set${name}`, s.put(raw)), 0);
            for (const room of [1, 2, s.text.length(text) + 1, 80])
            {
                const at = s.buffer(room);
                assert.equal(link(`Get${name}`, at, room), 0);
                s.holds(at, text, room);
            }
        }
        const path = `C:\\${named(s, raw)}.exe`;
        s.held.add(path);
        const layout = WIN32_FIND_DATA.at(4, s.text.unit);
        const [at, data] = [s.buffer(260), s.buffer(600)];
        assert.equal(link('SetPath', s.put(path)), 0);
        assert.equal(link('GetPath', at, 260, data, 0), 0);
        s.holds(at, path, 260);
        assert.equal(s.text.read(data + layout.cFileName), `${named(s, raw)}.exe`);
        return s.guest.u32(data + layout.nFileSizeLow);
    }));

test('an internet shortcut\'s two interfaces keep and hand back the same address', ()=>
    bothWidths(side, (s, raw)=>{
        const shortcut = methodsOf(s, registerInternetShortcutClass);
        const address = `http://h/${named(s, raw)}`;
        assert.equal(shortcut('SetURL', s.put(address), 0), 0);
        const slot = s.dwords([0]);
        assert.equal(shortcut('GetURL', slot), 0);
        assert.equal(s.text.read(s.guest.u32(slot)), address);
        return shortcut('SetURL', s.put(named(s, raw)), 0);
    }));

/** The records a call is given by address, their fields where shellapi.h lays them at each width. */
const RECORDS = Object.freeze({
    4: { execute: { size: 60, mask: 4, file: 16, instance: 32, process: 56 },
        operation: { size: 30, func: 4, from: 8, flags: 16, aborted: 18, mappings: 22 },
        icon: { window: 4, id: 8 }, bar: { window: 4, edge: 12, rect: 16 } },
    8: { execute: { size: 112, mask: 4, file: 24, instance: 56, process: 104 },
        operation: { size: 56, func: 8, from: 16, flags: 32, aborted: 36, mappings: 40 },
        icon: { window: 8, id: 16 }, bar: { window: 8, edge: 20, rect: 24 } },
});

for (const pointerSize of /** @type {const} */ ([4, 8]))
{
    test(`${pointerSize * 8}-bit: a record's fields are read and answered at its width`,
        ()=>bothWidths(at=>side({ ...at, pointerSize }), async(s, raw)=>{
            const { guest } = s;
            const { execute, operation, icon, bar } = RECORDS[pointerSize];
            /** @param {number} size */
            const record = size=>{
                const at = s.buffer(size);
                guest.fill(at, 0, size);
                return at;
            };
            const path = `C:\\${named(s, raw)}.ico`;
            s.held.add(path);
            const info = record(execute.size);
            guest.set32(info + execute.mask, 0x40);
            guest.setPtr(info + execute.file, s.put(path));
            guest.setPtr(info + execute.process, 7);
            assert.equal(await s.call('ShellExecuteEx', info), 0);
            asked(s, path);
            const SE_ERR_NOASSOC = 31;
            assert.equal(guest.ptr(info + execute.instance), SE_ERR_NOASSOC);
            assert.equal(guest.ptr(info + execute.process), 0, 'no child to wait on');

            const FO_DELETE = 3;
            const FOF_WANTMAPPINGHANDLE = 0x20;
            const asks = record(operation.size);
            guest.set32(asks + operation.func, FO_DELETE);
            guest.setPtr(asks + operation.from, pathList(s, [path]));
            guest.set16(asks + operation.flags, 0x414 | FOF_WANTMAPPINGHANDLE);
            guest.set32(asks + operation.aborted, 1);
            guest.setPtr(asks + operation.mappings, 7);
            s.seen.length = 0;
            assert.equal(await s.call('SHFileOperation', asks), 0);
            asked(s, path);
            assert.equal(guest.u32(asks + operation.aborted), 0);
            assert.equal(guest.ptr(asks + operation.mappings), 0);

            const [NIM_ADD, ABM_NEW, ABM_SETPOS] = [0, 0, 3];
            const added = [[5, 1], [5, 2], [6, 1], [5, 1]].map(([window, id])=>{
                const data = record(icon.id + 4);
                guest.setPtr(data + icon.window, window);
                guest.set32(data + icon.id, id);
                return s.call('Shell_NotifyIcon', NIM_ADD, data);
            });
            assert.deepEqual(added, [1, 1, 1, 0], 'an icon is its window and its id');

            const strips = [5, 6].map(window=>{
                const data = record(48);
                guest.setPtr(data + bar.window, window);
                const ABE_TOP = 1;
                guest.set32(data + bar.edge, ABE_TOP);
                guest.set32s(data + bar.rect, [0, 0, 100, 20 * window]);
                assert.equal(s.fns.SHAppBarMessage.handler([ABM_NEW, data]), 1);
                s.fns.SHAppBarMessage.handler([ABM_SETPOS, data]);
                return [0, 4, 8, 12].map(at=>guest.i32(data + bar.rect + at));
            });
            assert.deepEqual(strips, [[0, 0, 100, 100], [0, 100, 100, 120]]);
            return added;
        }));
}

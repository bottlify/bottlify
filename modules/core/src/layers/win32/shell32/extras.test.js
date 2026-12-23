/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShellExtras } from './extras.js';
import { guestOver } from '../common/guest.fixture.js';

/**
 * The extras over guest memory, a kernel32 that expands `%X%` to `y`, a
 * volume of the paths given and a table of shell32's own the test fills.
 *
 * @param {string[]} [paths]
 * @param {Record<string, { handler: (args: number[]) => any }>} [table]
 */
function machine(paths = [], table = {}, pointerSize = 4){
    const memory = new Uint8Array(0x100000);
    let heap = 0x10000;
    const narrow = (/** @type {number} */ at)=>{
        let text = '';
        while (memory[at] !== 0)
        {
            text += String.fromCharCode(memory[at++]);
        }
        return text;
    };
    const wide = (/** @type {number} */ at)=>{
        let text = '';
        for (; memory[at] | memory[at + 1]; at += 2)
        {
            text += String.fromCharCode(memory[at] | memory[at + 1] << 8);
        }
        return text;
    };
    const put = (/** @type {string} */ text, isWide = false, at = 0x1000)=>{
        if (isWide)
        {
            [...text, '\0'].forEach((c, i)=>{
                memory[at + i * 2] = c.charCodeAt(0) & 0xff;
                memory[at + i * 2 + 1] = c.charCodeAt(0) >>> 8;
            });
        }
        else
        {
            memory.set(Uint8Array.from(`${text}\0`, c=>c.charCodeAt(0)), at);
        }
        return at;
    };
    const kernel32 = {
        GetSystemDirectoryW: { handler: (/** @type {number[]} */ [to])=>{
            put('C:\\WINDOWS\\system32', true, to);
            return 'C:\\WINDOWS\\system32'.length;
        } },
        ExpandEnvironmentStringsA: { handler: (/** @type {number[]} */ [from, to])=>{
            const text = narrow(from).replace('%X%', 'yyy');
            put(text, false, to);
            return text.length + 1;
        } },
        ExpandEnvironmentStringsW: { handler: (/** @type {number[]} */ [from, to])=>{
            const text = wide(from).replace('%X%', 'yyy');
            put(text, true, to);
            return text.length + 1;
        } },
    };
    /** @type {any[]} */
    const published = [];
    /** The blocks handed out and not given back, by address: their sizes. */
    const live = new Map();
    const extras = createShellExtras({
        guest: guestOver(memory, /** @type {4 | 8} */ (pointerSize)),
        allocate: bytes=>{
            const at = heap;
            heap += bytes + 16;
            live.set(at, bytes);
            return at;
        },
        free: at=>void live.delete(at),
        library: name=>(name === 'KERNEL32.dll' ? kernel32 : name === 'ole32.dll' ? {
            CoTaskMemAlloc: { handler: (/** @type {number[]} */ [bytes])=>{
                const at = heap;
                heap += bytes + 16;
                return at;
            } },
        } : undefined),
        publish: object=>{
            published.push(object);
            return 0x7000 + published.length * 16;
        },
    }, {
        table,
        listFor: ()=>0x9000,
        exists: path=>paths.includes(path),
        parse: name=>(paths.includes(name) ? { text: name, attributes: 0x40000000 } : null),
    });
    const u32 = (/** @type {number} */ at)=>new DataView(memory.buffer).getUint32(at, true);
    return { extras, memory, put, narrow, wide, u32, published, live };
}

test('DoEnvironmentSubst expands in place when it fits, the ANSI one a byte to spare', async()=>{
    // Wine's test_DoEnvironmentSubst: "a%X%b" is "ayyyb", five characters and a terminator.
    for (const isWide of [false, true])
    {
        const m = machine();
        const call = m.extras[isWide ? 'DoEnvironmentSubstW' : 'DoEnvironmentSubstA'].handler;
        const read = isWide ? m.wide : m.narrow;
        m.put('a%X%b', isWide);
        assert.equal(await call([0x1000, 260]), (1 << 16 | 6) >>> 0);
        assert.equal(read(0x1000), 'ayyyb');
        m.put('a%X%b', isWide);
        assert.equal(await call([0x1000, 7]), (1 << 16 | 6) >>> 0, 'one to spare');
        m.put('a%X%b', isWide);
        assert.equal(await call([0x1000, 6]), isWide ? (1 << 16 | 6) >>> 0 : 6,
            'exactly the answer: the wide one fits, the ANSI one does not');
        m.put('a%X%b', isWide);
        assert.equal(await call([0x1000, 5]), 5, 'too small: FALSE and the size');
        assert.equal(read(0x1000), 'a%X%b', 'untouched');
    }
});

test('SHGetFolderPathAndSubDir puts the subdirectory under the folder, verified or made', async()=>{
    /** @type {string[]} */
    const made = [];
    /** @type {any} */
    let m = null;
    const table = {
        SHGetFolderPathA: { handler: (/** @type {number[]} */ [, csidl, , , out])=>{
            if ((csidl & 0xff) === 0xff)
            {
                return 0x80070057 | 0;
            }
            m.put('C:\\AppData', false, out);
            return 0;
        } },
        SHCreateDirectoryExW: { handler: (/** @type {number[]} */ [, path])=>{
            made.push(m.wide(path));
            return 0;
        } },
    };
    m = machine(['C:\\AppData'], table);
    const call = m.extras.SHGetFolderPathAndSubDirA.handler;
    const out = 0x3000;
    assert.equal(await call([0, 0x40ff, 0, 0, m.put('wine'), out]), 0x80070057 | 0);
    assert.equal(await call([0, 0x401c, 0, 0, m.put('wine\\temp'), out]), 0);
    assert.equal(m.narrow(out), 'C:\\AppData\\wine\\temp', 'not verified');
    for (const sub of ['', '\\'])
    {
        assert.equal(await call([0, 0x401c, 0, 0, m.put(sub), out]), 0);
        assert.equal(m.narrow(out), 'C:\\AppData');
    }
    assert.equal(await call([0, 0x401c, 0, 0, 0, out]), 0, 'no subdirectory');
    assert.equal(await call([0, 0x401c, 0, 0, m.put('x'.repeat(260)), out]), 0x800700ce | 0);
    assert.equal(await call([0, 0x1c, 0, 0, m.put('wine'), out]), 0x80070003 | 0,
        'verified, and not there');
    assert.equal(await call([0, 0x801c, 0, 0, m.put('wine'), out]), 0);
    assert.deepEqual(made, ['C:\\AppData\\wine'], 'made');
    // A folder that could not be made is the call's failure, not a path to nowhere.
    table.SHCreateDirectoryExW.handler = ()=>5;
    assert.equal(await call([0, 0x801c, 0, 0, m.put('locked'), out]), 0x80070005 | 0);
});

test('SHGetNewLinkInfo names a shortcut next to its siblings, for a target that is there', ()=>{
    // Wine's test_sh_new_link_info.
    const m = machine(['C:\\t\\a.txt', 'C:\\d\\a.txt - Shortcut.lnk']);
    const call = m.extras.SHGetNewLinkInfoA.handler;
    const must = 0x3000;
    m.memory.fill(1, must, must + 4);
    assert.equal(call([m.put('C:\\t\\none.txt', false, 0x1000), m.put('C:\\d', false, 0x1100),
        0x2000, must, 0]), 0);
    assert.equal(m.u32(must), 0);
    assert.equal(call([m.put('C:\\t\\a.txt', false, 0x1000), m.put('C:\\d', false, 0x1100),
        0x2000, must, 0]), 1);
    assert.equal(m.narrow(0x2000), 'C:\\d\\a.txt - Shortcut (2).lnk', 'past the one there');
    assert.equal(call([0x1000, m.put('C:\\e', false, 0x1100), 0x2000, must, 0x2]), 1);
    assert.equal(m.narrow(0x2000), 'C:\\e\\Shortcut to a.txt.lnk');
});

test('the cabinet state, the image lists and the notifications answer as defaults', ()=>{
    const m = machine();
    assert.equal(m.extras.ReadCabinetState.handler([0x2000, 12]), 0, 'FALSE: nothing saved');
    assert.deepEqual([m.memory[0x2000], m.memory[0x2002]], [12, 2]);
    const iid = m.put('', false, 0x1000);
    m.memory.set([0x26, 0x59, 0xeb, 0x46, 0x2e, 0x58, 0x17, 0x40, 0x9f, 0xdf, 0xe8, 0x99, 0x8d,
        0xaa, 0x09, 0x50], iid);
    assert.equal(m.extras.SHGetImageList.handler([0, iid, 0x3000]), 0);
    const large = m.u32(0x3000);
    assert.equal(m.extras.SHGetImageList.handler([0, iid, 0x3000]), 0);
    assert.equal(m.u32(0x3000), large, 'the same list each time');
    assert.equal(m.extras.SHGetImageList.handler([5, iid, 0x3000]), 0x80070057 | 0);
    assert.equal(m.extras.Shell_GetImageLists.handler([0x3004, 0x3008]), 1);
    assert.equal(m.u32(0x3004), large);
    const sizes = m.published.map(object=>object.state.size);
    assert.deepEqual(sizes, [32, 16]);
    for (const index of [2, 3, 4])
    {
        assert.equal(m.extras.SHGetImageList.handler([index, iid, 0x3000]), 0);
    }
    assert.deepEqual(m.published.map(object=>object.state.size), [32, 16, 48, 16, 256],
        'large, small, extra large, the system\'s small, jumbo');
    // Ours, then one per SHGetImageList; Shell_GetImageLists hands out none.
    assert.equal(m.published[0].addRef(), 4);
    const id = m.extras.SHChangeNotifyRegister.handler([0x40, 0, 0, 0x400, 1, 0x2000]);
    assert.notEqual(id, 0);
    assert.equal(m.extras.SHChangeNotifyDeregister.handler([id]), 1);
    assert.equal(m.extras.SHChangeNotifyDeregister.handler([id]), 0);
});

test('a stock icon is in the shell\'s library, and an id out of range is no icon', async()=>{
    const m = machine();
    const info = 0x5000;
    /** @param {number} size */
    const sized = size=>{
        m.memory.fill(0x23, info, info + 0x240);
        m.memory.set([size & 0xff, size >>> 8, 0, 0], info);
    };
    sized(536);
    assert.equal(await m.extras.SHGetStockIconInfo.handler([3, 0, info]), 0);
    assert.equal(m.u32(info + 4), 0, 'no handle without SHGSI_ICON');
    assert.equal(m.u32(info + 8) | 0, -1, 'no system image index');
    assert.equal(m.u32(info + 12), 3);
    assert.equal(m.wide(info + 16), 'C:\\WINDOWS\\system32\\shell32.dll');
    for (const id of [-1, 181, 205])
    {
        sized(536);
        assert.equal(await m.extras.SHGetStockIconInfo.handler([id, 0, info]), 0x80070057 | 0);
        assert.equal(m.u32(info + 8) | 0, -1);
        assert.equal(m.u32(info + 12) | 0, -1);
    }
    for (const size of [534, 535, 537, 538])
    {
        sized(size);
        assert.equal(await m.extras.SHGetStockIconInfo.handler([3, 0, info]), 0x80070057 | 0,
            `cbSize ${size}`);
    }
    assert.equal(await m.extras.SHGetStockIconInfo.handler([3, 0, 0]), 0x80070057 | 0);
});

test('a 64-bit process\'s SHSTOCKICONINFO has its handle eight bytes wide at offset 8', async()=>{
    const m = machine([], {}, 8);
    const info = 0x5000;
    m.memory.fill(0x23, info, info + 0x240);
    m.memory.set([536 & 0xff, 536 >>> 8, 0, 0], info);
    assert.equal(await m.extras.SHGetStockIconInfo.handler([3, 0, info]), 0x80070057 | 0,
        'the 32-bit size is not this process\'s');
    m.memory.set([544 & 0xff, 544 >>> 8, 0, 0], info);
    assert.equal(await m.extras.SHGetStockIconInfo.handler([3, 0, info]), 0);
    assert.deepEqual([m.u32(info + 8), m.u32(info + 12)], [0, 0], 'hIcon whole');
    assert.equal(m.u32(info + 16) | 0, -1, 'no system image index');
    assert.equal(m.u32(info + 20), 3);
    assert.equal(m.wide(info + 24), 'C:\\WINDOWS\\system32\\shell32.dll');
});

test('the process\'s app id is the one set, and a window\'s property store keeps values', async()=>{
    const m = machine();
    assert.equal(await m.extras.GetCurrentProcessExplicitAppUserModelID.handler([0x5000]),
        0x80004005 | 0, 'E_FAIL before one is set');
    assert.equal(m.u32(0x5000), 0);
    const iid = m.put('', false, 0x1000);
    const guid = (/** @type {number[]} */ bytes)=>m.memory.set(bytes, iid);
    // IID_IDispatch is no store's interface.
    guid([0, 0x04, 2, 0, 0, 0, 0, 0, 0xc0, 0, 0, 0, 0, 0, 0, 0x46]);
    assert.equal(m.extras.SHGetPropertyStoreForWindow.handler([0x10, iid, 0x5000]),
        0x80004002 | 0);
    assert.equal(m.u32(0x5000), 0);
    // IID_IPropertyStore {886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99}
    guid([0xeb, 0x8e, 0x6d, 0x88, 0xf2, 0x8c, 0x46, 0x44, 0x8d, 0x02, 0xcd, 0xba, 0x1d, 0xbd,
        0xcf, 0x99]);
    assert.equal(m.extras.SHGetPropertyStoreForWindow.handler([0x10, iid, 0x5000]), 0);
    assert.notEqual(m.u32(0x5000), 0);
    const store = m.published.at(-1);
    /** @param {string} name @param {number[]} args */
    const call = (name, args)=>store.interfaceFor('{886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99}')
        .methods.find((/** @type {any} */ method)=>method.name === name).invoke(store, args);
    const key = 0x1100;
    m.memory.set(Array.from({ length: 16 }, (_, at)=>at + 1), key);
    m.memory.set([5, 0, 0, 0], key + 16);
    m.memory.set([3, 0, 0, 0, 0, 0, 0, 0, 42, 0, 0, 0, 0, 0, 0, 0], 0x1200);
    assert.equal(call('SetValue', [key, 0x1200]), 0, 'VT_I4');
    assert.equal(call('GetCount', [0x5004]), 0);
    assert.equal(m.u32(0x5004), 1);
    m.memory.fill(0xcc, 0x1300, 0x1310);
    assert.equal(await call('GetValue', [key, 0x1300]), 0);
    assert.deepEqual([m.u32(0x1300) & 0xffff, m.u32(0x1308)], [3, 42]);
    m.memory[key + 16] = 6;
    assert.equal(await call('GetValue', [key, 0x1300]), 0);
    assert.equal(m.u32(0x1300), 0, 'a key never set is VT_EMPTY');
    m.memory.set([13, 0], 0x1200);
    assert.equal(call('SetValue', [key, 0x1200]), 0x80004001 | 0, 'VT_UNKNOWN is not kept');

    // The key and the value live in a block of the heap, as the store's own
    // memory, and go when the store does.
    const blocks = [...m.live].filter(([, size])=>size === 36);
    assert.equal(blocks.length, 1, 'one block of the key and the value');
    assert.equal(m.u32(blocks[0][0] + 20 + 8), 42);
    store.release();
    assert.equal(m.live.has(blocks[0][0]), false, 'gone with the store');
});

test('the 64-bit program folders are known to a 64-bit process, not to a 32-bit one', async()=>{
    // KNOWNFOLDERID: FOLDERID_ProgramFilesX64 and its Common are not supported in a 32-bit process.
    const [CSIDL_PROGRAM_FILES, CSIDL_PROGRAM_FILES_COMMON] = [0x26, 0x2b];
    const HRESULT_FILE_NOT_FOUND = 0x80070002 | 0;
    const folders = /** @type {const} */ ([
        ['6d809377-6af0-444b-8957-a3773f02200e', CSIDL_PROGRAM_FILES],
        ['6365d5a7-0f0d-45e5-87f6-0da56b6a4f7d', CSIDL_PROGRAM_FILES_COMMON]]);
    for (const pointerSize of [4, 8])
    {
        for (const [guid, csidl] of folders)
        {
            /** @type {number[]} */
            const asked = [];
            const m = machine([], {
                SHGetFolderPathW: { handler: (/** @type {number[]} */ args)=>{
                    asked.push(args[1]);
                    m.put('C:\\Program Files', true, args[4]);
                    return 0;
                } },
                SHGetFolderLocation: { handler: (/** @type {number[]} */ args)=>{
                    asked.push(args[1]);
                    return 0;
                } } }, pointerSize);
            const id = m.put('', false, 0x1000);
            const [a, b, c, d, e] = guid.split('-');
            m.memory.set([a, b, c].flatMap(part=>[...Buffer.from(part, 'hex')].reverse()), id);
            m.memory.set(Buffer.from(d + e, 'hex'), id + 8);
            const answer = pointerSize === 8 ? 0 : HRESULT_FILE_NOT_FOUND;
            assert.equal(await m.extras.SHGetKnownFolderPath.handler([id, 0, 0, 0x3000]), answer);
            assert.equal(m.u32(0x3000) !== 0, pointerSize === 8);
            assert.equal(m.extras.SHGetKnownFolderIDList.handler([id, 0, 0, 0x3000]), answer);
            assert.deepEqual(asked, pointerSize === 8 ? [csidl, csidl] : []);
        }
    }
});

test('a known folder\'s path is in task memory, and an unknown folder has none', async()=>{
    /** @type {number[][]} */
    const asked = [];
    const m = machine([], { SHGetFolderPathW: { handler: (/** @type {number[]} */ args)=>{
        asked.push(args);
        m.put('C:\\Documents and Settings\\user\\Desktop', true, args[4]);
        return 0;
    } } });
    const id = m.put('', false, 0x1000);
    // FOLDERID_Desktop {B4BFCC3A-DB2C-424C-B029-7FE99A87C641}
    m.memory.set([0x3a, 0xcc, 0xbf, 0xb4, 0x2c, 0xdb, 0x4c, 0x42, 0xb0, 0x29, 0x7f, 0xe9,
        0x9a, 0x87, 0xc6, 0x41], id);
    assert.equal(await m.extras.SHGetKnownFolderPath.handler([id, 0x8000, 0, 0x3000]), 0);
    assert.equal(m.wide(m.u32(0x3000)), 'C:\\Documents and Settings\\user\\Desktop');
    assert.equal(asked[0][1], 0x8000, 'KF_FLAG_CREATE is CSIDL_FLAG_CREATE');
    m.memory[id] = 0x3b;
    assert.equal(await m.extras.SHGetKnownFolderPath.handler([id, 0, 0, 0x3000]),
        0x80070057 | 0);
    assert.equal(m.u32(0x3000), 0);
    assert.equal(m.extras.ILCreateFromPath, m.extras.ILCreateFromPathW);
});

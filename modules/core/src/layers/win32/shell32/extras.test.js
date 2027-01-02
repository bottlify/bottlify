/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShellExtras } from './extras.js';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';
import { KNOWN_FOLDERS, shellFolders } from '../common/known-folders.js';
import { WINDOWS_VERSIONS } from '../kernel32/versions.js';

/**
 * The extras over guest memory, a kernel32 that expands `%X%` to `y`, a
 * volume of the paths given and a table of shell32's own the test fills.
 *
 * @param {string[]} [paths]
 * @param {Record<string, { handler: (args: number[]) => any }>} [table]
 * @param {number} [pointerSize] @param {Record<string, any>} [parts]  over the ones here
 */
function machine(paths = [], table = {}, pointerSize = 4, parts = {}){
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
        volume: true,
        folderPath: ()=>null,
        ...parts,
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

testAtWidths('the process\'s app id is the one set, and a window\'s property store keeps values',
    async pointerSize=>{
        const m = machine([], {}, pointerSize);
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
        const size = pointerSize === 8 ? 24 : 16;
        m.memory.fill(0xcc, 0x1300, 0x1320);
        assert.equal(await call('GetValue', [key, 0x1300]), 0);
        assert.deepEqual([m.u32(0x1300) & 0xffff, m.u32(0x1308)], [3, 42]);
        assert.deepEqual([m.u32(0x1300 + size - 4) === 0xcccccccc, m.u32(0x1300 + size)],
            [false, 0xcccccccc], 'the whole PROPVARIANT and no more');
        m.memory[key + 16] = 6;
        assert.equal(await call('GetValue', [key, 0x1300]), 0);
        assert.equal(m.u32(0x1300), 0, 'a key never set is VT_EMPTY');
        m.memory.set([13, 0], 0x1200);
        assert.equal(call('SetValue', [key, 0x1200]), 0x80004001 | 0, 'VT_UNKNOWN is not kept');

        // The key and the value live in a block of the heap, as the store's own
        // memory, and go when the store does.
        const blocks = [...m.live].filter(([, bytes])=>bytes === 20 + size);
        assert.equal(blocks.length, 1, 'one block of the key and the value');
        assert.equal(m.u32(blocks[0][0] + 20 + 8), 42);
        store.release();
        assert.equal(m.live.has(blocks[0][0]), false, 'gone with the store');
    });

/** @param {string} guid  in braces @returns {number[]} its bytes in memory */
const guidOf = guid=>{
    const [a, b, c, d] = [[7, 5, 3, 1], [12, 10], [17, 15], [20, 22, 25, 27, 29, 31, 33, 35]]
        .map(places=>places.map(at=>parseInt(guid.slice(at, at + 2), 16)));
    return [...a, ...b, ...c, ...d];
};

/**
 * A machine with a Windows' folders, those of `there` on its volume.
 *
 * @param {Readonly<Record<string, string>>} folders @param {string[]} there @param {4 | 8} width
 */
function withFolders(folders, there, width = 4){
    const volume = new Set(there);
    /** @type {string[]} */
    const lists = [];
    const m = machine([], {
        SHCreateDirectoryExW: { handler: (/** @type {number[]} */ [, at])=>{
            volume.add(m.wide(at));
            return 0;
        } },
        SHGetFolderLocation: { handler: (/** @type {number[]} */ [, csidl])=>{
            lists.push(`csidl ${csidl}`);
            return 0;
        } },
    }, width, { folderPath: (/** @type {string} */ name)=>folders[name] ?? null,
        volume: true, exists: (/** @type {string} */ path)=>volume.has(path),
        listFor: (/** @type {string} */ name)=>{
            lists.push(name);
            return 0x2000;
        } });
    /** @param {string} guid @param {number} [flags] */
    const path = async(guid, flags = 0)=>{
        m.memory.set(guidOf(guid), 0x1000);
        m.memory.fill(0xee, 0x3000, 0x3008);
        const status = await m.extras.SHGetKnownFolderPath.handler([0x1000, flags, 0, 0x3000]);
        return [status >>> 0, m.u32(0x3000) === 0 ? null : m.wide(m.u32(0x3000))];
    };
    /** @param {string} guid */
    const list = async guid=>{
        m.memory.set(guidOf(guid), 0x1000);
        return (await m.extras.SHGetKnownFolderIDList.handler([0x1000, 0, 0, 0x3000])) >>> 0;
    };
    return { m, path, list, lists, volume };
}

const LOW = '{A520A1A4-1780-4FF6-BD18-167343C5AF16}';
const [NOT_FOUND, E_FAIL, INVALID] = [0x80070002, 0x80004005, 0x80070057];

for (const width of /** @type {const} */ ([4, 8]))
{
    test(`every known folder answers the path its Windows has it at, ${width * 8}-bit`, async()=>{
        for (const windows of [WINDOWS_VERSIONS.winxp, WINDOWS_VERSIONS.win7,
            WINDOWS_VERSIONS.win10])
        {
            const folders = shellFolders(windows, { machine64: width === 8, long: width === 8 });
            const { path } = withFolders(folders, Object.values(folders), width);
            for (const { guid, id, name, parsing } of KNOWN_FOLDERS)
            {
                const answer = parsing ? [E_FAIL, null]
                    : folders[name] === undefined || (id.endsWith('X64') && width === 4)
                        ? [NOT_FOUND, null] : [0, folders[name]];
                assert.deepEqual(await path(`{${guid}}`), answer, `${windows.name}: ${id}`);
            }
        }
    });
}

test('a known folder that is not on the volume is refused, made or not looked for', async()=>{
    const folders = shellFolders(WINDOWS_VERSIONS.win7);
    const { m, path, volume } = withFolders(folders, []);
    assert.deepEqual(await path(LOW), [NOT_FOUND, null]);
    assert.deepEqual(await path(LOW, 0x4000), [0, folders.LocalAppDataLow], 'DONT_VERIFY');
    assert.equal(volume.size, 0);
    assert.deepEqual(await path(LOW, 0x8000), [0, folders.LocalAppDataLow], 'CREATE');
    assert.deepEqual([...volume], [folders.LocalAppDataLow]);
    assert.deepEqual(await path(LOW), [0, folders.LocalAppDataLow]);
    assert.deepEqual(await path(LOW, 0x200), [INVALID, null],
        'NOT_PARENT_RELATIVE is of the default path alone');
    assert.deepEqual(await path(LOW, 0x600), [0, folders.LocalAppDataLow]);
    assert.deepEqual(await path('{00000000-0000-0000-0000-000000000001}'), [NOT_FOUND, null]);
    assert.equal(await m.extras.SHGetKnownFolderPath.handler([0, 0, 0, 0x3000]) >>> 0, INVALID);
    assert.equal(m.extras.ILCreateFromPath, m.extras.ILCreateFromPathW);
});

test('a folder with no path has a list all the same', async()=>{
    const { list, lists } = withFolders(shellFolders(WINDOWS_VERSIONS.win7), []);
    assert.equal(await list(LOW), 0);
    assert.equal(await list('{B7534046-3ECB-4C18-BE4E-64CD4CB7D6AC}'), 0, 'RecycleBinFolder');
    assert.equal(await list('{CAC52C1A-B53D-4EDC-92D7-6B2E8AC19434}'), 0, 'Games');
    assert.deepEqual(lists, ['C:\\Users\\User\\AppData\\LocalLow', 'csidl 10',
        '::{ED228FDF-9EA8-4870-83b1-96b02CFE0D52}']);
    assert.equal(await list('{00000000-0000-0000-0000-000000000001}'), NOT_FOUND);
});

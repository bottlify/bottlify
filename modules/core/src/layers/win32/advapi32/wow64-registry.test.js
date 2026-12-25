/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KEY_WOW64_32KEY, KEY_WOW64_64KEY, inView, wow64Hive } from './wow64-registry.js';
import {
    HKEY_CLASSES_ROOT, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, createHive,
} from './registry.js';

/** @param {number} root @param {string} path @param {32 | 64} view */
const seen = (root, path, view)=>inView(root, path.split('\\'), view).join('\\');

test('a 32-bit view has HKLM\\SOFTWARE under Wow6432Node, but for the keys both widths share',
    ()=>{
        assert.equal(seen(HKEY_LOCAL_MACHINE, 'SOFTWARE\\Vendor\\App', 32),
            'SOFTWARE\\Wow6432Node\\Vendor\\App');
        assert.equal(seen(HKEY_LOCAL_MACHINE, 'SOFTWARE', 32), 'SOFTWARE\\Wow6432Node');
        assert.equal(seen(HKEY_LOCAL_MACHINE, 'SOFTWARE\\Vendor\\App', 64),
            'SOFTWARE\\Vendor\\App');
        assert.equal(seen(HKEY_LOCAL_MACHINE, 'SOFTWARE\\Wow6432Node\\Vendor', 64),
            'SOFTWARE\\Wow6432Node\\Vendor',
            'the node itself is the 32-bit view, whichever view names it');
        assert.equal(seen(HKEY_LOCAL_MACHINE,
            'Software\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\S-1-5-18', 32),
        'Software\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\S-1-5-18', 'shared');
        assert.equal(seen(HKEY_LOCAL_MACHINE, 'SOFTWARE\\Clients\\Mail', 32),
            'SOFTWARE\\Clients\\Mail');
        assert.equal(seen(HKEY_LOCAL_MACHINE, 'SOFTWARE\\Policies\\Vendor', 32),
            'SOFTWARE\\Policies\\Vendor');
        assert.equal(seen(HKEY_LOCAL_MACHINE,
            'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\App', 32),
        'SOFTWARE\\Wow6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\App');
        assert.equal(seen(HKEY_LOCAL_MACHINE, 'SYSTEM\\CurrentControlSet', 32),
            'SYSTEM\\CurrentControlSet', 'only SOFTWARE is redirected');
        assert.equal(seen(HKEY_CURRENT_USER, 'Software\\Vendor', 32), 'Software\\Vendor',
            'nor the user\'s, but for the classes');
    });

test('the classes have a 32-bit view of CLSID, Interface and three more alone', ()=>{
    const clsid = 'CLSID\\{00000000-0000-0000-0000-000000000001}\\InprocServer32';
    assert.equal(seen(HKEY_CLASSES_ROOT, clsid, 32), `Wow6432Node\\${clsid}`);
    assert.equal(seen(HKEY_CLASSES_ROOT, clsid, 64), clsid);
    assert.equal(seen(HKEY_CLASSES_ROOT, 'Interface\\{X}', 32), 'Wow6432Node\\Interface\\{X}');
    assert.equal(seen(HKEY_CLASSES_ROOT, '.txt', 32), '.txt', 'an extension is one for both');
    assert.equal(seen(HKEY_CLASSES_ROOT, 'Vendor.Object\\CLSID', 32), 'Vendor.Object\\CLSID',
        'a ProgID too');
    assert.equal(seen(HKEY_LOCAL_MACHINE, `SOFTWARE\\Classes\\${clsid}`, 32),
        `SOFTWARE\\Classes\\Wow6432Node\\${clsid}`);
    assert.equal(seen(HKEY_LOCAL_MACHINE, `SOFTWARE\\Wow6432Node\\Classes\\${clsid}`, 32),
        `SOFTWARE\\Classes\\Wow6432Node\\${clsid}`, 'reached through the 32-bit SOFTWARE');
    assert.equal(seen(HKEY_CURRENT_USER, `Software\\Classes\\${clsid}`, 32),
        `Software\\Classes\\Wow6432Node\\${clsid}`);
});

test('a key keeps its side: what KEY_WOW64_* reaches from each, as Windows answers', ()=>{
    // Wine's advapi32 registry test, test_redirection: the value 64 is in SOFTWARE\Wine\Winetest,
    // 32 in its Wow6432Node twin, and each row is what a key opened by `first`, then `path` under
    // it with no view named, KEY_WOW64_64KEY and KEY_WOW64_32KEY, holds (0 for no key).
    const hive = createHive();
    const raw = /** @type {any} */ (hive.root(HKEY_LOCAL_MACHINE));
    for (const [path, value] of /** @type {[string, number][]} */ ([['SOFTWARE\\Wine\\Winetest', 64],
        ['SOFTWARE\\Wow6432Node\\Wine\\Winetest', 32]]))
    {
        hive.setValue(hive.create(raw, path).key, 'value', 4, Uint8Array.of(value, 0, 0, 0));
    }
    const [NONE, W64, W32] = [0, KEY_WOW64_64KEY, KEY_WOW64_32KEY];
    const [KEY, NODE] = ['Wine\\Winetest', 'Wow6432Node\\Wine\\Winetest'];
    /** @type {[first: string, sam: number, path: string, narrow: number[], wide: number[]][]} */
    const rows = [
        ['Software', NONE, KEY, [32, 32, 32], [64, 64, 32]],
        ['Software', NONE, NODE, [0, 0, 0], [32, 32, 32]],
        ['Software', W64, KEY, [64, 64, 32], [64, 64, 32]],
        ['Software', W64, NODE, [32, 32, 32], [32, 32, 32]],
        ['Software', W32, KEY, [32, 32, 32], [32, 32, 32]],
        ['Software', W32, NODE, [0, 0, 0], [0, 0, 0]],
        ['Software\\Wow6432Node', NONE, KEY, [32, 32, 32], [32, 32, 32]],
        ['Software\\Wow6432Node', W64, KEY, [32, 32, 32], [32, 32, 32]],
        ['Software\\Wow6432Node\\Wine', W64, 'Winetest', [32, 32, 32], [32, 32, 32]],
        ['Software\\Wine', NONE, 'Winetest', [32, 32, 32], [64, 64, 32]],
        ['Software\\Wine', W64, 'Winetest', [64, 64, 32], [64, 64, 32]],
        ['Software\\Wine', W32, 'Winetest', [32, 32, 32], [32, 32, 32]],
    ];
    for (const [first, sam, path, narrow, wide] of rows)
    {
        for (const [width, expected] of /** @type {[32 | 64, number[]][]} */ (
            [[32, narrow], [64, wide]]))
        {
            const view = wow64Hive(hive, width);
            const key = view.open(view.root(HKEY_LOCAL_MACHINE), first, sam);
            assert.deepEqual([NONE, W64, W32].map(one=>{
                const found = view.open(key, path, one);
                return found ? view.getValue(found, 'value')?.data[0] : 0;
            }), expected, `${width}-bit, ${first} by ${sam.toString(16)}, then ${path}`);
        }
    }
});

test('the classes\' node is a key of the 64-bit view, and the 32-bit one looks through it', ()=>{
    const classes = 'SOFTWARE\\Classes';
    /** @type {[path: string, narrow: string, wide: string][]} */
    const rows = [
        [`${classes}\\Wow6432Node`, `${classes}\\Wow6432Node`, `${classes}\\Wow6432Node`],
        [`${classes}\\Wow6432Node\\.ext`, `${classes}\\.ext`, `${classes}\\Wow6432Node\\.ext`],
        [`${classes}\\Interface`, `${classes}\\Wow6432Node\\Interface`, `${classes}\\Interface`],
        ['SOFTWARE\\Wow6432Node\\Classes', classes, `${classes}\\Wow6432Node`],
    ];
    for (const [path, narrow, wide] of rows)
    {
        assert.deepEqual([seen(HKEY_LOCAL_MACHINE, path, 32), seen(HKEY_LOCAL_MACHINE, path, 64)],
            [narrow, wide], path);
    }
});

test('a process\'s view keeps a key\'s place, takes KEY_WOW64_* per call, and leaves the rest'
    + ' to the hive', ()=>{
    const hive = createHive();
    const narrow = wow64Hive(hive, 32);
    const machine = narrow.root(HKEY_LOCAL_MACHINE);
    const made = narrow.create(machine, 'SOFTWARE\\Vendor').key;
    narrow.setValue(made, 'Width', 1, new Uint8Array([0x33, 0, 0, 0]));
    const raw = /** @type {any} */ (hive.root(HKEY_LOCAL_MACHINE));
    assert.ok(hive.open(raw, 'SOFTWARE\\Wow6432Node\\Vendor'), 'made under the node');
    assert.equal(hive.open(raw, 'SOFTWARE\\Vendor'), null, 'not in the 64-bit view');

    const software = narrow.open(machine, 'SOFTWARE');
    assert.equal(narrow.open(software, 'Vendor'), made, 'a key under a key the view reached');
    assert.equal(narrow.open(machine, 'SOFTWARE\\Vendor', KEY_WOW64_64KEY), null,
        'KEY_WOW64_64KEY names the other view');
    const wide = wow64Hive(hive, 64);
    assert.equal(wide.open(wide.root(HKEY_LOCAL_MACHINE), 'SOFTWARE\\Vendor', KEY_WOW64_32KEY),
        made, 'and a 64-bit process reaches the 32-bit one so');
    assert.equal(narrow.remove(machine, 'SOFTWARE\\Vendor'), 'deleted', 'removed where it is');
    assert.equal(hive.open(raw, 'SOFTWARE\\Wow6432Node\\Vendor'), null);
});

test('a 64-bit Windows has its machine keys in both views: a 32-bit process finds the classes'
    + ' the system serves and the version keys', ()=>{
    const narrow = wow64Hive(createHive({ machine64: true }), 32);
    const machine = narrow.root(HKEY_LOCAL_MACHINE);
    const classes = narrow.root(HKEY_CLASSES_ROOT);
    assert.ok(narrow.open(classes,
        'CLSID\\{47D4D946-62E8-11CF-93BC-444553540000}\\InprocServer32'),
    'DirectSound\'s class, under Classes\\Wow6432Node');
    assert.ok(narrow.open(machine, 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion'));
    const raw = createHive({ machine64: true });
    assert.ok(raw.open(/** @type {any} */ (raw.root(HKEY_LOCAL_MACHINE)),
        'SOFTWARE\\Wow6432Node\\Microsoft\\Windows\\CurrentVersion'));
    const plain = createHive();
    assert.equal(plain.open(/** @type {any} */ (plain.root(HKEY_LOCAL_MACHINE)),
        'SOFTWARE\\Wow6432Node'), null, 'a 32-bit Windows has one view');
});

test('each view\'s CurrentVersion names its own program folder, and both widths\'', ()=>{
    const hive = createHive({ machine64: true });
    /** @param {32 | 64} width @param {string} name */
    const value = (width, name)=>{
        const view = wow64Hive(hive, width);
        const key = view.open(view.root(HKEY_LOCAL_MACHINE),
            'SOFTWARE\\Microsoft\\Windows\\CurrentVersion');
        const found = view.getValue(key, name);
        return found ? new TextDecoder('latin1').decode(found.data).replace(/\0.*$/, '') : null;
    };
    assert.equal(value(32, 'ProgramFilesDir'), 'C:\\Program Files (x86)');
    assert.equal(value(64, 'ProgramFilesDir'), 'C:\\Program Files');
    for (const width of /** @type {(32 | 64)[]} */ ([32, 64]))
    {
        assert.equal(value(width, 'ProgramFilesDir (x86)'), 'C:\\Program Files (x86)');
        assert.equal(value(width, 'ProgramW6432Dir'), 'C:\\Program Files');
    }
});

/** A process of `width` with a key of 64 and of 32 in the views of SOFTWARE\Wine\Winetest. */
const twoViews = (/** @type {32 | 64} */ width)=>{
    const hive = wow64Hive(createHive({ machine64: true }), width);
    const machine = hive.root(HKEY_LOCAL_MACHINE);
    /** The number a key holds, 0 for no key. @param {any} from @param {string} path */
    const held = (from, path, sam = 0)=>{
        const key = hive.open(from, path, sam);
        return key ? hive.getValue(key, 'value')?.data[0] ?? 0 : 0;
    };
    /** @param {string} path @param {number} sam @param {number} [value] */
    const make = (path, sam, value)=>{
        const { key } = hive.create(machine, path, '', sam);
        if (value !== undefined)
        {
            hive.setValue(key, 'value', 4, Uint8Array.of(value, 0, 0, 0));
        }
        return key;
    };
    /** As it is named, and by KEY_WOW64_64KEY and _32KEY. @param {any} from @param {string} path */
    const thrice = (from, path)=>[0, KEY_WOW64_64KEY, KEY_WOW64_32KEY]
        .map(sam=>held(from, path, sam));
    make('Software\\Wine\\Winetest', KEY_WOW64_64KEY, 64);
    make('Software\\Wine\\Winetest', KEY_WOW64_32KEY, 32);
    return { hive, machine, make, thrice };
};

for (const width of /** @type {const} */ ([64, 32]))
{
    test(`Wow6432Node names the 32-bit keys, and a key of theirs has no others, to a ${width}-bit`
        + ' process', ()=>{
        // Wine's registry.c, test_redirection, as Windows answers it, and Microsoft's page
        // "Registry Keys Affected by WOW64", its links for paths that name Wow6432Node.
        const { hive, machine, make, thrice } = twoViews(width);
        const [plain, node] = ['Wine\\Winetest', 'Wow6432Node\\Wine\\Winetest'];
        assert.deepEqual(thrice(machine, `Software\\${plain}`), [width, 64, 32]);
        assert.deepEqual(thrice(machine, `Software\\${node}`), [32, 32, 32]);
        /** @type {[string, number, number[], number[]][]} */
        const cases = [
            ['Software', 0, width === 64 ? [64, 64, 32] : [32, 32, 32],
                width === 64 ? [32, 32, 32] : [0, 0, 0]],
            ['Software', KEY_WOW64_64KEY, [64, 64, 32], [32, 32, 32]],
            ['Software', KEY_WOW64_32KEY, [32, 32, 32], [0, 0, 0]],
            ...[0, KEY_WOW64_64KEY, KEY_WOW64_32KEY].map(sam=>
                /** @type {[string, number, number[], number[]]} */ (
                    ['Software\\Wow6432Node', sam, [32, 32, 32], [0, 0, 0]])),
        ];
        for (const [path, sam, ofPlain, ofNode] of cases)
        {
            const key = make(path, sam);
            assert.deepEqual([thrice(key, plain), thrice(key, node)], [ofPlain, ofNode],
                `under ${path}, opened with 0x${sam.toString(16)}`);
        }
        for (const [path, sam, wanted] of /** @type {[string, number, number[]][]} */ ([
            ['Software\\Wine', 0, width === 64 ? [64, 64, 32] : [32, 32, 32]],
            ['Software\\Wine', KEY_WOW64_64KEY, [64, 64, 32]],
            ['Software\\Wine', KEY_WOW64_32KEY, [32, 32, 32]],
            ['Software\\Wow6432Node\\Wine', 0, [32, 32, 32]],
            ['Software\\Wow6432Node\\Wine', KEY_WOW64_64KEY, [32, 32, 32]],
        ]))
        {
            assert.deepEqual(thrice(make(path, sam), 'Winetest'), wanted, `${path} ${sam}`);
        }
        assert.equal(hive.remove(machine, 'Software\\Wow6432Node\\Wine\\Winetest'), 'deleted');
        assert.deepEqual(thrice(machine, `Software\\${plain}`),
            [width === 64 ? 64 : 0, 64, 0], 'the 32-bit one alone');
    });

    test(`the classes' Wow6432Node, to a ${width}-bit process`, ()=>{
        const { hive, machine, make, thrice } = twoViews(width);
        const classes = 'Software\\Classes';
        make(`${classes}\\Wine`, KEY_WOW64_64KEY, 64);
        assert.deepEqual(thrice(machine, `${classes}\\Wine`), [64, 64, 64], 'one for both');
        assert.deepEqual(thrice(machine, `${classes}\\Wow6432Node\\Wine`),
            [width === 64 ? 0 : 64, 0, 64], 'below the node only what has a 32-bit view');
        make(`${classes}\\Interface\\Wine`, KEY_WOW64_64KEY, 64);
        make(`${classes}\\Interface\\Wine`, KEY_WOW64_32KEY, 32);
        assert.deepEqual(thrice(machine, `${classes}\\Interface\\Wine`), [width, 64, 32]);
        assert.deepEqual(thrice(machine, `${classes}\\Wow6432Node\\Interface\\Wine`),
            [32, 32, 32]);
        assert.deepEqual(thrice(make(`${classes}\\Interface`, KEY_WOW64_32KEY), 'Wine'),
            [32, 32, 32]);

        // The keys its node links to the shared ones, by the page, and one it does not.
        for (const [name, wanted] of /** @type {const} */ ([['AppID', 64], ['PROTOCOLS', 64],
            ['TypeLib', 64], ['CLSID', 0]]))
        {
            make(`${classes}\\${name}\\Wine`, KEY_WOW64_64KEY, 64);
            assert.equal(thrice(machine, `${classes}\\Wow6432Node\\${name}\\Wine`)[1], wanted,
                name);
        }

        // The node by itself is a key of its own, and SOFTWARE's node links to it.
        /** @param {string} path @param {number} sam */
        const names = (path, sam)=>hive.subkeys(hive.open(machine, path, sam));
        const whole = names(classes, KEY_WOW64_64KEY);
        const own = names(`${classes}\\Wow6432Node`, KEY_WOW64_64KEY);
        assert.ok(own.length > 0 && own.length < whole.length);
        for (const sam of [0, KEY_WOW64_32KEY])
        {
            assert.deepEqual(names(`${classes}\\Wow6432Node`, sam), own);
        }
        assert.deepEqual([0, KEY_WOW64_64KEY, KEY_WOW64_32KEY]
            .map(sam=>names('Software\\Wow6432Node\\Classes', sam)),
        [width === 64 ? own : whole, own, whole]);
    });
}

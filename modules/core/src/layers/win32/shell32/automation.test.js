/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Shell.Application as a setup's script reads a folder by name, and as a
 * compiled program does through the vtables; the answers for what is not
 * there are Windows' by Wine's shelldispatch.c, which runs over the engine too
 * (`wine-tests.mjs shell32:shelldispatch`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { decodeShellLink, encodeShellLink } from '../common/shell-link.js';
import { createComRegistry } from '../ole32/objects.js';
import { VT_BSTR, VT_EMPTY, VT_ERROR, VT_I4 } from '../oleaut32/vartypes.js';
import { createGuestBridge } from '../script/guest-dispatch.js';
import { createFakeGuest } from '../script/guest.fixture.js';
import { CLSID_SHELL, registerShellAutomation } from './automation.js';

const [S_OK, S_FALSE, E_NOTIMPL] = [0, 1, 0x80004001 | 0];
const IID_SHELL = '{A4C6892C-3BA9-11D2-9DEA-00C04FB16162}';
/** The interface each object is asked for by, the first of its kind. */
const FACES = ['{D8F015C0-C278-11CE-A49E-444553540000}', '{BBCBDE60-C3FF-11CE-8350-444553540000}',
    '{744129E0-CBE5-11CE-8350-444553540000}', '{FAC32C80-CBE4-11CE-8350-444553540000}',
    '{88A05C00-F000-11CE-8350-444553540000}'];
const START = 'C:\\Start\\Programs';
const LINK = encodeShellLink({ target: 'C:\\Games\\game.exe', arguments: '-w',
    workingDirectory: 'C:\\Games', description: 'The game' });

/** @param {4 | 8} pointerSize */
function setup(pointerSize){
    const fake = createFakeGuest(1 << 20, pointerSize);
    const registry = createComRegistry();
    /** @type {string[]} */
    const said = [];
    /** @type {any[]} */
    const started = [];
    /** A folder is null. @type {Map<string, Uint8Array | null>} */
    const files = new Map([['C:', null], ['C:\\Start', null], [START, null],
        [`${START}\\Game.lnk`, LINK], [`${START}\\Read me.txt`, new Uint8Array(5)],
        [`${START}\\Tools`, null], [`${START}\\Tools\\a.exe`, new Uint8Array(3)],
        ['C:\\Games', null], ['C:\\Games\\game.exe', new Uint8Array(9)]]);
    const at = (/** @type {string} */ path)=>path.replace(/\\$/, '');
    const volume = {
        drives: ()=>['C'],
        stat: (/** @type {string} */ path)=>(files.has(at(path)) ? { exists: true,
            isDirectory: files.get(at(path)) === null, size: files.get(at(path))?.length } : null),
        list: (/** @type {string} */ path)=>[...files].filter(([each])=>each !== at(path)
            && each.slice(0, each.lastIndexOf('\\')) === at(path)).map(([each, bytes])=>({
            name: each.slice(each.lastIndexOf('\\') + 1), isDirectory: bytes === null })),
        open: (/** @type {string} */ path, /** @type {any} */ how)=>{
            if (how?.create)
            {
                files.set(path, files.get(path) ?? new Uint8Array(0));
            }
            return files.has(path) ? { path } : null;
        },
        read: async(/** @type {any} */ node)=>files.get(node.path),
        write: (/** @type {any} */ node, /** @type {number} */ from,
            /** @type {Uint8Array} */ bytes)=>
        {
            const old = files.get(node.path) ?? new Uint8Array(0);
            const whole = new Uint8Array(Math.max(old.length, from + bytes.length));
            whole.set(old);
            whole.set(bytes, from);
            files.set(node.path, whole);
            return bytes.length;
        },
        truncate: (/** @type {any} */ node, /** @type {number} */ size)=>
            void files.set(node.path, files.get(node.path)?.slice(0, size) ?? null),
        close: ()=>{},
    };
    /** One pointer an object and interface, as the bridge's. @type {Map<any, Map<string, number>>} */
    const pointers = new Map();
    const publish = (/** @type {any} */ object, /** @type {string} */ iid)=>{
        const own = pointers.get(object) ?? new Map();
        pointers.set(object, own);
        own.set(iid, own.get(iid) ?? fake.publish(object, iid));
        return /** @type {number} */ (own.get(iid));
    };
    registerShellAutomation(/** @type {any} */ ({ registry, com: fake.com, publish,
        volume, folderOf: (/** @type {number} */ csidl)=>(csidl === 2 ? START : null),
        execute: (/** @type {number[]} */ [, ...args])=>started.push([
            ...args.slice(0, 4).map(text=>(text ? fake.guest.wstr(text) : null)), args[4]]),
        divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>
            said.push(`${api}: ${detail}`) }));

    const out = fake.allocate(16);
    /** Calls a method by its name; a VARIANT given is its four dwords, of the type and value. */
    const call = async(/** @type {number} */ pointer, /** @type {string} */ name,
        /** @type {any[]} */ ...args)=>
    {
        const object = fake.publishedObjects.get(pointer);
        const face = object.interfaceFor(FACES.find(iid=>object.interfaceFor(iid)));
        fake.guest.fill(out, 0xcc, 16);
        return await fake.callMethod(pointer, face.methods.findIndex(
            (/** @type {any} */ method)=>method.name === name), [...args.flat(), out]) | 0;
    };
    const wordsOf = (/** @type {number} */ pointer)=>[pointer >>> 0,
        Math.floor(pointer / 2 ** 32)];
    const variant = (/** @type {number} */ vt, /** @type {any} */ value = 0)=>[vt, 0,
        ...vt === VT_BSTR ? wordsOf(fake.sysAllocString(value)) : [value, 0]];
    /** What a property or a method gives. */
    const ask = async(/** @type {number} */ pointer, /** @type {string} */ name,
        /** @type {any[]} */ ...args)=>
    {
        assert.equal(await call(pointer, name, ...args), S_OK, name);
        return fake.guest.ptr(out);
    };
    const text = async(/** @type {number} */ pointer, /** @type {string} */ name)=>
        fake.readBstr(await ask(pointer, name));
    const shell = publish(registry.create(CLSID_SHELL), IID_SHELL);
    return { ...fake, files, said, started, registry, out, call, ask, text, variant, shell };
}

for (const pointerSize of /** @type {const} */ ([4, 8]))
{
    const bits = `${pointerSize * 8}-bit`;

    test(`a setup's script reads a folder and where its shortcut leads, ${bits}`, async()=>{
        const s = setup(pointerSize);
        const bridge = createGuestBridge(s.com, { exportObject: ()=>0 });
        const at = s.allocate(s.variantBytes);
        s.guest.fill(at, 0, s.variantBytes);
        s.guest.set16(at, 9);
        s.guest.setPtr(at + 8, s.shell);
        const shell = /** @type {any} */ (await bridge.codec.read(at, true));
        const get = (/** @type {any} */ object, /** @type {string} */ name)=>object.get(name, []);
        const folder = await shell.call('NameSpace', [START]);
        const items = await folder.call('Items', []);
        assert.equal(await get(items, 'Count'), 3);
        const found = [];
        for (let index = 0; index < 3; index++)
        {
            const item = await items.call('Item', [index]);
            found.push([await get(item, 'Name'), await get(item, 'IsLink'),
                await get(item, 'IsFolder'), await get(item, 'Size')]);
        }
        assert.deepEqual(found, [['Tools', false, true, 0], ['Game', true, false, LINK.length],
            ['Read me.txt', false, false, 5]], 'folders first');
        const link = await get(await items.call('Item', [1]), 'GetLink');
        assert.equal(await get(link, 'Path'), 'C:\\Games\\game.exe');
        assert.equal(await get(link, 'Arguments'), '-w');
        assert.equal(await get(link, 'WorkingDirectory'), 'C:\\Games');
        const self = await items.call('Item', []);
        assert.equal(await get(self, 'Path'), START, 'no index is the folder itself');
        await shell.call('ShellExecute', ['game.exe', '-w']);
        await shell.call('ShellExecute', ['a.txt', '', 'C:\\Start', 'print', 0]);
        assert.deepEqual(s.started, [
            [null, 'game.exe', '-w', null, 1],
            ['print', 'a.txt', null, 'C:\\Start', 0]]);
        assert.deepEqual(s.said, []);
        await assert.rejects(shell.call('Windows', []),
            (/** @type {any} */ e)=>e.number === E_NOTIMPL);
        assert.match(s.said.join(), /Windows: not implemented/, 'what is not here is said');
    });

    test(`what is not there is S_FALSE and no object, ${bits}`, async()=>{
        const s = setup(pointerSize);
        for (const named of [s.variant(VT_EMPTY), s.variant(VT_I4, -1), s.variant(VT_BSTR, 'Start'),
            s.variant(VT_BSTR, 'C:\\none'), s.variant(VT_BSTR, `${START}\\Read me.txt`)])
        {
            assert.equal(await s.call(s.shell, 'NameSpace', named), S_FALSE, String(named));
            assert.equal(s.guest.ptr(s.out), 0);
        }
        const folder = await s.ask(s.shell, 'NameSpace', s.variant(VT_BSTR, `${START}\\`));
        assert.equal(await s.text(folder, 'get_Title'), 'Programs');
        assert.equal(await s.call(folder, 'get_Parent'), E_NOTIMPL);
        assert.equal(s.guest.ptr(s.out), 0, 'the refused one is null');
        const items = await s.ask(folder, 'Items');
        assert.equal(await s.call(items, 'Item', s.variant(VT_EMPTY)), E_NOTIMPL);
        for (const missing of [s.variant(VT_I4, 3), s.variant(VT_I4, -1),
            s.variant(VT_BSTR, 'none'), s.variant(VT_BSTR, 'Tools\\..\\Tools')])
        {
            assert.equal(await s.call(items, 'Item', missing), S_FALSE, String(missing));
        }
        const inside = await s.ask(items, 'Item', s.variant(VT_BSTR, 'Tools\\a.exe'));
        assert.equal(await s.text(inside, 'get_Path'), `${START}\\Tools\\a.exe`);
        assert.equal(await s.call(inside, 'get_GetLink'), E_NOTIMPL);
        // The list is the folder's as it was; a name is looked for as it is.
        s.files.set(`${START}\\new.txt`, new Uint8Array(1));
        await s.ask(items, 'get_Count');
        assert.equal(s.guest.i32(s.out), 3);
        await s.ask(items, 'Item', s.variant(VT_BSTR, 'new.txt'));
        assert.equal(await s.call(folder, 'ParseName', s.sysAllocString('')), S_FALSE);
        s.files.delete(START);
        await s.ask(items, 'get_Count');
        assert.equal(s.guest.i32(s.out), 0, 'nor is anything in a folder gone since');
        assert.deepEqual(s.said, [], 'Windows refuses these too');
    });

    test(`each object keeps the folder it is in, and one Shell answers for all, ${bits}`,
        async()=>{
            const s = setup(pointerSize);
            const folder = await s.ask(s.shell, 'NameSpace', s.variant(VT_I4, 2));
            const count = ()=>s.publishedObjects.get(folder)?.refCount;
            assert.equal(count(), 1);
            const items = await s.ask(folder, 'Items');
            assert.equal(count(), 2);
            const item = await s.ask(items, 'Item', s.variant(VT_ERROR));
            assert.equal(await s.text(item, 'get_Path'), START);
            assert.equal(count(), 3);
            assert.equal(await s.ask(item, 'get_Parent'), folder);
            await s.callMethod(folder, 2, []);
            const application = await s.ask(folder, 'get_Application');
            assert.equal(await s.ask(items, 'get_Application'), application);
            assert.equal(await s.ask(item, 'get_Application'), application);
            assert.notEqual(application, s.shell);
            assert.equal(await s.ask(s.shell, 'get_Application'), s.shell);
            await s.callMethod(item, 2, []);
            await s.callMethod(items, 2, []);
            assert.equal(count(), 1, 'let go of with what kept it');
        });

    test(`a shortcut changed is saved, ${bits}`, async()=>{
        const s = setup(pointerSize);
        const folder = await s.ask(s.shell, 'NameSpace', s.variant(VT_BSTR, START));
        const item = await s.ask(folder, 'ParseName', s.sysAllocString('Game.lnk'));
        const link = await s.ask(item, 'get_GetLink');
        await s.call(link, 'put_Arguments', s.sysAllocString('-full'));
        await s.call(link, 'put_Path', s.sysAllocString('C:\\Start\\Programs\\Tools\\a.exe'));
        assert.equal(await s.call(link, 'Save', s.variant(VT_ERROR)), S_OK);
        const saved = decodeShellLink(/** @type {Uint8Array} */ (s.files.get(`${START}\\Game.lnk`)));
        assert.equal(saved?.arguments, '-full');
        assert.equal(saved?.target, 'C:\\Start\\Programs\\Tools\\a.exe');
        assert.equal(saved?.description, 'The game');
    });
}

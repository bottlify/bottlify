/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeOpfs } from '../../core/src/layers/filesystem/internal/opfs.fixture.js';
import { collectFrom, placementOf, publish, saveBottle, saveLayer } from './index.js';
import { collect } from './prefix.js';
import { createRunRegistry } from '../../core/src/layers/win32/run-registry.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** A prefix with one installed file, which is the least a bottle is made of. */
const PREFIX = {
    root: 'C:\\Game',
    files: [{ path: 'game.exe', bytes: new TextEncoder().encode('MZ') }],
    outside: [],
    entry: 'game.exe',
};

/** Answers every request as a bottle server would, and keeps what was sent. */
function server(){
    /** @type {{ url: string, body: any }[]} */
    const sent = [];
    /** @type {any} */
    const fetch = async(/** @type {string} */ url, /** @type {any} */ init)=>{
        sent.push({ url, body: init.body });
        return { ok: true, json: async()=>({ id: 'a-title', manifest: {} }), text: async()=>'' };
    };
    return { sent, endpoint: { url: 'http://bottles/', token: 'secret', fetch } };
}

test('a bottle\'s Windows travels in its manifest', async()=>{
    const { sent, endpoint } = server();
    await publish({ prefix: PREFIX, endpoint, id: 'a-title', manifest: { windows: 'win7' } });

    const finished = sent.find(request=>request.url.endsWith('/finish'));
    assert.equal(JSON.parse(finished?.body).manifest.windows, 'win7');
});

test('a bottle whose manifest names no Windows is the one its setup ran on, or its program needs',
    async()=>{
        const registry = (/** @type {string} */ windows)=>
            createRunRegistry(/** @type {any} */ ({ windows, machine: 'x86' })).toJSON();
        const needing = buildExe({ imports: { 'KERNEL32.dll': ['GetTickCount64'] },
            code: ()=>[0xc3] });
        for (const [ran, program, windows] of /** @type {const} */ ([
            ['winxp', PREFIX.files[0].bytes, 'winxp'], ['win7', PREFIX.files[0].bytes, 'win7'],
            ['winxp', needing, 'win7']]))
        {
            const prefix = collect({ registry: registry(ran),
                files: [{ path: 'C:\\Game\\game.exe', bytes: program }] });
            const { manifest } = await saveBottle({ prefix, directory: fakeOpfs().root,
                id: 'a-title' });
            assert.equal(manifest.windows, windows);
        }
    });

test('a Windows that is not one of the four is refused before anything is sent', async()=>{
    // The engine would refuse it when the bottle first started, which is the
    // moment furthest from anybody able to correct the manifest.
    const { sent, endpoint } = server();
    await assert.rejects(publish({ prefix: PREFIX, endpoint, id: 'a-title',
        manifest: { windows: 'win98' } }), /the choices are win2000, winxp, win7, win10/);
    assert.equal(sent.length, 0);
});

test('an installation that left no program of its own is no bottle', async()=>{
    // What a failed setup leaves: a shared component, the registry.
    const { sent, endpoint } = server();
    const prefix = collect({ registry: {}, files: [{ bytes: new Uint8Array(9),
        path: 'C:\\Program Files\\Common Files\\Microsoft Shared\\DW\\DW20.EXE' }] });
    assert.equal(prefix.entry, null);
    await assert.rejects(publish({ prefix, endpoint, id: 'a-title' }),
        /the program to start, none, is not among the installed files/);
    assert.equal(sent.length, 0, 'refused before anything is sent');
});

test('a bottle\'s manifest says where its installation put it', async()=>{
    const { sent, endpoint } = server();
    await publish({ prefix: PREFIX, endpoint, id: 'a-title' });

    const finished = sent.find(request=>request.url.endsWith('/finish'));
    assert.equal(JSON.parse(finished?.body).manifest.root, 'C:\\Game');
});

test('a bottle is mounted where its installation put it, and started from there', ()=>{
    // The registry the installation left names that directory, and a launcher
    // changes into it before it starts the game.
    assert.deepEqual(placementOf({ entry: 'TRON.exe',
        root: 'C:\\Program Files\\Buena Vista Interactive\\Tron 2.0 Demo' }), {
        prefix: 'Program Files\\Buena Vista Interactive\\Tron 2.0 Demo',
        imagePath: 'C:\\Program Files\\Buena Vista Interactive\\Tron 2.0 Demo\\TRON.exe',
    });
    assert.deepEqual(placementOf({ entry: 'game.exe', root: 'c:\\Games\\Game\\' }),
        { prefix: 'Games\\Game', imagePath: 'C:\\Games\\Game\\game.exe' },
        'a drive letter in either case, a trailing separator or none');
    assert.deepEqual(placementOf({ entry: 'game.exe', root: 'C:\\' }),
        { prefix: '', imagePath: 'C:\\game.exe' }, 'installed at the root');
    assert.deepEqual(placementOf({ entry: 'game.exe' }),
        { prefix: 'App', imagePath: 'C:\\App\\game.exe' }, 'a bottle that says nothing');
    assert.deepEqual(placementOf({ entry: 'game.exe', root: 'D:\\Games\\Game' }),
        { prefix: 'App', imagePath: 'C:\\App\\game.exe' },
        'a bundle is mounted on C:, whatever drive it was installed on');
});

test('what an app finished with is collected whole, system32 too, the setup left out', ()=>{
    // The engine covers its own libraries in system32 when the bottle runs, so
    // nothing there is sorted out here.
    const bytes = new TextEncoder().encode('MZ');
    const app = {
        session: { export: ()=>[
            { path: 'C:\\Install\\Setup.exe', bytes },
            { path: 'C:\\Games\\Game\\game.exe', bytes },
            { path: 'C:\\WINDOWS\\system32\\d3dx9_30.dll', bytes },
            { path: 'C:\\WINDOWS\\system32\\ddraw.dll', bytes },
        ] },
        registry: ()=>({ toJSON: ()=>({ roots: [] }) }),
    };
    const prefix = collectFrom(app, { name: 'Setup.exe', bytes });

    assert.deepEqual(prefix.files.map(file=>file.path), ['Games\\Game\\game.exe',
        'WINDOWS\\system32\\d3dx9_30.dll', 'WINDOWS\\system32\\ddraw.dll',
        '.bottlify\\registry.json']);
});

/** @param {ReturnType<typeof fakeOpfs>} disk @param {string} path */
const kept = (disk, path)=>disk.node(path)?.data ?? assert.fail(`no ${path}`);

test('a bottle saved over another is the old one whole till the new one is, cut short anywhere',
    async()=>{
        const game = new Uint8Array(300_000).map((_, k)=>(k * 7) & 0xff);
        const save = (/** @type {any} */ root, /** @type {number} */ first)=>saveBottle({
            prefix: { root: 'C:\\Game', files: [{ path: 'game.exe',
                bytes: game.map((byte, k)=>(k === 0 ? first : byte)) }],
            outside: [], entry: 'game.exe' },
            directory: root, id: 'a' });
        const alone = async(/** @type {number} */ first)=>{
            const disk = fakeOpfs();
            await save(disk.root, first);
            return kept(disk, 'a/bundle.btl');
        };
        const [old, fresh] = [await alone(1), await alone(2)];
        assert.notDeepEqual(old, fresh);
        for (let last = 0, done = false; !done; last++)
        {
            let steps = -Infinity;
            const disk = fakeOpfs({ step(){
                if (++steps > last)
                {
                    throw new Error('the thread is gone');
                }
            } });
            await save(disk.root, 1);
            steps = 0;
            done = await save(disk.root, 2).then(()=>true, ()=>false);
            const now = kept(disk, 'a/bundle.btl');
            assert.ok(Buffer.compare(now, old) === 0 || Buffer.compare(now, fresh) === 0,
                `neither at step ${last}`);
            assert.ok(!done || Buffer.compare(now, fresh) === 0);
        }
    });

test('a bottle saved in the browser is the bundle a server would assemble, its program beside it',
    async()=>{
        // Kept in the origin's file system rather than sent: the launcher's
        // default. The container is read back by the engine's own reader.
        const { openBundle } = await import(
            '../../core/src/layers/filesystem/internal/bundle/format.js');
        const zlib = await import('node:zlib');
        const game = new Uint8Array(300_000).map((_, k)=>(k * 7) & 0xff);
        const prefix = {
            root: 'C:\\Game',
            files: [{ path: 'game.exe', bytes: game },
                { path: 'data\\level.dat', bytes: new TextEncoder().encode('level') }],
            outside: [],
            entry: 'game.exe',
        };
        const disk = fakeOpfs();
        const saved = await saveBottle({ prefix, directory: disk.root,
            id: 'a-title', manifest: { title: 'A Title', labels: ['demo'] } });
        const container = kept(disk, 'a-title/bundle.btl');
        assert.equal(container.length, saved.packed.bytes);
        const bundle = await openBundle(async(/** @type {number} */ offset,
            /** @type {number} */ length)=>container.subarray(offset, offset + length),
        (/** @type {number} */ codec, /** @type {Uint8Array} */ stored)=>(codec === 1
            ? new Uint8Array(zlib.inflateRawSync(stored)) : stored));
        assert.equal(bundle.find('game.exe')?.size, game.length);
        assert.equal(bundle.find('data\\level.dat')?.size, 5);
        assert.deepEqual([...kept(disk, 'a-title/entry')], [...game],
            'the program, kept beside the bottle');
        const manifest = JSON.parse(new TextDecoder().decode(
            kept(disk, 'a-title/manifest.json')));
        assert.equal(manifest.title, 'A Title');
        assert.equal(manifest.entry, 'game.exe');
        assert.equal(manifest.root, 'C:\\Game');
        assert.deepEqual(manifest.labels, ['demo']);
        assert.equal(manifest.bundle.indexSha256, saved.packed.indexSha256);

        await assert.rejects(saveBottle({ prefix: { ...prefix, entry: 'missing.exe' },
            directory: fakeOpfs().root, id: 'b' }),
        /missing\.exe, is not among the installed files/);
    });

test('a layer saved in the browser is a bundle of its own kind, with no program to start',
    async()=>{
        const { openBundle } = await import(
            '../../core/src/layers/filesystem/internal/bundle/format.js');
        const zlib = await import('node:zlib');
        const disk = fakeOpfs();
        const clr = new Uint8Array(100_000).map((_, k)=>(k * 13) & 0xff);
        const saved = await saveLayer({ directory: disk.root,
            id: 'dotnet48-x86', manifest: { title: '.NET Framework 4.8 (x86)', version: '4.8' },
            files: [{ path: '.bottlify\\drive_c\\WINDOWS\\clr.dll', bytes: clr },
                { path: '.bottlify\\registry.json',
                    bytes: new TextEncoder().encode('{"roots":[]}') }] });
        const container = kept(disk, 'dotnet48-x86/bundle.btl');
        const bundle = await openBundle(async(/** @type {number} */ offset,
            /** @type {number} */ length)=>container.subarray(offset, offset + length),
        (/** @type {number} */ codec, /** @type {Uint8Array} */ stored)=>(codec === 1
            ? new Uint8Array(zlib.inflateRawSync(stored)) : stored));
        assert.equal(bundle.find('.bottlify\\drive_c\\WINDOWS\\clr.dll')?.size, clr.length);
        const manifest = JSON.parse(new TextDecoder().decode(
            kept(disk, 'dotnet48-x86/manifest.json')));
        assert.equal(manifest.kind, 'layer');
        assert.equal(manifest.id, 'dotnet48-x86');
        assert.equal(manifest.title, '.NET Framework 4.8 (x86)');
        assert.equal(manifest.entry, undefined, 'a layer starts nothing');
        assert.equal(manifest.bundle.indexSha256, saved.packed.indexSha256);
        assert.deepEqual(disk.names('dotnet48-x86'), ['bundle.btl', 'manifest.json']);
    });

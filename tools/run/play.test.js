/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeBundle } from '../lib/btl.mjs';
import { ensureEntry, servePlayer } from './play.mjs';
import { hotBytesOf, settingsOf } from './play/modes.js';

const MAKE_BTL = fileURLToPath(new URL('../bundles/make-btl.mjs', import.meta.url));

/** A bottle `demo` of two files in a directory of bottles, the program in a subdirectory. */
async function bottles(){
    const dir = mkdtempSync(join(tmpdir(), 'play-'));
    const game = join(dir, 'game');
    mkdirSync(join(game, 'Bin'), { recursive: true });
    const image = Uint8Array.from({ length: 70_000 }, (_, i)=>i * 7 & 0xff);
    writeFileSync(join(game, 'Bin', 'Demo.exe'), image);
    writeFileSync(join(game, 'data.txt'), 'data');
    const bottle = join(dir, 'bundles', 'demo');
    mkdirSync(bottle, { recursive: true });
    await writeBundle({ root: game, output: join(bottle, 'bundle.btl'), blockSize: 1 << 15 });
    writeFileSync(join(bottle, 'manifest.json'), JSON.stringify({ id: 'demo',
        entry: 'Bin\\Demo.exe' }));
    return { dir, bundles: join(dir, 'bundles'), bottle, image };
}

test('the most a space of the cache holds is written in MiB, and nothing else is taken', ()=>{
    assert.deepEqual(hotBytesOf({ blocks: 16, texels: 0.5 }), { blocks: 16777216, texels: 524288 });
    assert.throws(()=>hotBytesOf(/** @type {any} */ ({ blocks: '16 MiB' })), /blocks/);
    assert.throws(()=>hotBytesOf({ texels: 0 }), /texels/);
});

test('an address sets a run, each parameter over its mode, and one not known is refused', ()=>{
    const of = (/** @type {string} */ address)=>settingsOf(new URLSearchParams(address)).options;
    assert.deepEqual(of(''), {});
    assert.deepEqual(of('cores=1&memory=512&translationStore=0'), { cpu: { cores: 1 },
        memorySize: 536870912, cork: { config: { store: null } } });
    assert.deepEqual(of('mode=checked&cork={"callDepth":8}&executors=2'), { cpu: { cores: 2 },
        cork: { config: { checkReads: true, callDepth: 8 } } });
    assert.deepEqual(of('drive=0&graphics=off&concurrency=2&cacheHot={"blocks":1}'), {
        cache: { hotMost: { blocks: 1048576 } }, driveGuestCalls: false, concurrency: 2,
        device: { graphicsWorker: false } });
    assert.deepEqual(of('cores=3&placement=beside'), { cpu: { cores: 3, placement: 'beside' } });
    assert.throws(()=>of('placement=besides'), /placement=besides is none/);
    assert.throws(()=>of('core=1'), /no setting "core"; there are: mode, cores/);
    assert.throws(()=>of('cores=one'), /cores=one is no number/);
    assert.deepEqual(settingsOf(new URLSearchParams('bottle=a'), ['bottle']).options, {});
    assert.throws(()=>of('screen=big'), /screen=big is no size/);
});

test('the launcher\'s mode gives what it gives, and each of it may be said otherwise', ()=>{
    const of = (/** @type {string} */ address)=>settingsOf(new URLSearchParams(address));
    const { options, mount, sound, network } = of('mode=launcher&cores=1&memory=512');
    assert.deepEqual(options, { cpu: { cores: 1 }, memorySize: 536870912, concurrency: 2,
        windows: 'auto', gpuProfile: 'host', machine: 'x86', graphics: { driverRules: 'current' },
        maxFps: 60, quantum: 100000, screen: { width: 1024, height: 768, bitsPerPixel: 32 } });
    assert.deepEqual([mount, sound, network], [{ prefetch: false }, true, true]);
    const other = of('mode=launcher&concurrency=1&sound=0&prefetch=1');
    assert.deepEqual([other.options.concurrency, other.sound, other.mount],
        [1, false, { prefetch: true }]);
    assert.deepEqual([of('').mount, of('').sound], [{}, undefined]);
});

test('the program\'s image comes out of the bundle beside it, once', async()=>{
    const { dir, bottle, image } = await bottles();
    try
    {
        const out = await ensureEntry(bottle);
        assert.deepEqual(new Uint8Array(readFileSync(out)), image);
        writeFileSync(out, 'kept');
        await ensureEntry(bottle);
        assert.equal(readFileSync(out, 'utf8'), 'kept', 'an entry already there is not rewritten');
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('make-btl extract writes the entry, or a named file, out of a bottle', async()=>{
    const { dir, bottle, image } = await bottles();
    try
    {
        const run = (/** @type {string[]} */ args)=>spawnSync(process.execPath,
            [MAKE_BTL, ...args],
            { cwd: dir, encoding: 'utf8',
                env: { ...process.env, BOTTLIFY_BUNDLES: join(dir, 'bundles') } });
        const entry = run(['extract', 'demo']);
        assert.equal(entry.status, 0, entry.stderr);
        assert.deepEqual(new Uint8Array(readFileSync(join(bottle, 'entry'))), image);
        const named = run(['extract', 'demo', 'data.txt', `--out=${join(dir, 'out.txt')}`]);
        assert.equal(named.status, 0, named.stderr);
        assert.equal(readFileSync(join(dir, 'out.txt'), 'utf8'), 'data');
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('make-btl pack guesses the entry, or records the one and the root it is given', ()=>{
    const dir = mkdtempSync(join(tmpdir(), 'play-'));
    try
    {
        const game = join(dir, 'game');
        mkdirSync(join(game, 'Bin'), { recursive: true });
        writeFileSync(join(game, 'Bin', 'Game.exe'), new Uint8Array(4096));
        writeFileSync(join(game, 'Setup.exe'), new Uint8Array(8192));
        writeFileSync(join(game, 'Tool.exe'), new Uint8Array(1024));
        const run = (/** @type {string[]} */ args)=>spawnSync(process.execPath,
            [MAKE_BTL, ...args],
            { cwd: dir, encoding: 'utf8',
                env: { ...process.env, BOTTLIFY_BUNDLES: join(dir, 'bundles') } });
        const manifest = ()=>JSON.parse(readFileSync(join(dir, 'bundles', 'g', 'manifest.json'),
            'utf8'));
        assert.equal(run(['pack', game, 'g']).status, 0);
        assert.equal(manifest().entry, 'Bin\\Game.exe', 'the largest that is not a setup');
        assert.equal(manifest().root, undefined);
        const named = run(['pack', game, 'g', '--entry=Tool.exe',
            '--root=C:\\Program Files\\Vendor\\Game']);
        assert.equal(named.status, 0, named.stderr);
        assert.equal(manifest().entry, 'Tool.exe');
        assert.equal(manifest().root, 'C:\\Program Files\\Vendor\\Game');
        assert.equal(run(['extract', 'g']).status, 0);
        assert.match(run(['pack', game, 'g', '--entry=Missing.exe']).stdout, /not in the bundle/);
        assert.throws(()=>readFileSync(join(dir, 'bundles', 'g', 'entry')),
            'a repack drops the image extracted from the bundle before');
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('the player serves its page and a bottle a range at a time, isolated', async()=>{
    const { dir, bundles, bottle } = await bottles();
    const server = await servePlayer({ bundles });
    try
    {
        await ensureEntry(bottle);
        const base = `http://127.0.0.1:${server.port}`;
        const page = await fetch(`${base}/?bottle=demo`);
        assert.equal(page.status, 200);
        assert.equal(page.headers.get('cross-origin-opener-policy'), 'same-origin');
        assert.equal(page.headers.get('cross-origin-embedder-policy'), 'require-corp');
        assert.match(await page.text(), /from '\/bottlify\/core\.js'/);
        const range = await fetch(`${base}/bundles/demo/bundle.btl`,
            { headers: { Range: 'bytes=0-3' } });
        assert.equal(range.status, 206);
        assert.equal(await range.text(), 'BTL1');
        const entry = await fetch(`${base}/bundles/demo/entry`);
        assert.equal(entry.status, 200);
        assert.equal((await entry.arrayBuffer()).byteLength, 70_000);
    }
    finally
    {
        await server.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

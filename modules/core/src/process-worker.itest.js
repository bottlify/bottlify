/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A child in a worker of its own: its machine in that
 * worker, the run's registry, volume, windows and ids answered from the
 * parent's thread across a link. The compiled parent starts its child twice
 * and checks, one property per line, what each left: the exit code, the file
 * it wrote, the registry value it set, a wait for any of a set.
 */

import { createLogReader } from './layers/log/reader.js';
import { journalPlaces } from './host/journal-places.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createApp } from './app.js';
import { endsWithoutLoss } from './loss.fixture.js';
import { READ_AHEAD_BYTES } from './process/bundle-mount.js';
import { RESERVED_MOST } from './system/reserved.js';
import { writeBundle } from './bundle-node.js';
import { graphicsThread } from './host/graphics-thread.fixture.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { texturedFrames } from '../../../tools/fixtures/d3d9-program.mjs';
import { waitingParent } from '../../../tools/fixtures/spawn-program.mjs';
import { directSoundTone } from '../../../tools/fixtures/tone-program.mjs';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { fromRead } from './bundle-fetch.fixture.js';

/** @param {number} value */
const u32 = value=>[0, 8, 16, 24].map(at=>(value >>> at) & 0xff);

/**
 * A window painted red through its DC (16x16 at its client's corner), then
 * its messages dispatched -- its WM_PAINT ends the pass the desktop is shown
 * after -- until a WM_KEYDOWN; ExitProcess(its virtual key).
 */
function paintsThenWaits(){
    return buildExe({
        imports: {
            'USER32.dll': ['RegisterClassA', 'CreateWindowExA', 'DefWindowProcA', 'GetMessageA',
                'DispatchMessageA', 'GetDC', 'ReleaseDC', 'FillRect'],
            'GDI32.dll': ['CreateSolidBrush'],
            'KERNEL32.dll': ['ExitProcess'],
        },
        data: {
            className: [...Buffer.from('BottlifyPaint'), 0],
            wndclass: new Array(40).fill(0),
            msg: new Array(28).fill(0),
            rect: [...u32(0), ...u32(0), ...u32(16), ...u32(16)],
        },
        codeSize: 0x100,
        code: ({ iat, at })=>{
            /** @param {number} value */
            const push = value=>[0x68, ...u32(value)];
            /** @param {string} name */
            const call = name=>[0xff, 0x15, ...u32(iat(name))];
            const dispatch = [...push(at('msg')), ...call('DispatchMessageA')];
            const wait = [
                0x6a, 0, 0x6a, 0, 0x6a, 0, ...push(at('msg')), ...call('GetMessageA'),
                // cmp dword [msg.message], WM_KEYDOWN
                0x81, 0x3d, ...u32(at('msg') + 4), ...u32(0x100),
                0x0f, 0x84, ...u32(dispatch.length + 5), //  je done
                ...dispatch,
            ];
            return [
                0xa1, ...u32(iat('DefWindowProcA')), 0xa3, ...u32(at('wndclass') + 4),
                0xc7, 0x05, ...u32(at('wndclass') + 36), ...u32(at('className')),
                ...push(at('wndclass')), ...call('RegisterClassA'),
                0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, ...push(64), ...push(96), 0x6a, 0, 0x6a, 0,
                ...push(0x10cf0000), ...push(at('className')), ...push(at('className')),
                0x6a, 0, ...call('CreateWindowExA'),
                0x89, 0xc7, //                               mov edi, eax
                ...push(0x0000ff), ...call('CreateSolidBrush'),
                0x89, 0xc3, //                               mov ebx, eax
                0x57, ...call('GetDC'),
                0x89, 0xc6, //                               mov esi, eax
                0x53, ...push(at('rect')), 0x56, ...call('FillRect'),
                0x56, 0x57, ...call('ReleaseDC'),
                ...wait,
                0xe9, ...u32(-(wait.length + 5)), //         jmp wait
                0xff, 0x35, ...u32(at('msg') + 8), //        done: push [msg.wParam]
                ...call('ExitProcess'),
            ];
        },
    });
}

/** Whether any upload the fake device took holds an opaque red pixel. @param {any} gpu */
const sawRed = gpu=>gpu.of('writeTexture').some((/** @type {any} */ write)=>{
    const bytes = /** @type {Uint8Array} */ (write.bytes);
    for (let at = 0; at + 3 < bytes.length; at += 4)
    {
        if (bytes[at] === 0 && bytes[at + 1] === 0 && bytes[at + 2] === 0xff)
        {
            return true;
        }
    }
    return false;
});

test('a child in a worker of its own leaves its parent its file, its registry value and its code',
    { timeout: 120000 }, async t=>{
        const [parent, child] = await Promise.all([
            readFile(new URL('../test/fixtures/spawn.exe', import.meta.url)),
            readFile(new URL('../test/fixtures/spawn_child.exe', import.meta.url)),
        ]);
        /** @type {any} */
        let memory;
        const executable = new Uint8Array(parent);
        const app = await createApp({
            executable,
            onRunMemory: run=>{
                memory = run;
            },
            imagePath: 'C:\\App\\spawn.exe',
            concurrency: 2,
            storage: { load: async()=>({
                files: [{ path: 'C:\\App\\spawn_child.exe', bytes: new Uint8Array(child) }],
            }) },
        });
        endsWithoutLoss(t, app);
        /** @type {string[]} */
        const output = [];
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
            output.push(text));
        /** @type {any[]} */
        const started = [];
        app.on('process-started', (/** @type {any} */ event)=>started.push(event));
        /** @type {any[]} */
        const libraries = [];
        app.on('libraries', (/** @type {any} */ event)=>libraries.push(event));
        const attach = t.mock.method(memory, 'attach');
        const code = await app.run({ timeoutMs: 90_000 });
        const starts = attach.mock.calls.map((/** @type {any} */ call)=>call.arguments[1])
            .filter((/** @type {any} */ options)=>options.extra?.options?.executable
                || options.extra?.imageRange);
        assert.equal(starts.length, 3);
        assert.equal(executable.length, parent.length, 'the caller still owns the root image');
        for (const { extra, transfer } of starts.slice(1))
        {
            assert.equal(extra.options.executable, undefined, 'no second file in JS');
            assert.equal(transfer, undefined, 'only a range in the run crosses');
            assert.equal(extra.imageRange.length, child.length);
            assert.ok(extra.imageRange.at >= 0);
            assert.ok(extra.imageRange.at + child.length <= memory.memory.buffer.byteLength);
        }
        const lines = output.join('').split('\r\n').filter(Boolean);
        assert.deepEqual(lines.filter(line=>line.startsWith('FAIL')), [], output.join(''));
        assert.equal(lines.filter(line=>line.startsWith('ok   ')).length, 10, output.join(''));
        assert.deepEqual(lines.filter(line=>!line.startsWith('ok   ')),
            ['child: first', 'child: second', 'parent: done'],
            'each child\'s output reached the run, before the parent went on');
        assert.equal(code, 0);
        assert.deepEqual(started.map(event=>[event.image, event.worker]),
            [['C:\\App\\spawn.exe', true], ['C:\\App\\spawn_child.exe', true],
                ['C:\\App\\spawn_child.exe', true]],
            'the program and both its children ran in workers of their own');
        assert.equal(libraries.length, 3, 'what each child\'s machine said reached the run\'s bus');
        assert.ok(libraries.every(event=>Array.isArray(event.loaded)));
    });

test('a same-thread child starts from the bundle without fetching its full archive',
    { timeout: 120000 }, async t=>{
        const child = buildExe({
            imports: { 'KERNEL32.dll': ['ExitProcess'] },
            code: ({ iat })=>[0x6a, 42, 0xff, 0x15, ...u32(iat('ExitProcess'))],
        });
        const root = await mkdtemp(join(tmpdir(), 'btl-src-'));
        const out = await mkdtemp(join(tmpdir(), 'btl-out-'));
        t.after(()=>rm(root, { recursive: true, force: true }));
        t.after(()=>rm(out, { recursive: true, force: true }));
        const archive = 4 * READ_AHEAD_BYTES;
        await writeFile(join(root, 'a.exe'), Buffer.concat([child, randomBytes(archive)]));
        const path = join(out, 'bundle.btl');
        await writeBundle({ root, output: path, blockSize: 64 * 1024 });
        const handle = await open(path, 'r');
        t.after(()=>handle.close());
        let fetched = 0;
        const app = await createApp({
            executable: waitingParent(),
            imagePath: 'C:\\parent.exe',
            concurrency: 1,
            bundle: { prefix: '', store: null, fetch: fromRead(async(offset, length)=>{
                fetched += length;
                const buffer = Buffer.alloc(length);
                await handle.read(buffer, 0, length, offset);
                return new Uint8Array(buffer);
            }) },
        });
        endsWithoutLoss(t, app);
        assert.equal(await app.run({ timeoutMs: 90_000 }), 42);
        t.diagnostic(`child bundle supplied ${fetched} bytes`);
        assert.ok(fetched > 0 && fetched < archive, `the bundle supplied ${fetched} bytes`);
    });

test('a child in a worker of its own reads what the run\'s bundle has not fetched yet',
    { timeout: 120000 }, async t=>{
        // CreateFileA("C:\\z\\data.bin", GENERIC_READ, FILE_SHARE_READ, 0, OPEN_EXISTING, 0, 0);
        // ReadFile(it, &byte, 1, &read, 0); ExitProcess(byte)
        const child = buildExe({
            imports: { 'KERNEL32.dll': ['CreateFileA', 'ReadFile', 'ExitProcess'] },
            data: { path: [...Buffer.from('C:\\z\\data.bin'), 0], byte: u32(0), read: u32(0) },
            code: ({ iat, at })=>[
                0x6a, 0, 0x6a, 0, 0x6a, 3, 0x6a, 0, 0x6a, 1, 0x68, ...u32(0x80000000),
                0x68, ...u32(at('path')), 0xff, 0x15, ...u32(iat('CreateFileA')),
                0x6a, 0, 0x68, ...u32(at('read')), 0x6a, 1, 0x68, ...u32(at('byte')), 0x50,
                0xff, 0x15, ...u32(iat('ReadFile')),
                0xff, 0x35, ...u32(at('byte')), 0xff, 0x15, ...u32(iat('ExitProcess')),
            ],
        });
        const parent = waitingParent();
        const root = await mkdtemp(join(tmpdir(), 'btl-src-'));
        const out = await mkdtemp(join(tmpdir(), 'btl-out-'));
        t.after(()=>rm(root, { recursive: true, force: true }));
        t.after(()=>rm(out, { recursive: true, force: true }));
        // An overlay belongs to the file, not to the sections mapped for execution.
        const archive = 8 << 20;
        await writeFile(join(root, 'a.exe'), Buffer.concat([child, Buffer.alloc(archive, 91)]));
        // Far enough past the image that fetching it does not bring the data.
        await mkdir(join(root, 'm'));
        await writeFile(join(root, 'm', 'big.bin'), randomBytes(4 * READ_AHEAD_BYTES));
        await mkdir(join(root, 'z'));
        await writeFile(join(root, 'z', 'data.bin'), Uint8Array.of(0x2a));
        const path = join(out, 'bundle.btl');
        await writeBundle({ root, output: path, blockSize: 64 * 1024 });
        const handle = await open(path, 'r');
        t.after(()=>handle.close());
        /** @type {[number, number][]} */
        const asked = [];
        /** @type {any} */
        let memory;
        const app = await createApp({
            executable: parent,
            imagePath: 'C:\\parent.exe',
            concurrency: 2,
            onRunMemory: run=>{
                memory = run;
            },
            bundle: { prefix: '', store: null, fetch: fromRead(async(offset, length)=>{
                asked.push([offset, length]);
                const buffer = Buffer.alloc(length);
                await handle.read(buffer, 0, length, offset);
                return new Uint8Array(buffer);
            }) },
        });
        endsWithoutLoss(t, app);
        /** @type {any[]} */
        const started = [];
        app.on('process-started', (/** @type {any} */ event)=>started.push(event.worker));
        const joining = memory.attach.bind(memory);
        /** @type {number[]} */
        const imageReads = [];
        const attach = t.mock.method(memory, 'attach', (/** @type {any} */ worker,
            /** @type {any} */ setup)=>
        {
            if (setup.extra?.options?.imagePath === 'C:\\parent.exe')
            {
                const volume = setup.handlers.volume;
                const call = volume.call;
                /** @param {string} letter @param {string} operation @param {any[]} args */
                volume.call = (letter, operation, args)=>{
                    if (operation === 'read' && args[0].at(-1)?.toLowerCase() === 'a.exe')
                    {
                        imageReads.push(args[2]);
                    }
                    return call(letter, operation, args);
                };
            }
            return joining(worker, setup);
        });
        const before = { count: 0 };
        app.on('process-started', ()=>{
            before.count = asked.length;
        });
        assert.equal(await app.run({ timeoutMs: 90_000 }), 0x2a,
            'the child read its byte out of the bundle');
        assert.deepEqual(started, [true, true], 'the program and its child, each in a worker');
        const start = attach.mock.calls.map((/** @type {any} */ c)=>c.arguments[1].extra)
            .find((/** @type {any} */ data)=>/a[.]exe$/i.test(data?.options?.imagePath));
        assert.equal(start.options.executable === undefined, true,
            'the child received no private image of the file');
        assert.equal(start.imagePlace.size, child.length + archive);
        assert.deepEqual(imageReads, [], 'the parent never made a second image snapshot');
        assert.ok(asked.length > before.count,
            'and the read was a miss the run fetched for it, across the link');
    });

test('a child in a worker of its own draws on the run\'s graphics worker, and the run shows it',
    { timeout: 120000 }, async t=>{
        const FRAMES = 3;
        const gpu = createFakeDevice();
        Object.assign(gpu.device, { queue: gpu.queue, features: new Set(),
            createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
        const { thread, worker, openWorker } = graphicsThread({ frames: 'pixels' });
        t.after(()=>thread.terminate());
        const post = worker.postMessage;
        /** @type {string[]} */
        const messages = [];
        worker.postMessage = (data, transfer)=>{
            if (data?.type)
            {
                messages.push(data.type);
            }
            post(data, transfer);
        };
        /** @type {any[]} */
        const fromWorker = [];
        thread.on('message', data=>fromWorker.push(data));
        const app = await createApp({
            executable: waitingParent(),
            imagePath: 'C:\\parent.exe',
            concurrency: 2,
            device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                canvas: gpu.canvas, adapter: { vendor: 'fake', architecture: '',
                    description: 'a stand-in' }, openWorker },
            storage: { load: async()=>({
                files: [{ path: 'C:\\a.exe', bytes: texturedFrames(FRAMES) }],
            }) },
        });
        endsWithoutLoss(t, app);
        /** @type {string[]} */
        const divergences = [];
        app.on('divergence', (/** @type {any} */ seen)=>divergences.push(seen.detail));
        /** @type {any[]} */
        const started = [];
        app.on('process-started', (/** @type {any} */ event)=>started.push(event.worker));
        /** @type {string[]} */
        const losses = [];
        app.on('loss', (/** @type {any} */ seen)=>losses.push(`${seen.api}: ${seen.detail}`));
        // The run's cache as the processes stand: the owners each is given there.
        // The run's own (its presenter's scratches) are out before any process.
        const runs = Object.keys(app.runCache().ownersOut);
        const owners = { out: new Set(), served: 0 };
        const watching = setInterval(()=>{
            const figures = app.runCache();
            Object.keys(figures.ownersOut).forEach(prefix=>owners.out.add(prefix));
            owners.served = Math.max(owners.served, figures.served);
        }, 5);
        try
        {
            assert.equal(await app.run({ timeoutMs: 90_000 }), 0, divergences.join('\n'));
        }
        finally
        {
            clearInterval(watching);
        }
        assert.deepEqual(started, [true, true], 'the program and its child, each in a worker');
        assert.deepEqual(divergences, []);
        assert.ok([...owners.out].filter(prefix=>!runs.includes(prefix)
            && prefix.startsWith('scratch/')).length >= 2,
        `each process's scratches under names of its own: ${[...owners.out]}`);
        const old = ['open', 'backend', 'root', 'client', 'forget', 'memory', 'showing', 'frames'];
        assert.deepEqual(messages.filter(type=>old.includes(type)), []);
        assert.ok(owners.served >= 2, 'the backend\'s names and the child\'s root\'s, by channel');
        for (let turns = 0; turns < 200 && app.runCache().served > 1; turns++)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        const after = app.runCache();
        assert.equal(after.served, 1, 'the root gone with its process, the backend\'s for the run');
        assert.deepEqual(Object.keys(after.ownersOut), runs,
            'nothing of the processes\' owners out, the run\'s own as they were');
        assert.equal(after.spaces.texels?.bodies ?? 0, 0, 'no texels left');
        assert.equal(after.ownerTails.owners, 0, 'and no tail');
        assert.deepEqual(losses, []);
        // Read back, its frames come on the run's link to the worker, not by message.
        assert.deepEqual(fromWorker.filter(message=>message.type === 'frame'), []);
        // Slow to its first frame, the child has its window shown before it, the desktop's size.
        const frames = app.presenter().presented().history.filter((/** @type {any} */ record)=>
            !record.failed && record.w === 64 && record.h === 32);
        assert.ok(frames.length >= 1, 'the child\'s device presented on the graphics worker, at'
            + ' its back buffer\'s size, and the run showed what came back');
    });

test('a tool reads the frames and the memory of a program in a worker of its own from that worker',
    { timeout: 120000 }, async t=>{
        // A program in a worker of its own keeps its frames, and their phases,
        // in its worker's journal: read from the run's thread, they were the
        // system's, and a slow frame of a game said nothing. Its memory is its
        // worker's too: a loop a profile named could not be read to see what
        // it waits for.
        const gpu = createFakeDevice();
        Object.assign(gpu.device, { queue: gpu.queue, features: new Set(),
            createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
        const { thread, openWorker } = graphicsThread({ frames: 'pixels' });
        t.after(()=>thread.terminate());
        const app = await createApp({
            executable: texturedFrames(400),
            imagePath: 'C:\\a.exe',
            concurrency: 2,
            device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                canvas: gpu.canvas, adapter: { vendor: 'fake', architecture: '',
                    description: 'a stand-in' }, openWorker },
        });
        endsWithoutLoss(t, app);
        let most = 0;
        let header = '';
        // Its figures lie in the run's memory, where its worker said they do.
        /** @type {ReturnType<typeof createLogReader> | null} */
        let reader = null;
        app.on('process-tables', (/** @type {any} */ { places })=>{
            const { memory } = app.log.memory().journal.dictionary;
            reader = places && createLogReader({ memory: journalPlaces(places, memory) });
        });
        let profiled = 0;
        const looking = setInterval(async()=>{
            most = Math.max(most, reader?.frames(50).length ?? 0);
            profiled = Math.max(profiled, reader?.profile(3).frames ?? 0);
            for (const one of await app.debug.processes())
            {
                const bytes = await Promise.resolve(app.debug.readOf(one.id, 0x400000, 2))
                    .catch(()=>null);
                // A read at the moment the process ends finds nothing: what
                // counts is that one read it while it ran.
                if (bytes && bytes.length === 2)
                {
                    header = String.fromCharCode(...bytes);
                }
            }
        }, 25);
        t.after(()=>clearInterval(looking));
        assert.equal(await app.run({ timeoutMs: 90_000 }), 0);
        clearInterval(looking);
        assert.ok(most > 0, 'its frames were read while it ran');
        assert.ok(profiled > 0, 'and its profile');
        assert.equal(reader, null, 'and they were taken back as it went');
        assert.equal(header, 'MZ', 'its image was read while it ran');
    });

test('a child in a worker of its own is sent the page\'s input while it stands',
    { timeout: 120000 }, async t=>{
        // A window, then GetMessageA until a WM_KEYDOWN; ExitProcess(its virtual key).
        const child = buildExe({
            imports: {
                'USER32.dll': ['RegisterClassA', 'CreateWindowExA', 'DefWindowProcA',
                    'GetMessageA'],
                'KERNEL32.dll': ['ExitProcess'],
            },
            data: {
                className: [...Buffer.from('BottlifyKeys'), 0],
                wndclass: new Array(40).fill(0),
                msg: new Array(28).fill(0),
            },
            codeSize: 0x100,
            code: ({ iat, at })=>{
                /** @param {number} value */
                const push = value=>[0x68, ...u32(value)];
                const wait = [
                    0x6a, 0, 0x6a, 0, 0x6a, 0, ...push(at('msg')),
                    0xff, 0x15, ...u32(iat('GetMessageA')),
                    // cmp dword [msg.message], WM_KEYDOWN
                    0x81, 0x3d, ...u32(at('msg') + 4), ...u32(0x100),
                ];
                return [
                    0xa1, ...u32(iat('DefWindowProcA')), 0xa3, ...u32(at('wndclass') + 4),
                    0xc7, 0x05, ...u32(at('wndclass') + 36), ...u32(at('className')),
                    ...push(at('wndclass')), 0xff, 0x15, ...u32(iat('RegisterClassA')),
                    0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, ...push(32), ...push(64), 0x6a, 0, 0x6a, 0,
                    ...push(0x10cf0000), ...push(at('className')), ...push(at('className')),
                    0x6a, 0, 0xff, 0x15, ...u32(iat('CreateWindowExA')),
                    ...wait,
                    0x0f, 0x85, ...u32(-(wait.length + 6)), //   jne wait
                    0xff, 0x35, ...u32(at('msg') + 8), //        push [msg.wParam]
                    0xff, 0x15, ...u32(iat('ExitProcess')),
                ];
            },
        });
        const app = await createApp({
            executable: waitingParent(),
            imagePath: 'C:\\parent.exe',
            concurrency: 2,
            storage: { load: async()=>({ files: [{ path: 'C:\\a.exe', bytes: child }] }) },
        });
        endsWithoutLoss(t, app);
        /** @type {ReturnType<typeof setInterval> | null} */
        let pressing = null;
        app.on('process-started', (/** @type {any} */ event)=>{
            if (event.worker && event.image === 'C:\\a.exe')
            {
                pressing = setInterval(()=>{
                    app.input.send({ kind: 'key', code: 'KeyA', down: true });
                    app.input.send({ kind: 'key', code: 'KeyA', down: false });
                }, 50);
            }
        });
        t.after(()=>clearInterval(/** @type {any} */ (pressing)));
        assert.equal(await app.run({ timeoutMs: 90_000 }), 0x41,
            'the child read the A its window was sent');
        assert.ok(pressing, 'it ran in a worker of its own');
    });

test('a child in a worker of its own mixes on the run\'s table and its whole arena, nothing set'
    + ' aside for it, and every span is free once it ended',
{ timeout: 120000 }, async t=>{
    // The child plays a tone through a DirectSound buffer and exits.
    const app = await createApp({
        executable: waitingParent(),
        imagePath: 'C:\\parent.exe',
        concurrency: 2,
        storage: { load: async()=>({ files: [{ path: 'C:\\a.exe', bytes: directSoundTone() }] }) },
    });
    endsWithoutLoss(t, app);
    // The arena is the run's sound output's, which this thread keeps.
    const output = ()=>app.diagnostics().find((/** @type {any} */ layer)=>
        layer.name === 'system-audio').metrics;
    const arenaFree = ()=>output().arenaFree;
    /** @type {number[]} */
    const freeAtStart = [];
    /** @type {any[]} */
    const childLayers = [];
    app.on('process-started', ()=>freeAtStart.push(arenaFree()));
    app.on('process-resumed', (/** @type {any} */ event)=>childLayers.push(event.diagnostics));
    assert.equal(await app.run({ timeoutMs: 90_000 }), 0);
    assert.deepEqual(freeAtStart, [RESERVED_MOST, RESERVED_MOST],
        'nothing of the arena set aside for the program or its child as they start');
    const child = childLayers[0]?.find((/** @type {any} */ layer)=>layer.name === 'audio')?.metrics;
    assert.ok(child?.buffers >= 1, 'the child made its sound buffer');
    assert.equal(child?.arenaAt, output().arenaAt, 'its mixer on the run\'s arena');
    assert.equal(child?.arenaFree, RESERVED_MOST, 'the whole of it');
    assert.equal(arenaFree(), RESERVED_MOST, 'every span free once both were gone');
});

for (const where of ['in its own place', 'in a worker of its own'])
{
    test(`a program ${where} paints its window and the run shows it, while it waits idle`,
        { timeout: 120000 }, async t=>{
            const gpu = createFakeDevice();
            Object.assign(gpu.device, { queue: gpu.queue, features: new Set(),
                createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
            const across = where !== 'in its own place';
            const app = await createApp({
                executable: across ? waitingParent() : paintsThenWaits(),
                imagePath: 'C:\\parent.exe',
                ...across ? { concurrency: 2 } : {},
                device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                    canvas: gpu.canvas },
                storage: { load: async()=>({
                    files: [{ path: 'C:\\a.exe', bytes: paintsThenWaits() }],
                }) },
            });
            endsWithoutLoss(t, app);
            let red = false;
            const looking = setInterval(()=>{
                red ||= sawRed(gpu);
                if (red)
                {
                    // Only once its picture is up is it told to go.
                    app.input.send({ kind: 'key', code: 'KeyA', down: true });
                }
            }, 50);
            t.after(()=>clearInterval(looking));
            assert.equal(await app.run({ timeoutMs: 90_000 }), 0x41);
            assert.ok(red, 'the red it painted reached the GPU');
        });
}

test('a child in a worker of its own is among the processes standing, with its own diagnostics',
    { timeout: 120000 }, async t=>{
        const app = await createApp({
            executable: waitingParent(),
            imagePath: 'C:\\parent.exe',
            concurrency: 2,
            storage: { load: async()=>({
                files: [{ path: 'C:\\a.exe', bytes: paintsThenWaits() }],
            }) },
        });
        endsWithoutLoss(t, app);
        /** @type {any[]} */
        let standing = [];
        /** @type {ReturnType<typeof setInterval> | null} */
        let pressing = null;
        const asking = setInterval(async()=>{
            const now = await app.standing();
            if (!pressing && now.length === 2 && now[1].diagnostics)
            {
                standing = now;
                // Asked while it stood; now it may go.
                pressing = setInterval(()=>app.input.send({ kind: 'key', code: 'KeyA',
                    down: true }), 50);
            }
        }, 100);
        t.after(()=>{
            clearInterval(asking);
            clearInterval(/** @type {any} */ (pressing));
        });
        assert.equal(await app.run({ timeoutMs: 90_000 }), 0x41);
        assert.deepEqual(standing.map(process=>process.image), ['C:\\parent.exe', 'C:\\a.exe']);
        const child = standing[1].diagnostics;
        assert.ok(child.find((/** @type {any} */ layer)=>layer.name === 'win32'),
            'its layers, as it reports them');
    });

test('where processes run at once, the run\'s own program runs in a worker of its own: this'
    + ' thread keeps the system, and asks the program for what only it has',
{ timeout: 120000 }, async t=>{
    const exe = await readFile(new URL('../test/fixtures/hello.exe', import.meta.url));
    const app = await createApp({
        executable: new Uint8Array(exe),
        imagePath: 'C:\\hello.exe',
        concurrency: 2,
        storage: { load: async()=>({ files: [{ path: 'C:\\note.txt',
            bytes: new TextEncoder().encode('kept') }] }) },
    });
    endsWithoutLoss(t, app);
    /** @type {string[]} */
    const output = [];
    app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>output.push(text));
    /** @type {any[]} */
    const started = [];
    app.on('process-started', (/** @type {any} */ event)=>{
        started.push(event);
    });
    const running = app.run({ timeoutMs: 90_000 });
    assert.equal(await running, 0);
    assert.equal(output.join(''), 'Hello from Bottlify\r\n');
    assert.deepEqual(started.map(event=>[event.image, event.worker]), [['C:\\hello.exe', true]],
        'the program started in a worker of its own');
    assert.deepEqual(await app.files.read('C:\\note.txt'), new TextEncoder().encode('kept'),
        'the session\'s files are on the run\'s volume, here');
    assert.ok(app.registry().root, 'the registry is the run\'s, here');
    const tables = app.diagnostics();
    /** @param {string} name */
    const table = name=>tables.find((/** @type {any} */ layer)=>layer.name === name);
    assert.ok(table('cpu')?.metrics.instructions > 0,
        'the run\'s processor table is the program\'s, as it ended in its worker');
    // The program's journal -- its phases and frames -- and its sound are what
    // a reader wants under their names, as where it runs on the engine thread;
    // this thread's journal and sound output are beside them.
    assert.ok(Array.isArray(table('log')?.metrics.topPhases)
        && table('log').metrics.topPhases.some((/** @type {string} */ phase)=>
            phase.startsWith('guest ')), 'the program\'s phases are the run\'s log');
    assert.ok(table('system-log'), 'this thread\'s journal is beside it');
    assert.ok(table('audio') && table('system-audio'), 'and so is each one\'s sound');
    const { roomWaits, roomWaitedMs, roomWaitedMsPeak } = table('engine-link').metrics;
    assert.ok([roomWaits, roomWaitedMs, roomWaitedMsPeak].every(Number.isFinite),
        'how long this thread stood to send to it');
});

for (const concurrency of /** @type {const} */ ([1, 2]))
{
    test(`an uncached bundle DLL loads without its archive, concurrency ${concurrency}`,
        { timeout: 120000 }, async t=>{
            // Seven: mov eax, 7; ret. DllMain: mov eax, TRUE; ret 12.
            const library = buildExe({
                dll: true,
                imageBase: 0x01000000,
                imports: { 'KERNEL32.dll': ['GetStdHandle'] },
                exports: [{ name: 'Seven', offset: 8 }],
                code: ()=>[0xb8, ...u32(1), 0xc2, 0x0c, 0x00, 0x90, 0xb8, ...u32(7), 0xc3],
            });
            const program = buildExe({
                imports: { 'probe.dll': ['Seven'], 'KERNEL32.dll': ['ExitProcess'] },
                code: ({ iat })=>[0xff, 0x15, ...u32(iat('Seven')), 0x50,
                    0xff, 0x15, ...u32(iat('ExitProcess'))],
            });
            const root = await mkdtemp(join(tmpdir(), 'btl-src-'));
            const out = await mkdtemp(join(tmpdir(), 'btl-out-'));
            t.after(()=>rm(root, { recursive: true, force: true }));
            t.after(()=>rm(out, { recursive: true, force: true }));
            await mkdir(join(root, 'm'));
            await writeFile(join(root, 'm', 'big.bin'), randomBytes(4 * READ_AHEAD_BYTES));
            await mkdir(join(root, 'z'));
            const archive = 4 * READ_AHEAD_BYTES;
            await writeFile(join(root, 'z', 'probe.dll'),
                Buffer.concat([library, randomBytes(archive)]));
            const path = join(out, 'bundle.btl');
            await writeBundle({ root, output: path, blockSize: 64 * 1024 });
            const handle = await open(path, 'r');
            t.after(()=>handle.close());
            let fetched = 0;
            const app = await createApp({
                executable: program,
                imagePath: 'C:\\z\\program.exe',
                concurrency,
                bundle: { prefix: '', store: null, fetch: fromRead(async(offset, length)=>{
                    fetched += length;
                    const buffer = Buffer.alloc(length);
                    await handle.read(buffer, 0, length, offset);
                    return new Uint8Array(buffer);
                }) },
            });
            endsWithoutLoss(t, app);
            assert.equal(await app.run({ timeoutMs: 90_000 }), 7,
                'the program called the export of the bundled library');
            t.diagnostic(`library bundle supplied ${fetched} bytes`);
            assert.ok(fetched > 0 && fetched < archive, `the bundle supplied ${fetched} bytes`);
        });
}

test('a launcher in a worker of its own that starts its game and exits leaves the game running',
    { timeout: 120000 }, async t=>{
    // CreateProcessA(NULL, "C:\\game.exe", ...); ExitProcess(0)
        const launcher = buildExe({
            imports: { 'KERNEL32.dll': ['CreateProcessA', 'ExitProcess'] },
            data: {
                command: [...Buffer.from('C:\\game.exe'), 0],
                startup: [...u32(68), ...new Array(64).fill(0)],
                info: new Array(16).fill(0),
            },
            codeSize: 0x60,
            code: ({ iat, at })=>[
                0x68, ...u32(at('info')), 0x68, ...u32(at('startup')),
                0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0,
                0x68, ...u32(at('command')), 0x6a, 0,
                0xff, 0x15, ...u32(iat('CreateProcessA')),
                0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess')),
            ],
        });
        // Sleep(300); ExitProcess(9)
        const game = buildExe({
            imports: { 'KERNEL32.dll': ['Sleep', 'ExitProcess'] },
            code: ({ iat })=>[0x68, ...u32(300), 0xff, 0x15, ...u32(iat('Sleep')),
                0x6a, 9, 0xff, 0x15, ...u32(iat('ExitProcess'))],
        });
        const app = await createApp({
            executable: launcher,
            imagePath: 'C:\\launcher.exe',
            concurrency: 2,
            storage: { load: async()=>({ files: [{ path: 'C:\\game.exe', bytes: game }] }) },
        });
        endsWithoutLoss(t, app);
        /** @type {[string, boolean][]} */
        const started = [];
        app.on('process-started', (/** @type {any} */ event)=>
            started.push([event.image, event.worker === true]));
        assert.equal(await app.run({ timeoutMs: 90_000 }), 9, 'the run\'s code is the game\'s');
        assert.deepEqual(started, [['C:\\launcher.exe', true], ['C:\\game.exe', true]]);
    });

test('a report asked while the game of an exited launcher runs answers the game',
    { timeout: 120000 }, async t=>{
        const gamePath = 'C:\\game.exe';
        const launcher = buildExe({
            imports: { 'KERNEL32.dll': ['CreateProcessA', 'ExitProcess'] },
            data: {
                command: [...Buffer.from(gamePath), 0],
                startup: [...u32(68), ...new Array(64).fill(0)],
                info: new Array(16).fill(0),
            },
            codeSize: 0x60,
            code: ({ iat, at })=>[
                0x68, ...u32(at('info')), 0x68, ...u32(at('startup')),
                0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0,
                0x68, ...u32(at('command')), 0x6a, 0,
                0xff, 0x15, ...u32(iat('CreateProcessA')),
                0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess')),
            ],
        });
        // Sleep(4000); ExitProcess(9)
        const game = buildExe({
            imports: { 'KERNEL32.dll': ['Sleep', 'ExitProcess'] },
            code: ({ iat })=>[0x68, ...u32(12000), 0xff, 0x15, ...u32(iat('Sleep')),
                0x6a, 9, 0xff, 0x15, ...u32(iat('ExitProcess'))],
        });
        const app = await createApp({
            executable: launcher,
            imagePath: 'C:\\launcher.exe',
            concurrency: 2,
            watchBuffers: true,
            watchFileReads: true,
            storage: { load: async()=>({ files: [{ path: gamePath, bytes: game }] }) },
        });
        endsWithoutLoss(t, app);
        const started = new Set();
        app.on('process-started', (/** @type {any} */ event)=>started.add(event.image));
        const running = app.run({ timeoutMs: 90_000 });
        const deadline = Date.now() + 30_000;
        while (!started.has(gamePath) && Date.now() < deadline)
        {
            await new Promise(resolve=>setTimeout(resolve, 20));
        }
        assert.ok(started.has(gamePath), 'the game started');
        // The launcher exits right after it starts the game; the game sleeps on.
        await new Promise(resolve=>setTimeout(resolve, 1500));
        const report = await app.report();
        assert.ok(Array.isArray(report.diagnostics), 'the report came');
        assert.equal(report.buffers?.status, 'ready', 'with the buffers of the run');
        const volume = report.diagnostics.find((/** @type {any} */ table)=>
            table.name === 'filesystem');
        assert.ok(Array.isArray(volume?.metrics.readArrays?.callers),
            'the game\'s volume counts the arrays it is read by');
        assert.equal(await running, 9);
    });

test('a program in a worker of its own that is stopped leaves the run its tables as they stood',
    { timeout: 120000 }, async t=>{
        // jmp $: it never ends by itself.
        const program = buildExe({
            imports: { 'KERNEL32.dll': ['ExitProcess'] },
            code: ()=>[0xeb, 0xfe],
        });
        const app = await createApp({
            executable: program,
            imagePath: 'C:\\spin.exe',
            concurrency: 2,
        });
        endsWithoutLoss(t, app);
        /** @type {any[]} */
        const errors = [];
        app.on('error', (/** @type {any} */ payload)=>errors.push(payload));
        // The limit is what stops it, counted from the worker's own first turn.
        await assert.rejects(app.run({ timeoutMs: 3000 }), { reason: 'runaway' });
        assert.ok(errors.some(payload=>payload.reason === 'process'), 'the stop was said');
        const cpu = app.diagnostics().find((/** @type {any} */ layer)=>layer.name === 'cpu');
        assert.ok(cpu?.metrics.instructions > 0, 'what it ran is still read');
    });

test('a program in a worker of its own whose tables run past what its link gathers is asked'
    + ' them while it runs, and answers them whole', { timeout: 120000 }, async t=>{
    // Cork with a game's wide diagnostics: its tables come to some 2 MB, past the 1 MiB its
    // link to the run gathers a record in. Cellar refused the answer, and the throw ended the
    // program with a fault of its own.
    const engine = new URL('../../cork/src/index.js', import.meta.url).href;
    const wideEngine = `data:text/javascript,${encodeURIComponent(`
        import { createEngine as createCork } from '${engine}';
        export * from '${engine}';
        export function createEngine(env){
            const runtime = createCork(env);
            const own = runtime.diagnostics.bind(runtime);
            runtime.diagnostics = ()=>({ ...own(), exitsWide: Array.from({ length: 50000 },
                (_, i)=>({ target: '0x' + (0x401000 + i * 16).toString(16), count: i })) });
            return runtime;
        }`)}`;
    // Sleep(3000); ExitProcess(7)
    const program = buildExe({
        imports: { 'KERNEL32.dll': ['Sleep', 'ExitProcess'] },
        code: ({ iat })=>[0x68, ...u32(3000), 0xff, 0x15, ...u32(iat('Sleep')),
            0x6a, 7, 0xff, 0x15, ...u32(iat('ExitProcess'))],
    });
    const app = await createApp({ executable: program, imagePath: 'C:\\wide.exe',
        concurrency: 2, cork: { moduleUrl: wideEngine } });
    endsWithoutLoss(t, app);
    const running = app.run({ timeoutMs: 90_000 });
    let wide = 0;
    for (let turn = 0; turn < 200 && wide === 0; turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 20));
        const cpu = (await app.debug.tables()).find((/** @type {any} */ layer)=>layer.name === 'cpu');
        wide = JSON.stringify(cpu ?? null).match(/"exitsWide":\[/g)?.length ?? 0;
    }
    assert.ok(wide > 0, 'its tables came whole while it ran');
    assert.equal(await running, 7, 'and it ran to its end');
});

/**
 * A parent that waits for its child in a worker of its own, which is killed as it stands or told
 * to end: the pages free once both are gone, and what was lost.
 *
 * @param {any} t @param {number} cores @param {boolean} kills
 */
const childGone = async(t, cores, kills)=>{
    /** @type {any} */
    let run;
    /** @type {any} */
    let child = null;
    /** @type {string[]} */
    const losses = [];
    const app = await createApp({
        executable: waitingParent(),
        imagePath: 'C:\\parent.exe',
        concurrency: 2,
        memorySize: 256 << 20,
        cpu: { cores },
        onRunMemory: (/** @type {any} */ memory)=>{
            run = memory;
            const { attach } = memory;
            memory.attach = (/** @type {any} */ worker, /** @type {any} */ how)=>{
                child = how.extra?.imagePlace === undefined && !how.extra?.imageRange ? child
                    : worker;
                return attach(worker, how);
            };
        },
        storage: { load: async()=>({
            files: [{ path: 'C:\\a.exe', bytes: paintsThenWaits() }],
        }) },
    });
    endsWithoutLoss(t, app);
    app.on('loss', (/** @type {any} */ event)=>losses.push(event.detail));
    let stood = false;
    const asking = setInterval(async()=>{
        const now = await app.standing();
        if (stood)
        {
            kills || app.input.send({ kind: 'key', code: 'KeyA', down: true });
        }
        else if (now.length === 2 && now[1].diagnostics)
        {
            stood = true;
            assert.equal(run.pages.figures().spaces, 2);
            kills && child.terminate();
        }
    }, 100);
    t.after(()=>clearInterval(asking));
    await app.run({ timeoutMs: 60_000 }).catch(()=>{});
    assert.ok(stood, 'the child stood');
    const { spaces, held, committed } = run.pages.figures();
    return { figures: [spaces, held, committed], free: run.pages.free(), losses };
};

for (const cores of [1, 3])
{
    test(`a child in a worker of its own that is killed leaves the run as much memory as one that`
        + ` ends, on ${cores} executor(s)`, { timeout: 120000 }, async t=>{
        const ended = await childGone(t, cores, false);
        const killed = await childGone(t, cores, true);
        assert.deepEqual([ended.figures, killed.figures], [[0, 0, 0], [0, 0, 0]]);
        assert.ok(killed.free >= ended.free - 8, `${killed.free} pages free, ${ended.free}`);
        assert.deepEqual(killed.losses.filter(one=>/memory stays/.test(one)), []);
    });
}

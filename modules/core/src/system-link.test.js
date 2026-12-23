/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { RunNames } from './system/object-names.js';
import { Worker } from 'node:worker_threads';
import { createLinkMemory, createMemory, openLink } from '@bottlify/cellar';
import { objectHandlers } from './system-objects.js';
import { bufferPort } from './system/port.js';
import { GuestSpan } from './system/byte-source.js';
import { trackedRun } from './system/byte-range.fixture.js';
import { REGISTRY, askSystem, remoteSystem, systemHandlers } from './system-link.js';
import { createRegistryService } from './layers/win32/advapi32/registry-service.js';
import { HKEY_LOCAL_MACHINE, createHive } from './layers/win32/advapi32/registry.js';
import { createWindowDirectory } from './layers/win32/user32/directory.js';
import { createWindowManager, windowCells } from './layers/win32/user32/manager.js';

test('a process across a link writes the run\'s registry, takes the run\'s ids, and finds the'
    + ' windows of a process here', { timeout: 30000 }, async()=>{
    const windows = createWindowDirectory();
    const game = windows.open(0x2000);
    /** @type {number[][]} */
    const posted = [];
    windows.attach(0x2000, {
        find: (parent, after, className)=>(parent === 0 && after === 0
            && className?.toLowerCase() === 'game' ? game : 0),
        describe: hwnd=>(hwnd === game ? { threadId: 0x2001, className: 'Game', title: 'Game' }
            : null),
        post: (hwnd, message, wParam, lParam)=>{
            posted.push([hwnd, message, wParam, lParam]);
            return true;
        },
        send: ()=>null,
        answer: ()=>null,
        withdraw: ()=>{},
    });
    const system = {
        registry: createRegistryService(createHive()),
        ids: { thread: 1, process: 0x2008 },
        volume: { drives: new Map(), volumes: new Map(), writables: new Map(),
            watchers: new Set() },
        windows,
        fileSecurity: new Map(),
    };
    const { a, b } = createLinkMemory();
    const exited = { kind: 'event', signalled: true, manualReset: true, waiters: [] };
    const { objects } = objectHandlers({ table: new RunNames(), run: /** @type {any} */ ({}), wake(){},
        processes: new Map([[0xffffffff, { exited, completed: true, exitCode: 42 }]]) });
    const link = openLink(a, { ...systemHandlers(system), objects });
    const serving = link.serve();
    const answer = await new Promise((resolve, reject)=>{
        const worker = new Worker(`
            const { workerData, parentPort } = require('node:worker_threads');
            (async()=>{
                const [{ openLink }, { remoteSystem }] = await Promise.all([
                    import(workerData.link), import(workerData.system)]);
                const link = openLink(workerData.end, {});
                const system = remoteSystem((target, method, args)=>
                    link.ask(target, method, args));
                const machine = system.registry.root(workerData.machine);
                const made = system.registry.create(machine, 'SOFTWARE\\\\Child');
                system.registry.setValue(made.key, 'Ran', 4, Uint8Array.of(1, 0, 0, 0));
                // Bytes past a link's threshold lie in its stash for the handler alone:
                // the second value's go where the first's were.
                system.registry.setValue(made.key, 'Big', 3, new Uint8Array(4096).fill(7));
                system.registry.setValue(made.key, 'Next', 3, new Uint8Array(4096).fill(9));
                system.fileSecurity.set('first', { dacl: new Uint8Array(2048).fill(5) });
                system.fileSecurity.set('second', { dacl: new Uint8Array(2048).fill(6) });
                const ids = [system.ids.take('process', 8), system.ids.take('process', 8)];
                const hello = system.windows.register('Hello');
                const found = system.windows.find(0x2010, 0, 0, 'game', null);
                const described = system.windows.describe(found, 0x2010);
                const sent = system.windows.post(0x2010, found, 0x401, 0xffffffff, 0x80000000);
                const stale = system.windows.post(0x2010, 0, 0x401, 1, 2);
                const process = system.objects.process(0xffffffff);
                const poll = system.objects.poll(process.id, 1);
                const exit = system.objects.exitCode(0xffffffff);
                parentPort.postMessage({ ids, hello, found, described, sent, stale, poll, exit });
            })().catch(e=>parentPort.postMessage({ error: String(e && e.stack || e) }));`,
        { eval: true, workerData: { end: b, machine: HKEY_LOCAL_MACHINE,
            link: import.meta.resolve('@bottlify/cellar'),
            system: new URL('./system-link.js', import.meta.url).href } });
        worker.once('message', message=>{
            worker.terminate();
            if (message.error)
            {
                reject(new Error(message.error));
            }
            else
            {
                resolve(message);
            }
        });
        worker.once('error', reject);
    });
    assert.deepEqual(answer, { ids: [0x2008, 0x2010], hello: system.windows.register('hello'),
        found: game, sent: true, stale: false, poll: 0, exit: 42,
        described: { threadId: 0x2001, className: 'Game', title: 'Game', processId: 0x2000 } });
    assert.deepEqual(posted, [[game, 0x401, 0xffffffff, 0x80000000]],
        'the directory delivered one post over Link to the owning process');
    assert.equal(system.ids.process, 0x2018, 'the run\'s counter moved');
    const machine = /** @type {number} */ (system.registry.root(HKEY_LOCAL_MACHINE));
    const child = /** @type {number} */ (system.registry.open(machine, 'SOFTWARE\\Child'));
    assert.deepEqual([...(system.registry.getValue(child, 'ran')?.data ?? [])], [1, 0, 0, 0],
        'the value the other thread set is in the run\'s registry');
    assert.ok(system.registry.getValue(child, 'big')?.data.every(byte=>byte === 7),
        'a value of 4 KiB is the run\'s own bytes, not the link\'s');
    assert.ok(system.fileSecurity.get('first')?.dacl.every((/** @type {number} */ byte)=>
        byte === 5), 'and a descriptor kept past its call');
    link.close();
    await serving;
});

test('every registry call a process makes reaches the run\'s registry from a worker', ()=>{
    // RegQueryInfoKey asks the key's class: a process in a worker (ngen under
    // concurrency) that could not ask it ended in a TypeError.
    // `asMachine` is the remote's own: its function cannot cross, its writes do
    // (`machineWrite`).
    const systemOnly = new Set(['onChanged', 'toJSON', 'fromJSON', 'fillFromJSON', 'asMachine']);
    const service = createRegistryService(createHive());
    assert.deepEqual(Object.keys(service).filter(name=>!systemOnly.has(name)).sort(),
        [...REGISTRY].sort());
});

test('what a process across a link lays as the machine\'s is furnished and announces nothing',
    async()=>{
        const system = {
            registry: createRegistryService(createHive()),
            ids: { thread: 1, process: 0x2008 },
            volume: { drives: new Map(), volumes: new Map(), writables: new Map(),
                watchers: new Set() },
            windows: createWindowDirectory(),
            fileSecurity: new Map(),
        };
        let announced = 0;
        system.registry.onChanged(()=>announced++);
        const engine = /** @type {Record<string, any>} */ (systemHandlers(system));
        const remote = /** @type {any} */ (remoteSystem((target, method, args)=>
            engine[target][method](...args), {}));
        const HKEY_CURRENT_USER = 0x80000001;
        const REG_SZ = 1;
        const root = remote.registry.root(HKEY_CURRENT_USER);
        const wallpaper = Uint8Array.of(0);
        const key = remote.registry.asMachine(()=>{
            const made = remote.registry.create(root, 'Control Panel\\Desktop').key;
            remote.registry.setValue(made, 'Wallpaper', REG_SZ, wallpaper);
            return made;
        });
        await Promise.resolve();
        assert.equal(announced, 0, 'the machine\'s own keys, laid from a worker, are no change');
        assert.equal(system.registry.getValue(key, 'Wallpaper')?.furnished, true);
        assert.equal(system.registry.getValue(key, 'Wallpaper')?.data, wallpaper,
            'the machine write keeps the handler-owned bytes');
        remote.registry.setValue(key, 'Wallpaper', REG_SZ, Uint8Array.of(65, 0));
        await Promise.resolve();
        assert.equal(announced, 1, 'the program\'s write from a worker is');
    });

test('the descriptors a process across a link sets on a file are the run\'s, read by any process',
    ()=>{
        // A setup writes a file's DACL in one process and a service reads it in
        // another: each in a worker of its own keeps nothing of it there.
        const system = {
            registry: createRegistryService(createHive()),
            ids: { thread: 1, process: 0x2008 },
            volume: { drives: new Map(), volumes: new Map(), writables: new Map(),
                watchers: new Set() },
            windows: createWindowDirectory(),
            fileSecurity: new Map(),
        };
        const engine = /** @type {Record<string, any>} */ (systemHandlers(system));
        const across = ()=>/** @type {any} */ (remoteSystem((target, method, args)=>
            engine[target][method](...args), {}));
        const setup = across();
        const service = across();
        const dacl = Uint8Array.of(2, 0, 8, 0);
        setup.fileSecurity.set('c:\\app\\data', { dacl });
        assert.equal(system.fileSecurity.get('c:\\app\\data').dacl, dacl,
            'the whole decoded descriptor part already belongs to the handler');
        assert.deepEqual(system.fileSecurity.get('c:\\app\\data'), { dacl });
        assert.deepEqual(service.fileSecurity.get('c:\\app\\data'), { dacl });
        assert.equal(service.fileSecurity.get('c:\\other'), undefined);
    });

test('two processes on one link (a child beside its parent in a worker) each answer for their'
    + ' own windows', ()=>{
    const windows = createWindowDirectory();
    const system = {
        registry: createRegistryService(createHive()),
        ids: { thread: 1, process: 0x2008 },
        volume: { drives: new Map(), volumes: new Map(), writables: new Map(),
            watchers: new Set() },
        windows,
        fileSecurity: new Map(),
    };
    /** @type {Record<string, any>} */
    const across = {};
    const engine = /** @type {Record<string, any>} */ (systemHandlers(system,
        (target, method, args)=>across[target][method](...args)));
    const remote = /** @type {any} */ (remoteSystem((target, method, args)=>
        engine[target][method](...args), across));
    /** @param {number} hwnd @param {string} title */
    const endpoint = (hwnd, title)=>({
        find: ()=>0,
        describe: (/** @type {number} */ asked)=>(asked === hwnd
            ? { threadId: 1, className: 'OleMainThreadWndClass', title } : null),
        post: (/** @type {number} */ asked)=>asked === hwnd,
        send: ()=>null, answer: ()=>null, withdraw: ()=>{},
        lostForeground: ()=>{}, activate: ()=>false,
    });
    // ngen, then the worker process it started beside it: each makes a
    // window, and attaches after the other.
    const parentWindow = remote.windows.open(0x2000);
    remote.windows.attach(0x2000, endpoint(parentWindow, 'ngen'));
    const childWindow = remote.windows.open(0x2010);
    remote.windows.attach(0x2010, endpoint(childWindow, 'worker'));
    assert.equal(windows.describe(parentWindow, 0x3000)?.title, 'ngen',
        'the parent answers for its window though the child attached after it');
    assert.equal(windows.describe(childWindow, 0x3000)?.title, 'worker');
    assert.equal(windows.post(0x3000, childWindow, 0x401, 0, 0), true);
    remote.windows.detach(0x2010);
    assert.equal(windows.post(0x3000, childWindow, 0x401, 0, 0), false);
    assert.equal(windows.post(0x3000, parentWindow, 0x401, 0, 0), true);
    assert.equal(windows.describe(parentWindow, 0x3000)?.title, 'ngen',
        'and still does once the child is gone');
});

test('the run keeps which processes answer for their windows across a link, to detach those a'
    + ' gone link never did', ()=>{
    const windows = createWindowDirectory();
    const system = {
        registry: createRegistryService(createHive()),
        ids: { thread: 1, process: 0x2008 },
        volume: { drives: new Map(), volumes: new Map(), writables: new Map(),
            watchers: new Set() },
        windows,
        fileSecurity: new Map(),
    };
    /** @type {Set<number>} */
    const attached = new Set();
    let asked = 0;
    const engine = /** @type {Record<string, any>} */ (systemHandlers(system, ()=>{
        asked++;
        return { threadId: 1, className: 'X', title: 'gone' };
    }, attached));
    const hwnd = engine.windows.open(0x2000);
    engine.windows.attach(0x2000);
    engine.windows.attach(0x2010);
    engine.windows.detach(0x2010);
    assert.deepEqual([...attached], [0x2000], 'one said it ended; the other died');
    // What the run does as the link ends: nothing asks the gone process again.
    for (const id of attached)
    {
        windows.detach(id);
    }
    assert.equal(windows.describe(hwnd, 0x3000), null);
    assert.equal(asked, 0);
});

test('a system joined across a link says so, and the run\'s session is not its to save', ()=>{
    // `openSession` makes no saver for a process whose system is remote: its
    // writes land on the volume the run's own thread saves, and a saver there
    // rewrote the whole volume in every process ngen started.
    // No drives to join: the volume's first question answers an empty list.
    const system = remoteSystem((target, method)=>(method === 'drives' ? [] : null));
    assert.equal(system.remote, true);
    // Its hive's changes are the system's to save: nothing here listens.
    assert.equal(typeof system.registry.onChanged(), 'function');
});

// A process in a worker reading an image whose block is not here: the run's thread fetches,
// so the process waits for the block where it stands (`fetchNow`, `bringNow`) and goes on
// once it is in - a host call that touches the image cannot end its slice to wait - and a
// block a guest access waits for is only asked (`bring`).
test('a process across a link waits for a block of the run\'s bundle where it stands, the'
    + ' run\'s thread fetching it', { timeout: 30000 }, async()=>{
    const done = new Int32Array(new SharedArrayBuffer(8));
    /** @type {string[]} */
    const asked = [];
    /** @param {string} what @param {number} word */
    const later = (what, word)=>{
        asked.push(what);
        return new Promise(resolve=>setTimeout(()=>{
            Atomics.add(done, word, 1);
            resolve(undefined);
        }, 50));
    };
    const system = {
        registry: createRegistryService(createHive()),
        ids: { thread: 1, process: 0x2008 },
        volume: { drives: new Map(), volumes: new Map(), writables: new Map(),
            watchers: new Set() },
        windows: createWindowDirectory(),
        fileSecurity: new Map(),
        bundle: {
            fetch: (/** @type {any[]} */ needed)=>later(`fetch ${needed[0].index}`, 0),
            bring: (/** @type {string} */ space, /** @type {string} */ name)=>
                later(`bring ${space}${name}`, 1),
        },
    };
    const { a, b } = createLinkMemory();
    const link = openLink(a, systemHandlers(system));
    const serving = link.serve();
    try
    {
        const answer = await new Promise((resolve, reject)=>{
            const worker = new Worker(`
                const { workerData, parentPort } = require('node:worker_threads');
                (async()=>{
                    const [{ openLink }, { remoteSystem }] = await Promise.all([
                        import(workerData.link), import(workerData.system)]);
                    const link = openLink(workerData.end, {});
                    const done = workerData.done;
                    const system = remoteSystem((target, method, args)=>
                        link.ask(target, method, args), {}, link);
                    system.bundle.fetchNow([{ index: 7, offset: 0, packed: 1 }]);
                    const fetched = Atomics.load(done, 0);
                    system.bundle.bringNow('blocks/', 'f/3');
                    const brought = Atomics.load(done, 1);
                    system.bundle.bring('blocks/', 'f/4');
                    parentPort.postMessage({ fetched, brought });
                })().catch(e=>parentPort.postMessage({ error: String(e && e.stack || e) }));`,
            { eval: true, workerData: { end: b, done,
                link: import.meta.resolve('@bottlify/cellar'),
                system: new URL('./system-link.js', import.meta.url).href } });
            worker.once('message', message=>{
                worker.terminate();
                if (message.error)
                {
                    reject(new Error(message.error));
                }
                else
                {
                    resolve(message);
                }
            });
            worker.once('error', reject);
        });
        assert.deepEqual(answer, { fetched: 1, brought: 1 }, 'each went on once its block was in');
        await new Promise(resolve=>setTimeout(resolve, 100));
        assert.deepEqual(asked, ['fetch 7', 'bring blocks/f/3', 'bring blocks/f/4'],
            'the last only asked, not waited for');
    }
    finally
    {
        // A failure leaves no link served to keep the file from ending.
        link.close();
        await serving;
    }
});

test('a running worker discovers later creations and replacement by slot without a link call',
    { timeout: 30000 }, async t=>{
        const run = await createMemory({ memory: { hot: 8 << 20 } });
        const table = new RunNames(run);
        const first = objectHandlers({ table, run, wake(){} });
        const second = objectHandlers({ table, run, wake(){} });
        const memory = first.join();
        assert.ok(memory);
        assert.equal(second.join(), memory);
        const worker = new Worker(`
            const { workerData, parentPort } = require('node:worker_threads');
            (async()=>{
                const { remoteSystem } = await import(workerData.system);
                const remote = remoteSystem((target, method)=>{
                    if (target === 'volume' && method === 'drives')
                    {
                        return [];
                    }
                    throw new Error('unexpected link call ' + target + '.' + method);
                }, {}, undefined, null, null, workerData.memory);
                parentPort.on('message', kind=>{
                    const match = remote.objects.peek(kind, 'ready');
                    const wrong = remote.objects.peek('mutex', 'ready');
                    parentPort.postMessage([match.id, wrong.taken]);
                });
                parentPort.postMessage('ready');
            })();`, { eval: true, workerData: { memory,
            system: new URL('./system-link.js', import.meta.url).href } });
        t.after(async()=>{
            await worker.terminate();
            second.dispose();
            first.dispose();
            await run.close();
        });
        assert.deepEqual(await once(worker, 'message'), ['ready']);
        const a = /** @type {any} */ (first.objects.create('event', 'ready', {}));
        worker.postMessage('event');
        assert.deepEqual(await once(worker, 'message'), [[a.id, true]]);
        second.objects.reference(a.id);
        first.objects.close(a.id);
        assert.equal(table.get('ready')?.refs, 1);
        second.objects.close(a.id);
        const b = /** @type {any} */ (first.objects.create('semaphore', 'ready', { maximum: 3 }));
        worker.postMessage('semaphore');
        assert.deepEqual(await once(worker, 'message'), [[b.id, true]]);
        assert.throws(()=>second.objects.reference(a.id), /nothing is numbered/);
        second.objects.reference(b.id);
        second.objects.release(b.id, 1);
        assert.equal(first.objects.poll(b.id, 1), 0);
    });

test('window changes stay live through the run words or a directory without a run', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    for (const cells of [windowCells(), windowCells(run)])
    {
        const windows = createWindowDirectory({ cells });
        const clone = structuredClone(windows.cells);
        let asked = 0;
        const remote = /** @type {any} */ (remoteSystem((target, method)=>{
            if (target === 'windows')
            {
                asked++;
                return method === 'foreground' ? windows.foreground() : windows.focus();
            }
            return [];
        }, {}, undefined, null, clone));
        const other = clone ? createWindowManager({ cells: clone }) : windows.manager;
        const hwnd = 0xff123456;
        const rect = { left: 0, top: 0, right: 1, bottom: 1 };
        windows.publish({ hwnd, processId: 1, threadId: 2, parent: 0, owner: 0,
            className: 'Test', title: 'Focus', style: 0, exStyle: 0, rect, client: rect,
            visible: true, enabled: true, minimized: false, maximized: false,
            topmost: false, region: null });
        assert.equal(remote.windows.focus(), 0);
        windows.manager.setFocus(hwnd);
        windows.manager.setCapture(hwnd);
        assert.equal(remote.windows.foreground(), hwnd);
        assert.equal(remote.windows.focus(), hwnd);
        assert.equal(other.capture(), hwnd);
        other.releaseCapture();
        assert.equal(windows.manager.capture(), 0);
        windows.manager.remove(hwnd);
        assert.equal(remote.windows.foreground(), 0);
        assert.equal(remote.windows.focus(), 0);
        assert.equal(asked, cells ? 0 : 5);
    }
});

test('window calls lend a stable range through a relay until delivery or failure', async()=>{
    const run = await trackedRun();
    const guest = bufferPort(Uint8Array.of(0, 7, 8, 9));
    const span = new GuestSpan(guest, 1, 3);
    const request = { carried: { kind: 'text', bytes: span, terminator: 1 } };
    /** @type {Pick<import('@bottlify/cellar').Link, 'ask'>} */
    const relay = { ask(target, method, args){
        const bytes = args?.[2].carried.bytes;
        assert.equal(bytes.buffer, run.memory.buffer);
        guest.set8(1, 42);
        assert.equal(bytes.join(','), '7,8,9');
        return askSystem({ ask(_target, _method, forwarded){
            assert.equal(forwarded?.[2].carried.bytes, bytes);
            assert.equal(run.count(), 1);
            throw new Error('delivery failed');
        } }, run, 'endpoint', method, args ?? []);
    } };
    assert.throws(()=>askSystem(relay, run, 'windows', 'send', [1, 2, request]),
        /delivery failed/);
    assert.equal(request.carried.bytes, span);
    run.close();
});

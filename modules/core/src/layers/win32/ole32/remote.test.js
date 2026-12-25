/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import { guestOver } from '../common/guest.fixture.js';
import assert from 'node:assert/strict';
import {
    REGCLS_MULTIPLEUSE, REGCLS_SUSPENDED, createClassTable, createRemoting,
} from './remote.js';

const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';

const CLSID = '{91814EC0-B5F0-11D2-80B9-00104B1F6CEA}';

/** @param {Partial<import('./remote.js').Registration>} fields */
const entry = fields=>({ clsid: CLSID, endpoint: 1, object: 1, flags: REGCLS_MULTIPLEUSE,
    cookie: 1, suspended: false, used: false, ...fields });

test('a single-use class object serves one client; a multiple-use one serves every client', ()=>{
    const table = createClassTable();
    table.register(entry({ flags: 0 }));
    assert.ok(table.take(CLSID));
    assert.equal(table.take(CLSID), null, 'the next client starts a server of its own');

    table.register(entry({ cookie: 2 }));
    assert.ok(table.take(CLSID));
    assert.ok(table.take(CLSID));
});

test('a suspended registration is found only once the server resumes', ()=>{
    const table = createClassTable();
    table.register(entry({ flags: REGCLS_MULTIPLEUSE | REGCLS_SUSPENDED, suspended: true }));
    assert.equal(table.take(CLSID), null);
    table.resume(1);
    assert.ok(table.take(CLSID));
});

test('a client waits for the server it started, and stops waiting when that server ends',
    async()=>{
        const table = createClassTable();
        const waiting = table.whenRegistered(CLSID, new Promise(()=>{}));
        table.register(entry({}));
        assert.equal(await waiting, true);

        const other = createClassTable();
        /** @type {(value?: unknown) => void} */
        let end = ()=>{};
        const gaveUp = other.whenRegistered(CLSID, new Promise(resolve=>{
            end = resolve;
        }));
        end();
        assert.equal(await gaveUp, false, 'a server that exits without registering fails it');
    });

test('an ended process takes its registrations with it and runs its proxies down', async()=>{
    const table = createClassTable();
    const process = {};
    let rundowns = 0;
    const id = table.attach({ process, alive: true, deliver: async()=>({}),
        rundown: async()=>{
            rundowns++;
        } });
    table.register(entry({ endpoint: id }));
    await table.ended(process);
    assert.equal(table.take(CLSID), null);
    assert.equal(table.endpoint(id), null);
    assert.equal(rundowns, 1);
});

test('a suspended registration is handed to no new client until resumed again', ()=>{
    const table = createClassTable();
    table.register({ clsid: 'A', endpoint: 1, object: 1, flags: REGCLS_MULTIPLEUSE, cookie: 1,
        suspended: false, used: false });
    table.register({ clsid: 'B', endpoint: 2, object: 1, flags: REGCLS_MULTIPLEUSE, cookie: 1,
        suspended: false, used: false });
    table.suspend(1);
    assert.equal(table.take('A'), null);
    assert.equal(table.take('B')?.endpoint, 2, 'another process\'s registration is its own');
    table.resume(1);
    assert.equal(table.take('A')?.endpoint, 1);
});

test('an RPC endpoint is one process\'s: a second to claim it is refused, and it goes with its'
    + ' process', async()=>{
    const table = createClassTable();
    const first = {};
    const id = table.attach({ process: first, alive: true, deliver: async()=>({}),
        rundown: async()=>{} });
    const other = table.attach({ process: {}, alive: true, deliver: async()=>({}),
        rundown: async()=>{} });
    assert.equal(table.rpcServer('ncalrpc:one'), null);
    assert.equal(table.rpcListen('ncalrpc:one', id), true);
    assert.equal(table.rpcListen('ncalrpc:one', id), true, 'the process that has it asks again');
    assert.equal(table.rpcListen('ncalrpc:one', other), false, 'another process cannot have it');
    assert.equal(table.rpcServer('ncalrpc:one'), id);

    table.rpcUnlisten(id, 'ncalrpc:one');
    assert.equal(table.rpcServer('ncalrpc:one'), null);
    assert.equal(table.rpcListen('ncalrpc:one', other), true, 'and it is free again');

    assert.equal(table.rpcListen('ncacn_np:\\pipe\\two', id), true);
    assert.equal(table.rpcListen('ncalrpc:three', id), true);
    await table.ended(first);
    assert.equal(table.rpcServer('ncacn_np:\\pipe\\two'), null, 'what a process listened on goes');
    assert.equal(table.rpcServer('ncalrpc:three'), null);
    assert.equal(table.rpcServer('ncalrpc:one'), other, 'another process\'s stays');
});

/**
 * One process's channel over a memory of its own, whose one object answers
 * IUnknown's three and records the thread each call ran on.
 *
 * @param {{ exporter: string, worker?: boolean, window?: boolean,
 *     publish?: (object: any, iid: string) => number,
 *     whenModal?: (thread: unknown, wake: () => void) => () => void,
 *     modalPump?: (thread: unknown) => Promise<number>, windowsFor?: unknown[] }} options
 *     `window`: each apartment's hidden window, its message handled at the next turn;
 *     `windowsFor`: the thread each window was made for, as made
 */
function channel({ exporter, worker = true, window = false, modalPump, whenModal, publish,
    windowsFor = [] })
{
    const bytes = new Uint8Array(0x10000);
    const view = new DataView(bytes.buffer);
    const OBJECT = 0x1000;
    view.setUint32(OBJECT, 0x2000, true);
    [0x9000, 0x9001, 0x9002].forEach((method, slot)=>view.setUint32(0x2000 + slot * 4, method,
        true));
    let next = 0x4000;
    const MTA = Symbol('MTA');
    /** @type {[number, unknown][]} */
    const calls = [];
    /** @type {string[]} */
    const reported = [];
    let workers = 0;
    const table = createClassTable();
    const remoting = createRemoting({
        table,
        process: 'server',
        guest: guestOver(bytes),
        heap: { allocate: size=>{
            const at = next;
            next += (size + 7) & ~7;
            return at;
        }, free: ()=>true },
        call: async(method, args, thread)=>{
            calls.push([method, thread]);
            if (method === 0x9000)
            {
                view.setUint32(Number(args[2]), Number(args[0]), true);
            }
            return 0;
        },
        callerThread: ()=>exporter,
        apartmentOf: thread=>(thread === 'sta' ? thread : MTA),
        vtables: { publish: publish ?? (()=>0) },
        bstr: { allocate: ()=>0, free: ()=>true },
        catalog: /** @type {any} */ ({}),
        divergence: (_api, detail)=>reported.push(detail),
        ...(window ? { apartmentWindow: (()=>{
            /** @type {(message: number) => unknown} */
            let handle = ()=>0;
            return {
                /** @param {(message: number) => unknown} handler @param {unknown} thread */
                create: (handler, thread)=>{
                    handle = handler;
                    windowsFor.push(thread);
                    return 7;
                },
                post: (/** @type {number} */ _window, /** @type {number} */ message)=>{
                    setTimeout(()=>handle(message), 0);
                },
            };
        })() } : {}),
        ...(modalPump ? { modalPump, whenModal } : {}),
        ...(worker ? { worker: (/** @type {(thread: unknown) => Promise<void>} */ body)=>{
            workers++;
            void body('rpc thread');
            return true;
        } } : {}),
    });
    return { remoting, table, calls, reported, view, OBJECT, workers: ()=>workers };
}

test('Invoke refuses a too-short SAFEARRAY element before contacting the server', async()=>{
    const iid = '{00020400-0000-0000-C000-000000000046}';
    /** @type {any} */
    let record;
    const { remoting, view, reported } = channel({ exporter: 'main', publish: (object, id)=>{
        record = object.interfaceFor(id);
        return 0x3000;
    } });
    assert.equal(await remoting.importReference({ endpoint: 123, object: 1 }, iid), 0x3000);
    const params = 0x500;
    const variant = 0x600;
    const array = 0x700;
    view.setUint32(params, variant, true);
    view.setUint32(params + 8, 1, true);
    view.setUint16(variant, 0x2008, true);
    view.setUint32(variant + 8, array, true);
    view.setUint16(array, 1, true);
    view.setUint16(array + 2, 0x100, true);
    view.setUint32(array + 4, 1, true);
    view.setUint32(array + 12, 0x800, true);
    view.setUint32(array + 16, 1, true);
    const hr = await record.methods[6].invoke(record.object, [1, 0x900, 0, 1, params, 0, 0, 0]);
    assert.equal(hr, 0x80004001 | 0);
    assert.match(reported.join(' '), /SAFEARRAY element is shorter/);
});

test('a call for an object of the multithreaded apartment runs on a thread of the server\'s'
    + ' own, however its exporting thread waits', async()=>{
    // ole_server.c: a server that registered from the MTA and sits in
    // WaitForSingleObject(INFINITE) still serves its clients, as COM's RPC
    // threads serve the MTA.
    const { remoting, table, calls, OBJECT, workers } = channel({ exporter: 'main' });
    const reference = await remoting.exportReference(OBJECT, IID_IUNKNOWN,
        'main');
    calls.length = 0;
    const endpoint = table.endpoint(reference.endpoint);
    assert.ok(endpoint);
    await endpoint.deliver({ kind: 'addref', object: reference.object });
    const release = { kind: 'release', object: reference.object, count: 1 };
    assert.deepEqual(await endpoint.deliver(release), { hr: 0 });
    assert.equal(calls.length, 0, 'a count of two leaves the object held');
    assert.deepEqual(await endpoint.deliver(release), { hr: 0 });
    assert.ok(calls.length > 0 && calls.every(([, thread])=>thread === 'rpc thread'),
        'the last release runs on the worker');
    assert.equal(workers(), 1, 'one worker for the process, started with the first call');
});

test('a type description another apartment of the process asks for is handed over as itself',
    async()=>{
        // An InstallScript engine's IDispatch, served from its own apartment:
        // its caller asks GetTypeInfo on another thread and is given the
        // ITypeInfo, which holds no apartment's state, where it was refused.
        const IID_ITYPEINFO = '{00020401-0000-0000-C000-000000000046}';
        const { remoting, OBJECT } = channel({ exporter: 'sta' });
        const reference = await remoting.exportReference(OBJECT, IID_ITYPEINFO, 'sta');
        assert.equal(await remoting.importReference(reference, IID_ITYPEINFO, 'main'), OBJECT,
            'the object itself, not a proxy');
    });

test('a single-threaded apartment\'s object is called on its own thread, never the worker\'s',
    async()=>{
        const { remoting, table, calls, reported, OBJECT, workers } = channel({ exporter: 'sta' });
        const reference = await remoting.exportReference(OBJECT, IID_IUNKNOWN,
            'sta');
        calls.length = 0;
        const endpoint = table.endpoint(reference.endpoint);
        assert.equal((await endpoint?.deliver({ kind: 'release', object: reference.object,
            count: 1 }))?.hr, 0x80010108 | 0,
        'with no window to deliver through, RPC_E_DISCONNECTED');
        assert.deepEqual(calls, []);
        assert.equal(workers(), 0);
        assert.match(reported.join('\n'), /no window/);
    });

test('an apartment\'s window is made for the apartment\'s thread, not the one the bridge has on'
    + ' the processor', async()=>{
    // Made past the awaits of a call being marshaled, as the processor's
    // thread's, ngen's thread making its first export into mscorsvw sent its
    // window's creation to a thread in no message loop, and never sent the call.
    /** @type {unknown[]} */
    const windowsFor = [];
    const { remoting, OBJECT } = channel({ exporter: 'main', window: true, windowsFor });
    await remoting.exportReference(OBJECT, IID_IUNKNOWN, 'sta');
    assert.deepEqual(windowsFor, ['sta']);
});

test('an export from the multithreaded apartment makes no window on any thread of it: its calls'
    + ' go to the worker', async()=>{
    // 3DMark06's SystemInfo service handed out an object while a thread of its
    // multithreaded apartment was in a Sleep inside a call it served: the
    // window was made as that thread's, and its creation's messages ran on it
    // in the middle of its wait, where Windows runs nothing of the kind.
    /** @type {unknown[]} */
    const windowsFor = [];
    const { remoting, table, calls, OBJECT } = channel({ exporter: 'main', window: true,
        windowsFor });
    const reference = await remoting.exportReference(OBJECT, IID_IUNKNOWN, 'main');
    assert.deepEqual(windowsFor, [], 'no window for a thread of the multithreaded apartment');
    calls.length = 0;
    const endpoint = table.endpoint(reference.endpoint);
    await endpoint?.deliver({ kind: 'addref', object: reference.object });
    assert.deepEqual(await endpoint?.deliver({ kind: 'release', object: reference.object,
        count: 2 }), { hr: 0 });
    assert.ok(calls.length > 0 && calls.every(([, thread])=>thread === 'rpc thread'),
        'its calls run on the worker');
    // Without a worker the exporting thread's window is the way in.
    const without = channel({ exporter: 'main', window: true, worker: false, windowsFor });
    await without.remoting.exportReference(without.OBJECT, IID_IUNKNOWN, 'main');
    assert.deepEqual(windowsFor, ['main']);
});

test('a registered class object is held by the registration\'s count alone', async()=>{
    // ole_server.c: once its clients are gone, a server's class object has
    // the one count CoRegisterClassObject took; the channel takes none of
    // its own until an activation hands the object out.
    const { remoting, calls, OBJECT } = channel({ exporter: 'main' });
    await remoting.registerClass(CLSID, OBJECT, REGCLS_MULTIPLEUSE, 7);
    assert.deepEqual(calls, []);
    assert.equal(await remoting.revokeClass(7), true);
    assert.deepEqual(calls, [], 'and revoking it releases nothing the channel did not take');
});

test('the manager starts a service once: a second start finds it running, a class it serves is'
    + ' waited for in that process, and once the process ends the service is stopped', async()=>{
    /** @type {any[]} */
    const launched = [];
    /** @type {(code: number) => void} */
    let end = ()=>{};
    const table = createClassTable({ launch: request=>{
        launched.push(request);
        return { exited: new Promise(resolve=>{
            end = resolve;
        }) };
    } });
    assert.equal(table.serviceRunning('Svc'), false);
    assert.equal(table.startService({ command: 'C:\\svc.exe', service: 'Svc' }, null), 'started');
    assert.equal(table.serviceRunning('svc'), true, 'by its name in any case');
    assert.equal(table.startService({ command: 'C:\\svc.exe', service: 'SVC' }, null), 'running');
    const asked = table.serviceProcess({ command: 'C:\\svc.exe', service: 'Svc', clsid: '{C}' },
        null);
    assert.equal(asked?.fresh, false, 'COM asking for the class finds the process standing');
    assert.equal(launched.length, 1, 'one process');
    assert.deepEqual(launched[0], { command: 'C:\\svc.exe', service: 'Svc', clsid: '' });
    end(0);
    await new Promise(resolve=>setTimeout(resolve, 0));
    assert.equal(table.serviceRunning('Svc'), false, 'its process is gone');
    assert.equal(createClassTable().startService({ command: 'C:\\svc.exe', service: 'Svc' }, null),
        null, 'nothing here starts a process');
});

test('a call that comes in as the apartment\'s own outgoing call is answered is still run: the'
    + ' modal loop ends, and the idle apartment takes it', async()=>{
    // ngen.exe waited for good on BindToRuntimeWorker into mscorsvw.exe: the
    // call was queued while mscorsvw's thread waited on a call of its own,
    // that answer won the modal loop's race, and nothing ran the queue after.
    /** @type {(value: any) => void} */
    let answer = ()=>{};
    /** @type {Promise<any> | null} */
    let incoming = null;
    /** @type {any} */
    let endpoint = null;
    /** @type {any} */
    let reference = null;
    const { remoting, table, calls, OBJECT } = channel({ exporter: 'sta', worker: false,
        window: true, modalPump: async()=>{
            if (incoming === null)
            {
                // Between the loop's looks: the call is queued, then the answer comes.
                incoming = endpoint.deliver({ kind: 'release', object: reference.object,
                    count: 1 });
                answer({ hr: 0 });
            }
            return 0;
        } });
    reference = await remoting.exportReference(OBJECT, IID_IUNKNOWN, 'sta');
    endpoint = table.endpoint(reference.endpoint);
    const other = table.attach({ process: {}, alive: true, rundown: async()=>{},
        deliver: ()=>new Promise(resolve=>{
            answer = resolve;
        }) });
    calls.length = 0;
    await remoting.releaseReference({ endpoint: other, object: 1 }, 'sta');
    // Lost, it is never answered: the test's own timeout is the bound.
    assert.deepEqual(await incoming, { hr: 0 }, 'the queued call ran once the loop had ended');
    assert.ok(calls.length > 0 && calls.every(([, thread])=>thread === 'sta'),
        'on the apartment\'s own thread');
});

test('diagnostics name a call sent and not answered, and one an apartment runs, with how long',
    async()=>{
        // What a stopped install is read from: ngen waiting on a call into a
        // worker process, and that process's thread still inside it.
        /** @type {(value: any) => void} */
        let answer = ()=>{};
        const { remoting, table } = channel({ exporter: 'main' });
        const other = table.attach({ process: {}, alive: true, rundown: async()=>{},
            deliver: ()=>new Promise(resolve=>{
                answer = resolve;
            }) });
        const released = remoting.releaseReference({ endpoint: other, object: 1 }, 'main');
        await Promise.resolve();
        const during = remoting.diagnostics();
        assert.equal(during.waitingOn.length, 1);
        assert.deepEqual({ ...during.waitingOn[0], forMs: 0 },
            { endpoint: other, alive: true, what: 'release', forMs: 0 });
        answer({ hr: 0 });
        await released;
        assert.deepEqual(remoting.diagnostics().waitingOn, [], 'answered, it is gone');
    });

test('a failed COM call leaves neither an apartment waiter nor a paint timer', async t=>{
    let listeners = 0;
    const { remoting, table } = channel({ exporter: 'sta', worker: false,
        window: true, modalPump: async()=>0, whenModal: ()=>{
            listeners++;
            return ()=>listeners--;
        } });
    /** @type {(reason: Error) => void} */
    let fail = ()=>{};
    const other = table.attach({ process: {}, alive: true, rundown: async()=>{},
        deliver: ()=>new Promise((resolve, reject)=>{ fail = reject; }) });
    const timers = t.mock.method(globalThis, 'setTimeout');
    const pending = remoting.releaseReference({ endpoint: other, object: 1 }, 'sta');
    await Promise.resolve();
    assert.equal(timers.mock.callCount(), 0);
    assert.equal(listeners, 1);
    fail(new Error('call interrupted'));
    await assert.rejects(pending, /call interrupted/);
    const home = remoting.diagnostics().apartments[0];
    assert.equal(home.outgoing, 0);
    assert.equal(home.looking, false);
    assert.equal(listeners, 0);
});

test('a modal call can span several paint turns without racing its reply again', async t=>{
    let turns = 0;
    let stopped = 0;
    let news = ()=>{};
    /** @type {(value: any) => void} */
    let answer = ()=>{};
    const { remoting, table } = channel({ exporter: 'sta', worker: false, window: true,
        whenModal: (thread, wake)=>{
            assert.equal(thread, 'sta');
            news = wake;
            return ()=>stopped++;
        },
        modalPump: async()=>{
            if (++turns === 1)
            {
                news(); // While the first pump still runs.
            }
            else if (turns === 2)
            {
                setImmediate(news); // Once parked.
            }
            else
            {
                answer({ hr: 0 });
            }
            return 0;
        } });
    const other = table.attach({ process: {}, alive: true, rundown: async()=>{},
        deliver: ()=>new Promise(resolve=>{ answer = resolve; }) });
    const races = t.mock.method(Promise, 'race');
    await remoting.releaseReference({ endpoint: other, object: 1 }, 'sta');
    assert.equal(turns, 3);
    assert.equal(stopped, 1);
    assert.equal(races.mock.callCount(), 0);
});

test('the report names each object lent and each held, by the endpoint and number both sides know',
    async()=>{
        const iid = '{00020400-0000-0000-C000-000000000046}';
        const { remoting, OBJECT } = channel({ exporter: 'main', publish: ()=>0x3000 });
        await remoting.registerClass('{5B0DE3A1-24C7-4D11-9A36-0F71C2884E1D}', OBJECT, 1, 9);
        await remoting.importReference({ endpoint: 123, object: 4 }, iid);
        const { endpoint, heldBy, holds } = remoting.diagnostics();
        assert.equal(typeof endpoint, 'number');
        assert.deepEqual(heldBy, [{ object: 1, refs: 1, classObject: true, interfaces: [] }]);
        assert.deepEqual(holds, [{ endpoint: 123, object: 4, refs: 1, local: 1,
            interfaces: ['{00000000-0000-0000-C000-000000000046}', iid] }]);
        await remoting.revokeClass(9);
        assert.deepEqual(remoting.diagnostics().heldBy, []);
    });

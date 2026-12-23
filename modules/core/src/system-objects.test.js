/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory, openTable, RoomRefused } from '@bottlify/cellar';
import { RunNames } from './system/object-names.js';
import { objectHandlers } from './system-objects.js';
import { createHandleTable } from './layers/kernel/internal/handles.js';
import { createSyncObjects } from './layers/kernel/internal/sync.js';
import { runWords } from './system/placed-words.js';
import { waitWords } from './system/wait-words.js';
import { remoteObjects } from './system-link.js';
import { TAKEN, createNamedObjects, createRemoteNamedObjects }
    from './layers/win32/kernel32/named-objects.js';

const OBJECT_0 = 0;

const run = await createMemory({ memory: { hot: 8 << 20 } });
after(()=>run.close());
const wordsAt = runWords(run);
const { resultOf } = waitWords(run, ()=>assert.fail('reads alone'));

/**
 * One link's objects, asked as a process does: its waits go by small numbers
 * here, each a word of the run's memory, and a wait given up answers what its
 * word says.
 *
 * @param {RunNames} [table] @param {Map<number, any>} [processes]
 */
const service = (table = new RunNames(run), processes = new Map())=>{
    /** @type {[number, number | null][]} */
    const woken = [];
    const { objects, join, dispose } = objectHandlers({ table, run, processes,
        wake: (_thread, token)=>void woken.push([token - first, resultOf(token)]) });
    join();
    const first = objects.lend();
    return { objects: { ...objects,
        wait(/** @type {number} */ thread, /** @type {number} */ wait, /** @type {number[]} */ ...ids){
            Atomics.store(wordsAt(first + wait), first + wait, 0);
            objects.wait(thread, first + wait, ...ids);
            return resultOf(first + wait);
        },
        cancel(/** @type {number} */ wait){
            objects.cancel(first + wait);
            return resultOf(first + wait);
        } }, woken, table, dispose };
};

/** What a name stands for. @param {RunNames} table @param {string} name @returns {any} */
const entryOf = (table, name)=>table.get(name);

/** A scheduler that knows the threads that blocked on it. @param {any[]} woken */
const schedulerOf = woken=>{
    /** @type {Set<any>} */
    const threads = new Set();
    return { block: (/** @type {any} */ thread)=>void threads.add(thread),
        wake: (/** @type {any} */ thread)=>void woken.push(thread), onTimeout(){},
        liveThread: (/** @type {number} */ id)=>[...threads].find(one=>one.id === id) };
};

test('a wait across the link is answered now, queued, or given up -- and a wait already handed'
    + ' its object keeps it however late it is given up', ()=>{
    const { objects, woken } = service();
    const { id } = /** @type {any} */ (objects.create('event', 'Go', { manualReset: false,
        signalled: true }));
    assert.equal(objects.wait(7, 1, id), OBJECT_0, 'signalled: taken at once');
    assert.equal(objects.wait(7, 2, id), null, 'and reset by the taking: queued');
    assert.equal(objects.cancel(2), null, 'given up while queued');
    objects.set(id);
    assert.deepEqual(woken, [], 'nobody was waiting any more');
    assert.equal(objects.poll(id, 7), OBJECT_0, 'so it stayed signalled for the next look');

    assert.equal(objects.wait(7, 3, id), null);
    objects.set(id);
    assert.deepEqual(woken, [[3, OBJECT_0]], 'handed to the waiter, which is told');
    assert.equal(objects.cancel(3), OBJECT_0, 'a time-out after that still has the object');
});

test('a thread across the link waits on an object a process here named, and a set here wakes it',
    ()=>{
        const table = new RunNames(run);
        const scheduler = { block(){}, wake(){}, onTimeout(){} };
        const here = createSyncObjects({ scheduler });
        const event = here.createEvent({ manualReset: false, signalled: false, name: 'Ready' });
        table.set('Ready', { kind: 'event', object: event, refs: 1 });
        const { objects, woken } = service(table);
        assert.deepEqual(objects.peek('mutex', 'Ready'), { taken: true });
        const found = /** @type {any} */ (objects.peek('event', 'Ready'));
        assert.equal(objects.wait(9, 5, found.id), null);
        here.setEvent(event);
        assert.deepEqual(woken, [[5, OBJECT_0]], 'the set here reached the waiter there');
        assert.equal(event.signalled, false, 'and the auto-reset event was taken by it');
    });

test('the last close frees the name; a semaphore and a mutex keep their counts and owner', ()=>{
    const { objects, table } = service();
    const made = /** @type {any} */ (objects.create('semaphore', 'Slots', { initial: 1,
        maximum: 2 }));
    assert.equal(made.reused, false);
    assert.deepEqual(objects.create('semaphore', 'Slots', {}), { id: made.id, reused: true });
    assert.equal(objects.poll(made.id, 1), OBJECT_0);
    assert.equal(objects.poll(made.id, 1), null, 'one count, taken');
    assert.equal(objects.release(made.id, 2), 0);
    objects.close(made.id);
    assert.ok(table.has('Slots'));
    objects.close(made.id);
    assert.ok(!table.has('Slots'), 'gone with its last handle');

    const mutex = /** @type {any} */ (objects.create('mutex', 'One', { owner: 3 }));
    assert.equal(objects.poll(mutex.id, 4), null, 'owned by the thread that made it');
    assert.equal(objects.releaseMutex(mutex.id, 4), false, 'released only by its owner');
    assert.equal(objects.releaseMutex(mutex.id, 3), true);
    assert.equal(objects.poll(mutex.id, 4), OBJECT_0);
});

test('a process across the link that ends leaves no wait behind, and abandons the mutex it held',
    ()=>{
        const table = new RunNames(run);
        const scheduler = { block(){}, wake(){}, onTimeout(){} };
        const here = createSyncObjects({ scheduler });
        const event = here.createEvent({ manualReset: true, signalled: false, name: 'E' });
        table.set('E', { kind: 'event', object: event, refs: 1 });
        const { objects, dispose } = service(table);
        const found = /** @type {any} */ (objects.peek('event', 'E'));
        assert.equal(objects.wait(1, 1, found.id), null);
        assert.equal(/** @type {any} */ (objects.create('mutex', 'M', { owner: 1 })).reused,
            false);
        const object = entryOf(table, 'M').object;
        const local = { id: 99, suspendCount: 0, waitSet: null, queuedOn: null, state: 'running',
            scheduler: { wake(){} } };
        assert.equal(here.wait(object, local), null, 'a thread here waits on it');
        dispose();
        assert.deepEqual(event.waiters, [], 'the ended process waits on nothing');
        assert.equal(object.owner, local, 'its mutex went to the next waiter');
        assert.equal(/** @type {any} */ (local).waitResult, 0x80, 'told it was abandoned');
    });

/**
 * A process across the link: its kernel's objects, one of them a stand-in of
 * an event the run's table holds, and one of its threads.
 */
function farProcess(){
    /** @type {any} */
    let far = null;
    const { objects, join } = objectHandlers({ table: new RunNames(run), run,
        wake: (threadId, token)=>far.wakeRemote(threadId, token) });
    join();
    /** @type {any[]} */
    const woken = [];
    const remote = /** @type {any} */ (remoteObjects((_target, method, args)=>
        /** @type {any} */ (objects)[method](...args), null, run));
    far = createSyncObjects({ scheduler: schedulerOf(woken), remote });
    const { id } = /** @type {any} */ (objects.create('event', 'Served', { manualReset: false,
        signalled: false }));
    const standIn = far.createEvent({ name: 'Served' });
    standIn.remote = id;
    const local = far.createEvent({ name: 'Mine' });
    const thread = { id: 4, suspendCount: 0, waitSet: null, queuedOn: null, state: 'running' };
    return { objects, far, id, standIn, local, thread, woken };
}

test('a wait for any of a set with another process\'s event in it ends with whichever comes',
    ()=>{
        // ngen under concurrency: its own event and one its worker process
        // made, in one WaitForMultipleObjects.
        const one = farProcess();
        assert.equal(one.far.waitAny([one.local, one.standIn], one.thread), null, 'neither yet');
        one.objects.set(one.id);
        assert.deepEqual(one.woken, [one.thread], 'the other process\'s set woke it');
        assert.equal(/** @type {any} */ (one.thread).waitResult, 1, 'with that object\'s index');
        assert.deepEqual(one.local.waiters, [], 'and it waits here on nothing');

        const two = farProcess();
        assert.equal(two.far.waitAny([two.local, two.standIn], two.thread), null);
        two.far.setEvent(two.local);
        assert.equal(/** @type {any} */ (two.thread).waitResult, 0, 'its own event came first');
        two.objects.set(two.id);
        assert.equal(two.objects.poll(two.id, 9), OBJECT_0,
            'the other wait was taken back: the set stayed for the next look');

        const ready = farProcess();
        ready.objects.set(ready.id);
        assert.deepEqual(ready.far.waitAny([ready.local, ready.standIn], ready.thread),
            { index: 1, result: OBJECT_0 }, 'signalled already: taken at once');
    });

test('an object of another process handed over after the wait had ended goes back', ()=>{
    const one = farProcess();
    // The other process's set reaches the table, and its word of it is still
    // on its way when the event here comes.
    const wake = one.far.wakeRemote;
    /** @type {[number, number][]} */
    const late = [];
    one.far.wakeRemote = (/** @type {number} */ threadId, /** @type {number} */ token)=>{
        late.push([threadId, token]);
    };
    assert.equal(one.far.waitAny([one.local, one.standIn], one.thread), null);
    one.objects.set(one.id);
    assert.equal(late.length, 1, 'handed over there');
    one.far.setEvent(one.local);
    assert.equal(/** @type {any} */ (one.thread).waitResult, 0, 'the event here ended it');
    wake(...late[0]);
    assert.equal(/** @type {any} */ (one.thread).waitResult, 0, 'the late word changes nothing');
    assert.equal(one.objects.poll(one.id, 9), OBJECT_0, 'and the other event was set again');
});

test('a process of the run is found across the link by its id: its exit is an object a thread'
    + ' there waits on, and its code is read once it has one', ()=>{
    const here = createSyncObjects({ scheduler: { block(){}, wake(){}, onTimeout(){} } });
    const record = { kind: 'process', id: 8120, threadId: 8121, imagePath: 'C:\\ngen.exe',
        completed: false, exitCode: 259,
        exited: here.createEvent({ manualReset: true, signalled: false, name: 'process 8120' }) };
    const { objects, woken } = service(undefined, new Map([[8120, record]]));
    assert.equal(objects.process(8200), null, 'an id no process of the run has');
    const found = /** @type {any} */ (objects.process(8120));
    assert.deepEqual({ ...found, id: typeof found.id }, { id: 'number', threadId: 8121,
        imagePath: 'C:\\ngen.exe', exitCode: null }, 'running: no code yet');
    assert.equal(objects.wait(9, 11, found.id), null, 'a wait on a running process is queued');
    record.completed = true;
    record.exitCode = 3;
    here.setEvent(record.exited);
    assert.deepEqual(woken, [[11, OBJECT_0]], 'its exit reached the waiter there');
    assert.equal(/** @type {any} */ (objects.process(8120)).exitCode, 3);
    assert.equal(objects.poll(found.id, 9), OBJECT_0, 'and stays signalled, as a process does');
});

/**
 * Two processes on one link, as a child started beside its parent in one
 * worker is: each kernel's objects over the same remote table, listening for
 * wakes as the kernel module listens.
 */
function twoOnOneLink(){
    /** @type {any} */
    let link = null;
    const { objects, join } = objectHandlers({ table: new RunNames(run), run,
        wake: (threadId, token)=>link.deliver(threadId, token) });
    join();
    link = remoteObjects((target, method, args)=>/** @type {any} */ (objects)[method](...args),
        null, run);
    const one = ()=>{
        /** @type {any[]} */
        const woken = [];
        /** @type {(thread: any) => void} */
        let expire = ()=>{};
        const scheduler = { ...schedulerOf(woken),
            onTimeout: (/** @type {(thread: any) => void} */ stop)=>{
                expire = stop;
            } };
        const sync = createSyncObjects({ scheduler, remote: link });
        const unwake = link.onWake((/** @type {number} */ threadId,
            /** @type {number} */ token)=>sync.wakeRemote(threadId, token));
        return { sync, woken, unwake, expire: (/** @type {any} */ thread)=>expire(thread) };
    };
    /** @param {any} sync @param {string} name */
    const standIn = (sync, name)=>{
        const { id } = /** @type {any} */ (objects.create('event', name, { manualReset: false,
            signalled: false }));
        const event = sync.createEvent({ name });
        event.remote = id;
        return { id, event };
    };
    return { objects, one, standIn };
}

test('two processes on one link (a child beside its parent in a worker): each one\'s wait on'
    + ' the run\'s object is woken in that process, and their waits are kept apart there', ()=>{
    // ngen waits on the event its worker process sets, and the worker
    // process, beside it in ngen's worker, waits on events of its own.
    const { objects, one, standIn } = twoOnOneLink();
    const parent = one();
    const child = one();
    const ready = standIn(parent.sync, 'Local\\Event_Ready');
    const own = standIn(child.sync, 'Local\\Mine');
    const parentThread = { id: 10, suspendCount: 0, waitSet: null, queuedOn: null,
        state: 'running' };
    const childThread = { id: 20, suspendCount: 0, waitSet: null, queuedOn: null,
        state: 'running' };
    assert.equal(parent.sync.wait(ready.event, parentThread), null, 'the parent waits');
    assert.equal(child.sync.wait(own.event, childThread), null, 'and the child waits');
    objects.set(ready.id);
    assert.deepEqual(parent.woken, [parentThread], 'the set woke the parent\'s thread');
    assert.deepEqual(child.woken, [], 'and nobody of the child\'s');
    objects.set(own.id);
    assert.deepEqual(child.woken, [childThread], 'the child\'s own set woke it');
    assert.deepEqual(parent.woken, [parentThread], 'the parent heard nothing more');

    // A wait given up in one process takes back its own wait there, not the
    // other's.
    assert.equal(parent.sync.wait(ready.event, parentThread), null);
    assert.equal(child.sync.wait(own.event, childThread), null);
    parent.expire(parentThread);
    objects.set(own.id);
    assert.deepEqual(child.woken, [childThread, childThread], 'the child\'s wait stood');

    // A process that ended hears nothing more.
    child.unwake();
    assert.equal(child.sync.wait(own.event, childThread), null);
    objects.set(own.id);
    assert.equal(child.woken.length, 2, 'gone from the link');
});

/** Collects what nothing reaches, as far as a test can ask it to. */
const collect = async()=>{
    const { setFlagsFromString } = await import('node:v8');
    const { runInNewContext } = await import('node:vm');
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc');
    for (let round = 0; round < 3; round++)
    {
        await new Promise(done=>setImmediate(done));
        gc();
    }
};

test('a process across a link that ends gives its names back, and a name another holds keeps'
    + ' nothing of the gone link', async()=>{
    const table = new RunNames(run);
    /** @type {WeakRef<object>} */
    let ringsOfGone = new WeakRef({});
    /** @type {any} */
    let other = null;
    /** @type {number} */
    let found = 0;
    (()=>{
        // The link's own context, as runAcross's closure: its rings.
        const rings = new SharedArrayBuffer(1 << 16);
        ringsOfGone = new WeakRef(rings);
        const { objects, join, dispose } = objectHandlers({ table, run, processes: new Map(),
            wake: ()=>void rings.byteLength });
        join();
        const only = /** @type {any} */ (objects.create('event', 'Local\\Only',
            { manualReset: true }));
        const shared = /** @type {any} */ (objects.create('mutex', 'Local\\Shared',
            { owner: 3 }));
        objects.reference(only.id);
        // Another process, still running, opens the second name and waits on
        // the mutex the first one's thread holds.
        other = service(table);
        const opened = /** @type {any} */ (other.objects.create('mutex', 'Local\\Shared', {}));
        assert.equal(opened.reused, true);
        found = opened.id;
        assert.equal(other.objects.wait(8, 41, found), null);
        assert.equal(objects.poll(shared.id, 3), OBJECT_0, 'its owner takes it again');
        dispose();
    })();
    assert.deepEqual([...table.keys()], ['Local\\Shared'],
        'a name only the gone process held is free again');
    assert.equal(entryOf(table, 'Local\\Shared').refs, 1, 'the one left is the other\'s');
    assert.deepEqual(other.woken, [[41, 0x80]],
        'the mutex its thread held went to the waiter, abandoned');
    await collect();
    assert.equal(ringsOfGone.deref(), undefined, 'and nothing keeps the gone link alive');
    assert.equal(other.objects.releaseMutex(found, 8), true, 'the mutex works on');
    other.objects.close(found);
    assert.equal(table.size, 0, 'and the last close frees its name');
});

test('closing named objects releases them while the two links stay open', async()=>{
    const table = new RunNames(run);
    const first = service(table);
    const second = service(table);
    /** @type {WeakRef<object>[]} */
    const gone = [];
    for (const kind of ['event', 'semaphore', 'mutex'])
    {
        const name = 'Shared-' + kind;
        const made = /** @type {any} */ (first.objects.create(kind, name, {}));
        const other = /** @type {any} */ (second.objects.create(kind, name, {}));
        gone.push(new WeakRef(entryOf(table, name).object));
        first.objects.close(made.id);
        assert.equal(entryOf(table, name).refs, 1);
        second.objects.close(other.id);
    }
    assert.equal(table.size, 0);
    await collect();
    assert.equal(gone.filter(ref=>ref.deref()).length, 0, 'neither link retains closed objects');
    first.dispose();
    second.dispose();
});

test('closing an owned mutex before the link ends still abandons it for its next waiter', ()=>{
    const table = new RunNames(run);
    const first = service(table);
    const second = service(table);
    const made = /** @type {any} */ (first.objects.create('mutex', 'shared', { owner: 8 }));
    const peer = /** @type {any} */ (second.objects.create('mutex', 'shared', {}));
    first.objects.close(made.id);
    assert.equal(second.objects.wait(8, 41, peer.id), null);
    first.dispose();
    assert.deepEqual(second.woken, [[41, 0x80]]);
    assert.equal(second.objects.releaseMutex(peer.id, 8), true);
    second.dispose();
    assert.equal(table.size, 0);
});

test('a stale lookup cannot touch a new object with the same name', ()=>{
    const table = new RunNames(run);
    const first = service(table);
    const second = service(table);
    const made = /** @type {any} */ (first.objects.create('event', 'again', {}));
    const peek = /** @type {any} */ (second.objects.peek('event', 'again'));
    first.objects.close(made.id);
    first.objects.create('event', 'again', {});
    assert.throws(()=>second.objects.set(peek.id), /nothing is numbered/);
    second.objects.close(peek.id);
    second.dispose();
    assert.equal(entryOf(table, 'again').refs, 1);
    assert.equal(entryOf(table, 'again').object.signalled, false);
    first.dispose();
    assert.equal(table.size, 0);
});

test('a name probe takes no reference', ()=>{
    const table = new RunNames(run);
    const first = service(table);
    const second = service(table);
    first.objects.create('event', 'Taken', {});
    assert.equal(second.objects.peek('event', 'Taken', true), true);
    assert.deepEqual(second.objects.peek('mutex', 'Taken', true), { taken: true });
    assert.equal(second.objects.peek('event', 'Gone', true), null);
    assert.equal(entryOf(table, 'Taken').refs, 1);
    assert.equal(second.objects.poll(/** @type {any} */ (
        second.objects.create('event', 'Another', { signalled: true })).id, 1), OBJECT_0);
    first.dispose();
    second.dispose();
    assert.equal(table.size, 0);
});

test('a remote wait-any reports the event that fired and removes the other wait', ()=>{
    for (const index of [0, 1])
    {
        const { objects, one, standIn } = twoOnOneLink();
        const child = one();
        const a = standIn(child.sync, 'first');
        const b = standIn(child.sync, 'second');
        const thread = { id: 8, suspendCount: 0, waitSet: null, queuedOn: null, state: 'running',
            waitResult: -1 };
        assert.equal(child.sync.waitAny([a.event, b.event], thread), null);
        const first = index === 0 ? a : b;
        const other = index === 0 ? b : a;
        objects.set(first.id);
        assert.equal(thread.waitResult, index);
        objects.set(other.id);
        assert.deepEqual(child.woken, [thread]);
        assert.equal(objects.poll(other.id, 9), OBJECT_0, 'the other signal was not consumed');
        child.unwake();
    }
});

test('each remote mutex wait keeps its token and the thread can release both grants', ()=>{
    const { objects, woken, dispose } = service();
    const a = /** @type {any} */ (objects.create('mutex', 'a', { owner: 1 }));
    const b = /** @type {any} */ (objects.create('mutex', 'b', { owner: 2 }));
    assert.equal(objects.wait(9, 31, a.id), null);
    assert.equal(objects.wait(9, 32, b.id), null);
    assert.equal(objects.releaseMutex(a.id, 1), true);
    assert.equal(objects.releaseMutex(b.id, 2), true);
    assert.deepEqual(woken, [[31, OBJECT_0], [32, OBJECT_0]]);
    assert.equal(objects.poll(a.id, 9), OBJECT_0);
    assert.equal(objects.releaseMutex(a.id, 9), true);
    assert.equal(objects.poll(a.id, 1), null);
    assert.equal(objects.releaseMutex(a.id, 9), true);
    assert.equal(objects.releaseMutex(b.id, 9), true);
    assert.equal(objects.poll(a.id, 1), OBJECT_0);
    dispose();
});

test('cancelled and completed wait records leave a live link before the names close', async()=>{
    const { objects, table, dispose } = service();
    const event = /** @type {any} */ (objects.create('event', 'ready', {}));
    const mutex = /** @type {any} */ (objects.create('mutex', 'held', { owner: 3 }));
    const records = (()=>{
        assert.equal(objects.wait(4, 1, event.id), null);
        const cancelled = new WeakRef(entryOf(table, 'ready').object.waiters[0]);
        assert.equal(objects.cancel(1), null);
        assert.equal(objects.wait(5, 2, event.id), null);
        const woken = new WeakRef(entryOf(table, 'ready').object.waiters[0]);
        objects.set(event.id);
        const released = new WeakRef(entryOf(table, 'held').object.owner);
        assert.equal(objects.releaseMutex(mutex.id, 3), true);
        return [cancelled, woken, released];
    })();
    await collect();
    assert.equal(records.filter(record=>record.deref()).length, 0);
    assert.equal(objects.poll(mutex.id, 5), OBJECT_0);
    dispose();
});

test('mixed wait slots keep their indices on wake and drop every token on timeout', ()=>{
    const { objects, one, standIn } = twoOnOneLink();
    const child = one();
    const a = standIn(child.sync, 'first');
    const b = standIn(child.sync, 'last');
    const local = child.sync.createEvent();
    const thread = { id: 21, suspendCount: 0, waitSet: null, queuedOn: null, state: 'running',
        waitResult: -1 };
    const set = [a.event, local, b.event];
    Object.defineProperty(set, 'filter', { value: ()=>assert.fail('copied the local subset') });
    assert.equal(child.sync.waitAny(set, thread), null);
    objects.set(b.id);
    assert.equal(thread.waitResult, 2);
    assert.equal(thread.queuedOn, null);
    assert.equal(local.waiters.length, 0);
    assert.equal(child.sync.waitAny(set, thread), null);
    child.expire(thread);
    assert.equal(thread.queuedOn, null);
    assert.equal(local.waiters.length, 0);
    objects.set(a.id);
    objects.set(b.id);
    assert.equal(child.woken.length, 1);
    assert.equal(objects.poll(a.id, 22), OBJECT_0);
    assert.equal(objects.poll(b.id, 22), OBJECT_0);
    child.unwake();
});

test('a remote signal during registration satisfies the call without waking an unparked thread',
    ()=>{
        const { objects, one, standIn } = twoOnOneLink();
        const child = one();
        const a = standIn(child.sync, 'first');
        const b = standIn(child.sync, 'second');
        const wait = objects.wait;
        objects.wait = (threadId, token, ...ids)=>{
            wait(threadId, token, ...ids);
            objects.set(a.id);
            objects.set(b.id);
        };
        const thread = { id: 8, suspendCount: 0, waitSet: null, queuedOn: null, state: 'running' };
        assert.deepEqual(child.sync.waitAny([a.event, b.event], thread), { index: 0, result: 0 });
        assert.equal(thread.queuedOn, null);
        assert.equal(thread.waitSet, null);
        assert.deepEqual(child.woken, []);
        assert.equal(objects.poll(a.id, 9), null);
        assert.equal(objects.poll(b.id, 9), OBJECT_0, 'the second found nobody waiting');
        child.unwake();
    });

test('a signal delivered inside cancellation is given back without a second wake', ()=>{
    const { objects, one, standIn } = twoOnOneLink();
    const child = one();
    const a = standIn(child.sync, 'first');
    const b = standIn(child.sync, 'second');
    const local = child.sync.createEvent();
    const thread = { id: 8, suspendCount: 0, waitSet: null, queuedOn: null, state: 'running',
        waitResult: -1 };
    const cancel = objects.cancel;
    objects.cancel = token=>{
        objects.cancel = cancel;
        objects.set(b.id);
        return cancel(token);
    };
    assert.equal(child.sync.waitAny([a.event, b.event, local], thread), null);
    child.sync.setEvent(local);
    assert.deepEqual(child.woken, [thread]);
    assert.equal(thread.waitResult, 2);
    assert.equal(objects.poll(b.id, 9), OBJECT_0);
    child.unwake();
});

test('a refused slot leaves no part of the wait registered on either side', ()=>{
    const { objects, one, standIn } = twoOnOneLink();
    const child = one();
    const a = standIn(child.sync, 'first');
    const b = standIn(child.sync, 'second');
    const wait = objects.wait;
    objects.wait = (threadId, token, ...ids)=>{
        wait(threadId, token, ...ids);
        throw new Error('registration failed');
    };
    const thread = { id: 8, suspendCount: 0, waitSet: null, queuedOn: null, state: 'running',
        remoteSet: null };
    assert.throws(()=>child.sync.waitAny([a.event, b.event], thread), /registration failed/);
    assert.equal(thread.remoteSet, null);
    objects.set(a.id);
    objects.set(b.id);
    assert.deepEqual(child.woken, []);
    assert.equal(objects.poll(a.id, 9), OBJECT_0);
    assert.equal(objects.poll(b.id, 9), OBJECT_0);
    child.unwake();
});

test('a mutex handed to a wait that something here had ended goes back as abandoned as it came',
    ()=>{
        const { objects, one } = twoOnOneLink();
        const child = one();
        const local = child.sync.createEvent();
        const { id } = /** @type {any} */ (objects.create('mutex', 'left', { owner: 40 }));
        const mutex = { kind: 'mutex', remote: id };
        const thread = { id: 41, waitResult: -1 };
        assert.equal(child.sync.waitAny([local, mutex], thread), null);
        const cancel = objects.cancel;
        objects.cancel = token=>{
            objects.cancel = cancel;
            objects.abandon(40);
            cancel(token);
        };
        child.sync.setEvent(local);
        assert.equal(thread.waitResult, 0, 'the event here ended the wait');
        assert.equal(objects.poll(id, 42), 0x80, 'the next owner is told of the dead one');
        child.unwake();
    });

test('a manual event handed to a wait that something here had ended stays as it was set or reset',
    ()=>{
        const { objects, one } = twoOnOneLink();
        const child = one();
        const local = child.sync.createEvent();
        const { id } = /** @type {any} */ (objects.create('event', 'open', { manualReset: true }));
        const thread = { id: 41, waitResult: -1 };
        assert.equal(child.sync.waitAny([local, { kind: 'event', remote: id }], thread), null);
        const cancel = objects.cancel;
        objects.cancel = token=>{
            objects.cancel = cancel;
            objects.set(id);
            objects.reset(id);
            cancel(token);
        };
        child.sync.setEvent(local);
        assert.equal(thread.waitResult, 0);
        assert.equal(objects.poll(id, 42), null, 'nobody set it after the reset');
        child.unwake();
    });

test('a wait on a set across the link is one wait there: what comes second is never taken', ()=>{
    const { objects, one, standIn } = twoOnOneLink();
    const child = one();
    const a = standIn(child.sync, 'first');
    const b = standIn(child.sync, 'second');
    const thread = { id: 8, waitResult: -1 };
    /** @type {[number, number][]} */
    const late = [];
    const { wakeRemote } = child.sync;
    child.sync.wakeRemote = (threadId, token)=>void late.push([threadId, token]);
    assert.equal(child.sync.waitAny([a.event, b.event], thread), null);
    // The process has heard of neither yet.
    objects.set(b.id);
    objects.set(a.id);
    objects.reset(a.id);
    assert.equal(late.length, 1);
    wakeRemote(...late[0]);
    assert.equal(thread.waitResult, 1);
    assert.equal(objects.poll(a.id, 9), null, 'reset is reset, not set again behind it');
    child.unwake();
});

test('a name whose last handle closes as a create finds it is made anew, and an open finds none',
    ()=>{
        const table = new RunNames(run);
        const here = service(table);
        const there = service(table);
        const sync = createSyncObjects({ scheduler: { block(){}, wake(){}, onTimeout(){} } });
        const names = createRemoteNamedObjects({ objects: here.objects, kernel: sync, run });
        const old = /** @type {any} */ (there.objects.create('event', 'Ready', {}));
        const { peek } = here.objects;
        const closing = ()=>{
            here.objects.peek = (kind, name)=>{
                here.objects.peek = peek;
                const found = peek(kind, name);
                there.objects.close(old.id);
                return found;
            };
        };
        closing();
        const make = ()=>sync.createEvent({ runOwned: true });
        const made = /** @type {any} */ (names.create('Ready', 'event', make));
        assert.equal(made.reused, false);
        assert.equal(table.get('Ready')?.refs, 1);
        assert.notEqual(made.object.remote, old.id);
        names.forget(made.object);
        there.objects.create('event', 'Ready', {});
        const id = /** @type {any} */ (table.get('Ready')).id;
        const found = names.existing('Ready', 'event');
        there.objects.close(id);
        assert.equal(names.reference(found), false);
        // Another kind's meanwhile: taken, not an object of no number.
        here.objects.peek = ()=>{
            here.objects.peek = peek;
            there.objects.create('mutex', 'Ready', {});
            return null;
        };
        assert.equal(names.create('Ready', 'event', make), TAKEN);
        here.dispose();
        there.dispose();
        assert.equal(table.size, 0);
    });

test('a thread that ends abandons a mutex another process made, and keeps those it let go', ()=>{
    const table = new RunNames(run);
    const { objects, dispose } = service(table);
    const [held, freed, last] = ['held', 'freed', 'last'].map(name=>{
        objects.create('mutex', name, {});
        return entryOf(table, name);
    });
    const sync = createSyncObjects({ scheduler: { block(){}, wake(){}, onTimeout(){} } });
    /** @type {any} */
    const thread = { id: 50 };
    for (const { object } of [held, freed, last])
    {
        assert.equal(sync.wait(object, thread), OBJECT_0);
    }
    assert.equal(sync.releaseMutex(freed.object, thread), true);
    sync.abandonMutexesOwnedBy(thread);
    assert.deepEqual([held, freed, last].map(({ id })=>objects.poll(id, 51)),
        [0x80, OBJECT_0, 0x80]);
    assert.equal(thread.held, null);
    dispose();
});

test('a thread ending on a live link abandons only its own recursive mutex', ()=>{
    const { objects, one } = twoOnOneLink();
    const parent = one();
    const child = one();
    const owner = { id: 21 };
    const peer = { id: 22, waitResult: null };
    const other = { id: 23 };
    const mutex = { kind: 'mutex', remote: /** @type {any} */ (
        objects.create('mutex', 'Owned', {})).id };
    const second = { kind: 'mutex', remote: /** @type {any} */ (
        objects.create('mutex', 'Second', {})).id };
    assert.equal(parent.sync.poll(mutex, owner), 0);
    assert.equal(parent.sync.wait(mutex, owner), 0);
    assert.equal(parent.sync.wait(second, other), 0);
    assert.equal(child.sync.wait(mutex, peer), null);
    parent.sync.abandonMutexesOwnedBy(owner);
    assert.deepEqual(child.woken, [peer]);
    assert.equal(peer.waitResult, 0x80);
    assert.equal(child.sync.poll(second, peer), null);
    assert.equal(parent.sync.releaseMutex(second, other), true);
    child.sync.abandonMutexesOwnedBy(peer);
    assert.equal(parent.sync.poll(mutex, other), 0x80, 'the queued owner can die too');
});

test('a machine leaving a shared link withdraws all waits before abandoning ownership', ()=>{
    const { objects, one, standIn } = twoOnOneLink();
    const gone = one();
    const live = one();
    const { id, event } = standIn(gone.sync, 'Pulse');
    const mutex = { kind: 'mutex', remote: /** @type {any} */ (
        objects.create('mutex', 'Guard', {})).id };
    const owner = { id: 1 };
    const waiting = { id: 2 };
    const single = { id: 3 };
    const peer = { id: 4, waitResult: null };
    const local = gone.sync.createEvent();
    assert.equal(gone.sync.wait(mutex, owner), 0);
    assert.equal(gone.sync.waitAny([mutex, local, event], waiting), null);
    assert.equal(gone.sync.wait(event, single), null);
    assert.equal(live.sync.wait(mutex, peer), null);
    gone.sync.settleAll(thread=>thread !== peer, [owner, waiting, single]);
    gone.unwake();
    objects.set(id);
    assert.deepEqual(gone.woken, []);
    assert.deepEqual(local.waiters, []);
    assert.equal(live.sync.poll(event, peer), 0, 'neither dead wait took the pulse');
    assert.deepEqual(live.woken, [peer]);
    assert.equal(peer.waitResult, 0x80);
});

test('an initially owned mutex forgets its creator and is abandoned after local close', ()=>{
    const { objects, one } = twoOnOneLink();
    const host = one();
    const names = createRemoteNamedObjects({ objects, kernel: host.sync });
    const owner = { id: 31 };
    const mutex = host.sync.createMutex({ runOwned: true, owner });
    names.remember('Initial', 'mutex', mutex, false, ()=>{});
    const id = /** @type {any} */ (mutex).remote;
    objects.reference(id);
    names.forget(mutex);
    assert.equal(mutex.owner, null);
    assert.equal(mutex.recursion, 0);
    assert.equal(objects.poll(id, 32), null);
    host.sync.abandonMutexesOwnedBy(owner);
    assert.equal(objects.poll(id, 32), 0x80);
});

test('ending a thread leaves a namesake on another link alone', ()=>{
    const a = service();
    const b = service(a.table);
    const first = /** @type {any} */ (a.objects.create('mutex', 'first', { owner: 4 })).id;
    const second = /** @type {any} */ (b.objects.create('mutex', 'second', { owner: 4 })).id;
    a.objects.abandon(4);
    assert.equal(a.objects.poll(first, 9), 0x80);
    assert.equal(b.objects.poll(second, 9), null);
    assert.equal(b.objects.releaseMutex(second, 4), true);
});

test('a mutex handed out during cancellation is abandoned by the exiting thread', ()=>{
    const { objects, one } = twoOnOneLink();
    const gone = one();
    const id = /** @type {any} */ (objects.create('mutex', 'racing', { owner: 4 })).id;
    const thread = { id: 8 };
    assert.equal(gone.sync.wait({ kind: 'mutex', remote: id }, thread), null);
    const cancel = objects.cancel;
    objects.cancel = token=>{
        assert.equal(objects.releaseMutex(id, 4), true);
        return cancel(token);
    };
    gone.sync.stopWaiting(thread);
    gone.sync.abandonMutexesOwnedBy(thread);
    assert.deepEqual(gone.woken, []);
    assert.equal(objects.poll(id, 9), 0x80);
});

test('looking up process exits leaves no numbered objects on a live link', async()=>{
    const directory = new Map();
    const { objects } = service(undefined, directory);
    const find = ()=>{
        const exited = { kind: 'event', manualReset: true, signalled: true, waiters: [] };
        directory.set(42, { exited });
        const found = /** @type {any} */ (objects.process(42));
        assert.equal(objects.poll(found.id, 9), OBJECT_0);
        directory.delete(42);
        return new WeakRef(exited);
    };
    const seen = find();
    await collect();
    assert.equal(seen.deref(), undefined);
    const named = /** @type {any} */ (objects.create('event', 'first', {}));
    assert.equal(named.id, 1, 'a directory lookup did not allocate a name slot');
});

test('a process exit signalled by another scheduler withdraws the remote half of a wait', ()=>{
    const { objects, one, standIn } = twoOnOneLink();
    const observer = one();
    const signaller = createSyncObjects({ scheduler: { block(){}, wake(){}, onTimeout(){} } });
    const exit = signaller.createEvent({ manualReset: true, runOwned: true });
    const other = standIn(observer.sync, 'Other');
    const thread = { id: 8, waitResult: -1,
        scheduler: { wake: (/** @type {any} */ who)=>observer.woken.push(who) } };
    assert.equal(observer.sync.waitAny([other.event, exit], thread), null);
    signaller.setEvent(exit);
    assert.equal(thread.waitResult, 1);
    objects.set(other.id);
    assert.deepEqual(observer.woken, [thread]);
    assert.equal(objects.poll(other.id, 9), OBJECT_0, 'the other signal was not consumed');
});

test('a word come late for a wait given up neither ends nor wakes the next wait in its place', ()=>{
    const one = farProcess();
    const wake = one.far.wakeRemote;
    /** @type {[number, number][]} */
    const late = [];
    one.far.wakeRemote = (/** @type {number} */ threadId, /** @type {number} */ token)=>{
        late.push([threadId, token]);
    };
    const thread = /** @type {any} */ (one.thread);
    assert.equal(one.far.wait(one.standIn, thread), null);
    one.objects.set(one.id);
    one.far.stopWaiting(thread);
    assert.equal(thread.waitResult, OBJECT_0, 'its time out, it has the object all the same');
    assert.equal(one.far.wait(one.standIn, thread), null);
    assert.deepEqual(thread.across.token, late[0][1], 'the next wait has the same word');
    wake(...late[0]);
    assert.deepEqual(one.woken, []);
    assert.notEqual(thread.across, null, 'it waits on');
    one.objects.set(one.id);
    wake(...late[1]);
    assert.deepEqual(one.woken, [thread]);
    wake(...late[1]);
    assert.deepEqual(one.woken, [thread], 'told once');
});

test('a link gone holds neither its rings nor the objects it signalled', async()=>{
    const references = (()=>{
        const table = new RunNames(run);
        const rings = new SharedArrayBuffer(65536);
        const { objects, join, dispose } = objectHandlers({ table, run,
            wake: ()=>void rings.byteLength });
        join();
        const event = /** @type {any} */ (objects.create('event', 'pending', {}));
        const object = entryOf(table, 'pending').object;
        const token = objects.lend();
        objects.wait(1, token, event.id);
        assert.equal(resultOf(token), null);
        const waiter = new WeakRef(object.waiters[0]);
        objects.set(event.id);
        dispose();
        assert.throws(()=>objects.close(event.id), /has gone/);
        assert.equal(table.size, 0);
        return [new WeakRef(rings), new WeakRef(object), waiter];
    })();
    await collect();
    assert.equal(references.filter(ref=>ref.deref()).length, 0);
});

test('a wake that cannot be sent leaves the object with the thread it was handed to', ()=>{
    const { objects, join, dispose } = objectHandlers({ table: new RunNames(run), run, wake: ()=>{
        throw new Error('test delivery');
    } });
    join();
    const token = objects.lend();
    const event = /** @type {any} */ (objects.create('event', 'failure', {}));
    objects.wait(1, token, event.id);
    assert.throws(()=>objects.set(event.id), /test delivery/);
    objects.cancel(token);
    assert.equal(resultOf(token), OBJECT_0);
    dispose();
});

test('one Cellar name table spans links and survives until the last worker leaves', ()=>{
    let reserved = 0;
    let returned = 0;
    let directory = -1;
    const owner = { memory: run.memory,
        place: (/** @type {number} */ size)=>{
            assert.ok(size <= 65536);
            const at = run.place(size);
            if (size > 4096)
            {
                reserved++;
                directory = at;
            }
            return at;
        },
        give: (/** @type {number} */ at)=>{
            returned += at === directory ? 1 : 0;
            return run.give(at);
        } };
    const table = new RunNames(owner);
    const a = objectHandlers({ table, run: owner, wake(){} });
    const b = objectHandlers({ table, run: owner, wake(){} });
    const local = createNamedObjects({ table });
    const event = { kind: 'event', manualReset: false, signalled: false, waiters: [] };
    local.remember('Ready', 'event', event, false, ()=>{});
    const memory = a.join();
    assert.ok(memory);
    assert.equal(b.join(), memory);
    assert.equal(reserved, 1);
    const slots = openTable(memory);
    assert.equal(slots.used(), 1);
    const across = remoteObjects(()=>assert.fail('unexpected lookup'), structuredClone(memory));
    const key = local.win32Key('Ready');
    assert.ok(key);
    const found = across.peek('event', key);
    assert.ok(found.id);
    assert.equal(across.peek('event', key, true), true);
    assert.deepEqual(across.peek('mutex', key), { taken: true });
    b.objects.reference(found.id);
    b.objects.set(found.id);
    assert.equal(event.signalled, true);
    local.ended();
    assert.equal(slots.used(), 1);
    a.dispose();
    a.dispose();
    assert.equal(returned, 0);
    b.objects.close(found.id);
    assert.equal(slots.used(), 0);
    const other = /** @type {any} */ (b.objects.create('mutex', key, {}));
    assert.deepEqual(across.peek('mutex', key), { id: other.id });
    assert.equal(b.objects.reference(found.id), false, 'gone since it was found');
    b.dispose();
    assert.equal(returned, 1);
    assert.equal(table.has(key), false);
});

test('direct probes preserve exact names, local link ids and stale generations', ()=>{
    const table = new RunNames(run);
    const host = objectHandlers({ table, run, wake(){} });
    const memory = host.join();
    assert.ok(memory);
    const slots = openTable(memory);
    let asked = 0;
    const remote = remoteObjects((target, method, args)=>{
        asked++;
        return /** @type {any} */ (host.objects)[method](...args);
    }, memory);
    const name = 'x\u0101\ud800';
    const old = /** @type {any} */ (host.objects.create('event', name, {}));
    const other = /** @type {any} */ (host.objects.create('mutex', 'x\u0301\ud800', {}));
    assert.equal(remote.peek('event', name).id, old.id);
    assert.equal(remote.peek('mutex', 'x\u0301\ud800').id, other.id);
    assert.equal(asked, 0);
    assert.equal(remote.peek('event', name.toUpperCase()), null);
    assert.equal(asked, 1);
    host.objects.close(old.id);
    host.objects.close(other.id);
    for (let i = 0; i < memory.rows - 2; i++)
    {
        const made = /** @type {any} */ (host.objects.create('event', name, {}));
        host.objects.close(made.id);
    }
    const next = /** @type {any} */ (host.objects.create('semaphore', name, { maximum: 3 }));
    assert.ok(next.id > old.id, 'a number is never another name\'s');
    assert.throws(()=>host.objects.set(old.id), /nothing is numbered/);
    assert.equal(remote.peek('semaphore', name).id, next.id);
    assert.equal(asked, 1);
    const long = 'a'.repeat(1024);
    const saved = /** @type {any} */ (host.objects.create('event', long, {}));
    assert.equal(remote.peek('event', long).id, saved.id);
    assert.equal(asked, 2);
    assert.equal(slots.used(), 1);
    for (let i = 0; i < memory.rows * 2; i++)
    {
        const key = 'key-' + i;
        const made = /** @type {any} */ (host.objects.create('event', key, {}));
        assert.equal(remote.peek('event', key).id, made.id);
    }
    assert.ok(asked > 2);
    assert.equal(slots.used(), memory.rows);
    host.dispose();
    assert.equal(table.size, 0);
});

test('a run with no room for the names refuses the link and keeps nothing for it', ()=>{
    let refuse = true;
    let held = 0;
    const owner = { memory: run.memory,
        place(/** @type {number} */ size){
            if (refuse && size < 4096)
            {
                throw new RoomRefused('full', 'none');
            }
            held++;
            return run.place(size);
        },
        give(/** @type {number} */ at){
            held--;
            run.give(at);
        } };
    const table = new RunNames(owner);
    table.set('Ready', { kind: 'event', object: {}, refs: 1 });
    const host = objectHandlers({ table, run: owner, wake(){} });
    assert.throws(()=>host.join(), RoomRefused);
    host.dispose();
    assert.equal(held, 0);
    refuse = false;
    host.join();
    assert.ok(/** @type {any} */ (host.objects.peek('event', 'Ready')).id);
    host.dispose();
    assert.equal(held, 0);
});

test('a create the run has no room to hold leaves no name behind, here or across a link', ()=>{
    let refuse = false;
    const owner = { memory: run.memory, give: (/** @type {number} */ at)=>void run.give(at),
        place(/** @type {number} */ size){
            if (refuse)
            {
                throw new RoomRefused('full', 'none');
            }
            return run.place(size);
        } };
    const table = new RunNames(owner);
    const keeps = createNamedObjects({ table });
    const link = objectHandlers({ table, run: owner, wake(){} });
    link.join();
    // Its names' room is there; what the next holder is counted in is not.
    keeps.remember('Kept', 'event', { kind: 'event' }, false, ()=>{});
    const names = [...table.keys()];
    refuse = true;
    const late = createNamedObjects({ table });
    assert.throws(()=>late.remember('Lost', 'mutex', {}, false, ()=>{}), RoomRefused);
    assert.throws(()=>link.objects.create('mutex', 'Lost', { owner: 4 }), RoomRefused);
    assert.throws(()=>late.remember('Kept', 'event', table.get('Kept')?.object, true, ()=>{}),
        RoomRefused);
    assert.deepEqual([...table.keys()], names, 'the refused gone, the one another holds not');
    assert.equal(table.get('Kept')?.refs, 1);

    // The process across has no room for its stand-in: the run's hold goes back.
    refuse = false;
    const objects = remoteObjects((_target, method, args)=>
        /** @type {any} */ (link.objects)[method](...args), null, owner);
    const sync = createSyncObjects({ scheduler: { block(){}, wake(){}, onTimeout(){} } });
    link.objects.create('event', 'Mine', {});
    const across = createRemoteNamedObjects({ objects, kernel: sync, run: /** @type {any} */ ({
        ...owner, place(){
            throw new RoomRefused('full', 'none');
        } }) });
    assert.throws(()=>across.remember('Far', 'event', sync.createEvent({ runOwned: true }), false,
        ()=>{}), RoomRefused);
    assert.equal(table.has('Far'), false);
    assert.equal(table.has('Mine'), true);
    link.dispose();
    keeps.ended();
});

test('Win32 stands in for a live name without a peek request and drops its last hold', ()=>{
    const table = new RunNames(run);
    const local = createNamedObjects({ table });
    const connection = objectHandlers({ table, run, wake(){} });
    const memory = connection.join();
    assert.ok(memory);
    const calls = /** @type {string[]} */ ([]);
    const objects = remoteObjects((target, method, args)=>{
        calls.push(method);
        return /** @type {any} */ (connection.objects)[method](...args);
    }, structuredClone(memory));
    const kernel = createSyncObjects({ scheduler: { block(){}, wake(){}, onTimeout(){} } });
    const other = createRemoteNamedObjects({ objects, kernel });
    const event = kernel.createEvent({ name: 'Ready', runOwned: true });
    local.remember('Ready', 'event', event, false, ()=>{});
    const found = other.existing('Local\\Ready', 'event');
    assert.ok(found?.remote);
    assert.equal(other.existing('Ready', 'event', true), true);
    assert.deepEqual(calls, []);
    other.reference(found);
    local.ended();
    assert.equal(openTable(memory).used(), 1);
    other.forget(found);
    assert.equal(openTable(memory).used(), 0);
    assert.deepEqual(calls, ['reference', 'close']);
    connection.dispose();
});

test('the first worker after a gap indexes only names still held locally', ()=>{
    const table = new RunNames(run);
    const first = objectHandlers({ table, run, wake(){} });
    const a = first.join();
    assert.ok(a);
    const old = /** @type {any} */ (first.objects.create('event', 'before', {}));
    table.clear();
    assert.equal(openTable(a).used(), 0);
    assert.throws(()=>first.objects.set(old.id), /nothing is numbered/);
    first.dispose();
    table.set('after', { kind: 'mutex', object: {}, refs: 1 });
    const next = objectHandlers({ table, run, wake(){} });
    const b = next.join();
    assert.ok(b);
    const reader = remoteObjects(()=>null, b);
    assert.equal(reader.peek('event', 'before'), null);
    assert.ok(reader.peek('mutex', 'after').id);
    next.dispose();
});

test('a removed wake subscription cannot cancel its replacement or retain its link', async()=>{
    const held = (()=>{
        const rings = new SharedArrayBuffer(4096);
        const context = new Uint8Array(4096);
        const link = remoteObjects(()=>rings.byteLength);
        /** @param {number} token */
        const receive = token=>{
            context[0] = token;
        };
        const remove = link.onWake(receive);
        remove();
        const again = link.onWake(receive);
        remove();
        link.deliver(12, 0);
        assert.equal(context[0], 12);
        again();
        return { remove, again, rings: new WeakRef(rings), context: new WeakRef(context) };
    })();
    await collect();
    assert.equal(held.context.deref() === undefined, true);
    assert.equal(held.rings.deref() === undefined, true);
    held.remove();
    held.again();
});

test('nested wake delivery sees subscription changes while the outer call keeps its audience', ()=>{
    const link = remoteObjects(()=>assert.fail());
    /** @type {string[]} */
    const heard = [];
    let second = ()=>{};
    const first = link.onWake(token=>{
        heard.push('first ' + token);
        if (token === 1)
        {
            second();
            link.onWake(next=>heard.push('third ' + next));
            link.deliver(2, 0);
        }
    });
    second = link.onWake(token=>heard.push('second ' + token));
    link.deliver(1, 0);
    first();
    link.deliver(3, 0);
    assert.deepEqual(heard, ['first 1', 'first 2', 'third 2', 'second 1', 'third 3']);
});

test('an exception during delivery leaves subsequent wake subscriptions usable', ()=>{
    const link = remoteObjects(()=>assert.fail());
    let calls = 0;
    const stop = link.onWake(()=>{
        throw new Error('test wake');
    });
    assert.throws(()=>link.deliver(1, 0), /test wake/);
    stop();
    const listener = ()=>calls++;
    link.onWake(listener);
    link.onWake(listener);
    link.deliver(2, 0);
    assert.equal(calls, 1);
});

test('two subscriptions of the same wake callback share one lifetime', async()=>{
    const held = (()=>{
        const rings = new SharedArrayBuffer(4096);
        const link = remoteObjects(()=>rings.byteLength);
        let calls = 0;
        const listener = ()=>calls++;
        const remove = link.onWake(listener);
        const duplicate = link.onWake(listener);
        link.deliver(1, 0);
        remove();
        const second = link.onWake(listener);
        duplicate();
        link.deliver(2, 0);
        assert.equal(calls, 2);
        const again = link.onWake(listener);
        second();
        return { again, rings: new WeakRef(rings) };
    })();
    await collect();
    assert.equal(held.rings.deref() === undefined, true);
    held.again();
});

test('cancelling the final linked wait releases a closed local object and its word', ()=>{
    const handles = createHandleTable();
    let forgotten = 0;
    const here = createSyncObjects({ scheduler: { onTimeout(){} },
        words: { made(){}, settle(){}, forget(){ forgotten++; } } });
    const { objects, table, dispose } = service();
    const event = here.createEvent({ handleOwned: true, name: 'Pending' });
    const handle = handles.open('event', event);
    table.set('Pending', { kind: 'event', object: event, refs: 1 });
    const { id } = /** @type {any} */ (objects.peek('event', 'Pending'));
    objects.reference(id);
    assert.equal(objects.wait(1, 21, id), null);
    assert.equal(objects.wait(2, 22, id), null);
    handles.close(handle);
    entryOf(table, 'Pending').refs--;
    objects.close(id);
    assert.equal(table.has('Pending'), false);
    assert.equal(objects.cancel(21), null);
    assert.equal(forgotten, 0);
    assert.equal(here.summary().objects, 1);
    assert.equal(objects.cancel(22), null);
    assert.equal(here.summary().objects, 0);
    assert.equal(forgotten, 1);
    objects.cancel(22);
    dispose();
    assert.equal(forgotten, 1);
});

test('one link ending leaves the other waiters in order without splicing out arrays', ()=>{
    const table = new RunNames(run);
    const a = service(table);
    const b = service(table);
    const first = /** @type {any} */ (a.objects.create('event', 'Queue', {}));
    const second = /** @type {any} */ (b.objects.peek('event', 'Queue'));
    b.objects.reference(second.id);
    const queue = entryOf(table, 'Queue').object.waiters;
    queue.splice = ()=>assert.fail('splice allocates the removed waiters');
    for (let token = 1; token <= 4; token++)
    {
        a.objects.wait(token, token, first.id);
        b.objects.wait(token, token, second.id);
    }
    b.objects.cancel(3);
    a.dispose();
    assert.equal(queue.length, 3);
    for (let i = 0; i < 3; i++)
    {
        b.objects.set(second.id);
    }
    assert.deepEqual(b.woken, [[1, OBJECT_0], [2, OBJECT_0], [4, OBJECT_0]]);
    b.dispose();
    assert.equal(table.size, 0);
});

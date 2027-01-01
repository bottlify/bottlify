/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A process in a worker of its own, as far as the run's named objects go: its
 * side of the link, its kernel's objects and one thread, whose blocked wait
 * serves the link until it is woken or its time is out.
 */

import { testRun } from './system/byte-run.fixture.js';
import { joined } from '@bottlify/cellar';
import { createSyncObjects } from './layers/kernel/internal/sync.js';
import { createRemoteNamedObjects } from './layers/win32/kernel32/named-objects.js';
import { remoteObjects } from './system-link.js';

const TIMEOUT = 0x102;

/** @type {any} */
const handlers = {};
const here = await joined({ handlers });
const link = here.parent;
const { id, rounds, names: directory, hold } = here.extra;

const remote = remoteObjects((target, method, args)=>link.ask(target, method, args), directory,
    here);
handlers.kernel = { wake: remote.deliver };
/** @type {any} */
const thread = { id, name: `thread ${id}`, suspendCount: 0, waitResult: null, blocked: false };
/** @type {(thread: any) => void} */
let expire = ()=>{};
const sync = createSyncObjects({ run: testRun, remote: /** @type {any} */ (remote), scheduler: {
    block(){ thread.blocked = true; },
    wake(){ thread.blocked = false; },
    onTimeout(/** @type {(thread: any) => void} */ stop){ expire = stop; },
    liveThread: (/** @type {number} */ asked)=>asked === id ? thread : null,
} });
remote.onWake(sync.wakeRemote);
const names = createRemoteNamedObjects({ objects: remote, kernel: sync, run: here });

/** @param {string} kind @param {string} name @param {any} state */
const open = (kind, name, state)=>{
    const made = names.create(name, kind, ()=>(kind === 'mutex'
        ? sync.createMutex({ ...state, runOwned: true })
        : sync.createEvent({ ...state, runOwned: true })));
    return /** @type {{ object: any }} */ (made).object;
};

/**
 * WaitForMultipleObjects for any, or TIMEOUT. A wait ends by the word the
 * run sends, or by its time: the two race, which is what is tested.
 *
 * @param {any[]} objects @param {number} milliseconds
 */
const wait = (objects, milliseconds)=>{
    const now = objects.length === 1 ? sync.wait(objects[0], thread)
        : sync.waitAny(objects, thread);
    if (now !== null)
    {
        return typeof now === 'number' ? now : now.result + now.index;
    }
    const until = performance.now() + milliseconds;
    while (thread.blocked && performance.now() < until)
    {
        link.idle(until - performance.now());
    }
    if (!thread.blocked)
    {
        return thread.waitResult;
    }
    thread.waitResult = TIMEOUT;
    expire(thread);
    thread.blocked = false;
    return thread.waitResult;
};

const guard = open('mutex', 'Guard', {});
const mine = open('event', `Turn ${id}`, {});
const theirs = open('event', `Turn ${3 - id}`, {});
const never = sync.createEvent({ name: 'never' });
link.tell('test', 'opened', []);
/** Plain words of the run, kept whole by the mutex and by the turns alone. */
const shared = new Int32Array(/** @type {any} */ (here.memory.buffer), here.extra.at, 3);
let timeouts = 0;
/** Waits given up and asked again, each longer. @param {any[]} objects @param {number} first */
const waitUntilCome = (objects, first)=>{
    let milliseconds = first;
    let got = wait(objects, milliseconds);
    while (got === TIMEOUT)
    {
        timeouts++;
        milliseconds = milliseconds * 2 + 0.05;
        got = wait(objects, milliseconds);
    }
    return got;
};

if (hold)
{
    // Ended from outside, the mutex its own and a wait still queued.
    waitUntilCome([guard], 20);
    link.tell('test', 'holding', []);
    wait([mine], 60000);
}
for (let round = 0; round < rounds; round++)
{
    waitUntilCome([guard], round % 3 === 0 ? 0 : 20);
    const [one, two] = shared;
    shared[0] = one + 1;
    shared[1] = two + 1;
    if (one !== two)
    {
        throw new Error(`two threads held one mutex: ${one} and ${two}`);
    }
    sync.releaseMutex(guard, thread);
    // Turn and turn about: a signal lost to a wait given up in that moment
    // stops both for good, one given twice breaks the count.
    if (id === 1)
    {
        sync.setEvent(theirs);
    }
    const milliseconds = round % 4 === 0 ? 0 : 5;
    const index = round % 2 === 0 ? waitUntilCome([mine], milliseconds)
        : waitUntilCome([never, mine], milliseconds) - 1;
    if (index !== 0 || shared[2] !== 2 * round + (id === 1 ? 1 : 0))
    {
        throw new Error(`round ${round} of ${id}: object ${index}, turn ${shared[2]}`);
    }
    shared[2]++;
    if (id === 2)
    {
        sync.setEvent(theirs);
    }
}
const last = waitUntilCome([guard], 20);
sync.releaseMutex(guard, thread);
names.ended();
await link.ask('test', 'done', [id, { last, timeouts }]);

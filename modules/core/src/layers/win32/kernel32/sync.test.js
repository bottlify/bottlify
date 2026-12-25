/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { WAIT_WITH_INPUT, createSyncFunctions } from './sync.js';
import { floatImages, restoreFloatImages } from '../../cpu/internal/fpu-image.js';
import { createCriticalSections } from './critical.js';
import { sectionCode } from './lock-code.js';
import { linkedAt } from '../../../system/x86.js';
import { INTERLOCKED, INTERLOCKED_64 } from './interlocked.js';
import { childThread } from './cross-process.js';
import { kernelLayerAnswers } from '../kernel.fixture.js';
import { createProcessors } from './processor.js';
import { argBytesOf } from '../../../system/signature.js';

const CS_LOCK_COUNT = 0x04;
const CS_RECURSION_COUNT = 0x08;
const CS_OWNING_THREAD = 0x0c;
const CS_SPIN_COUNT = 0x14;
const CS_UNLOCKED = -1;

const INFINITE = 0xffffffff;
const WAIT_OBJECT_0 = 0x00000000;
const WAIT_ABANDONED_0 = 0x00000080;
const WAIT_TIMEOUT = 0x00000102;
const WAIT_FAILED = 0xffffffff;
const ERROR_SIGNAL_REFUSED = 156;
const ERROR_ACCESS_DENIED = 5;

/** What the bridge hands back for a call that cannot answer yet. */
const PARKED = Object.freeze({ parked: true });

/**
 * A kernel stand-in that models mutex ownership the way the real one does --
 * an owner, a recursion count, and a queue -- because these tests are about
 * what the guest's structure says at each transition, and that is derived from
 * exactly those three things.
 */
function fakeKernel(){
    const state = {
        /** @type {any[]} */ blocked: [],
        /** @type {any[]} */ woken: [],
        /** @type {number[]} */ advanced: [],
        /** @type {any[]} */ timed: [],
        /** Guest time, which a deadline is measured against. */ now: 0,
    };

    /** @param {any} object @param {any} thread */
    const acquire = (object, thread)=>{
        if (object.kind === 'mutex')
        {
            const abandoned = object.abandoned === true;
            object.owner = thread;
            object.recursion = 1;
            object.abandoned = false;
            return abandoned ? WAIT_ABANDONED_0 : WAIT_OBJECT_0;
        }
        if ((object.kind === 'event' || object.kind === 'timer') && !object.manualReset)
        {
            object.signalled = false;
        }
        if (object.kind === 'semaphore')
        {
            object.count--;
        }
        return WAIT_OBJECT_0;
    };

    /** @param {any} object */
    const signalled = object=>{
        switch (object.kind)
        {
            case 'mutex':
                return object.owner === null;
            case 'event':
                return object.signalled === true;
            case 'timer':
                return object.signalled === true;
            case 'semaphore':
                return object.count > 0;
            // As the kernel has it: signalled once it has ended, for ever.
            case 'thread':
                return (object.exitCode ?? null) !== null;
            default:
                return false;
        }
    };

    return {
        ...kernelLayerAnswers,
        state,
        /** @param {any} options */
        createMutex: options=>(
            { kind: 'mutex', owner: null, recursion: 0, waiters: [], ...options }),
        /** @param {any} options */
        createEvent: options=>(
            { kind: 'event', signalled: false, manualReset: false, waiters: [], ...options }),
        /** @param {any} options */
        createTimer: options=>(
            { kind: 'timer', signalled: false, manualReset: false, waiters: [], ...options }),
        /** @param {any} object @param {any} thread */
        wait(object, thread){
            if (object.kind === 'mutex' && object.owner === thread)
            {
                object.recursion++;
                return WAIT_OBJECT_0;
            }
            if (signalled(object))
            {
                return acquire(object, thread);
            }
            object.waiters.push(thread);
            state.blocked.push(thread);
            return null;
        },
        timeNow: ()=>state.now,
        // As last credited: behind, and no deadline is counted from it.
        clock: { virtualTime: ()=>state.now - 3, wallClock: ()=>state.now },
        /** @param {any[]} objects @param {any} thread @param {any} [timed] */
        waitAll(objects, thread, timed){
            state.timed.push(timed);
            if (!objects.every(object=>
                signalled(object) || (object.kind === 'mutex' && object.owner === thread)))
            {
                state.blocked.push(thread);
                return null;
            }
            let result = WAIT_OBJECT_0;
            for (const object of objects)
            {
                if (this.wait(object, thread) === WAIT_ABANDONED_0)
                {
                    result = WAIT_ABANDONED_0;
                }
            }
            return result;
        },
        /** @param {any[]} objects @param {any} thread @param {any} [timed] */
        waitAny(objects, thread, timed){
            state.timed.push(timed);
            for (let at = 0; at < objects.length; at++)
            {
                const object = objects[at];
                if (signalled(object) || (object.kind === 'mutex' && object.owner === thread))
                {
                    return { index: at, result: this.wait(object, thread) };
                }
            }
            state.blocked.push(thread);
            return null;
        },
        /** @param {any} object @param {any} thread */
        releaseMutex(object, thread){
            if (object.owner !== thread)
            {
                return false;
            }
            object.recursion--;
            if (object.recursion > 0)
            {
                return true;
            }
            const next = object.waiters.shift() ?? null;
            object.owner = next;
            object.recursion = next ? 1 : 0;
            return true;
        },
        /** @param {any} thread @param {string} reason */
        block: (thread, reason)=>state.blocked.push({ thread, reason }),
        /** @param {any} thread */
        wake: thread=>state.woken.push(thread),
        /** The count lives on the thread, and 127 is the most it carries. */
        /** @param {any} thread */
        suspendThread(thread){
            const previous = thread.suspendCount ?? 0;
            if (previous >= 127)
            {
                return null;
            }
            thread.suspendCount = previous + 1;
            return previous;
        },
        /** @param {any} thread */
        resumeThread(thread){
            const previous = thread.suspendCount ?? 0;
            thread.suspendCount = Math.max(0, previous - 1);
            return previous;
        },
        /** @param {any} thread @param {number} code */
        exitThread: (thread, code)=>state.woken.push({ exited: thread, code }),
        handles: {
            /** @type {Map<number, { type: string, object: any }>} */
            table: new Map(),
            /** All rights, for every handle it holds. */
            access: ()=>null,
            /** @param {number} handle @param {string} [type] */
            resolve(handle, type){
                const held = this.table.get(handle);
                if (!held || (type && held.type !== type))
                {
                    throw new Error(`bad handle ${handle}`);
                }
                return held.object;
            },
            /** @param {number} handle */
            typeOf(handle){
                return this.table.get(handle)?.type ?? null;
            },
        },
    };
}

/**
 * @param {number} [base]  where its memory lies: past 4 GiB for a 64-bit program's
 * @param {4 | 8} [pointerSize]
 */
function fakeHost(base = 0, pointerSize = 4){
    const bytes = new Uint8Array(0x1000);
    let free = 0x800;
    const kernel = fakeKernel();
    /** @type {{ first: any, second: any }} */
    const threads = { first: { id: 0x100 }, second: { id: 0x104 } };
    /** @type {any} */
    let current = threads.first;

    const host = {
        // Made from the kernel as win32 makes them: a test that changes the
        // kernel's count is answered with it.
        processors: createProcessors(/** @type {any} */ (Object.assign(kernel,
            { currentThread: ()=>current })), ()=>PARKED),
        bytes,
        kernel,
        threads,
        /** @param {any} thread */
        run: thread=>{
            current = thread;
        },
        currentThread: ()=>current,
        guest: guestOver(bytes, pointerSize, [], 0, base),
        /** @param {number} address @param {number} length */
        readMemory: (address, length)=>bytes.slice(address - base, address - base + length),
        /** @param {number} address @param {Uint8Array} data */
        writeMemory(address, data){
            bytes.set(data, address - base);
        },
        park: ()=>PARKED,
        /** @type {number[]} */
        errors: [],
        /** @param {number} code */
        setLastError: code=>host.errors.push(code),
        /** @param {number} milliseconds */
        advanceClock: milliseconds=>kernel.state.advanced.push(milliseconds),
        /** Guest memory for code and counters, from the top of this little machine. */
        allocate: (/** @type {number} */ size)=>{
            const at = base + free;
            free += size;
            return at;
        },
        /** @type {any} */
        critical: null,
        /** @param {number} address */
        readI32: address=>new DataView(bytes.buffer).getInt32(address - base, true),
        /** @param {number} address */
        readU64: address=>Number(new DataView(bytes.buffer).getBigUint64(address - base, true)),
        /** @param {number} handle @param {string} type @param {any} object */
        register(handle, type, object){
            kernel.handles.table.set(handle, { type, object });
            return object;
        },
    };
    host.critical = createCriticalSections({
        guest: host.guest,
        currentThread: ()=>current,
        /** @param {any} thread @param {string} reason */
        block: (thread, reason)=>kernel.state.blocked.push({ thread, reason }),
        /** @param {any} thread */
        wake: thread=>{
            kernel.state.woken.push(thread);
            return true;
        },
        now: ()=>0,
        park: ()=>PARKED,
        allocate: host.allocate,
    });
    return host;
}

/** What the export binding hands a guest-code entry: traps it can fall back to. */
function fakeBuilder(){
    /** @type {{ label: string, trap: any }[]} */
    const registered = [];
    return {
        registered,
        /** @param {string} label @param {any} trap */
        register: (label, trap)=>{
            registered.push({ label, trap });
            return 0x105000 + registered.length * 0x10;
        },
    };
}

test('a critical section is initialised in the guest structure, not beside it', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    const section = 0x200;

    // Whatever was in the guest's memory before must be gone: this is a struct
    // it allocated, and stale bytes read as a section somebody already holds.
    host.bytes.fill(0xcc, section, section + 0x18);

    fns.InitializeCriticalSection.handler([section]);
    assert.equal(host.readI32(section + CS_LOCK_COUNT), CS_UNLOCKED);
    assert.equal(host.readI32(section + CS_RECURSION_COUNT), 0);
    assert.equal(host.readI32(section + CS_OWNING_THREAD), 0);
    // Windows 8 and later keep no debug record and say so with -1, which
    // DeleteCriticalSection clears (Wine's kernel32 sync test_crit_section).
    assert.equal(host.readI32(section), -1);
    fns.DeleteCriticalSection.handler([section]);
    assert.equal(host.readI32(section), 0);
    // Left free, as Wine leaves it: a program that enters it after deleting it
    // takes it rather than waiting for an owner that is not there.
    assert.equal(host.readI32(section + CS_LOCK_COUNT), CS_UNLOCKED);
    assert.equal(host.readI32(section + CS_RECURSION_COUNT), 0);
    assert.equal(host.readI32(section + CS_OWNING_THREAD), 0);
    fns.InitializeCriticalSectionAndSpinCount.handler([section, 4000]);
    assert.equal(host.readI32(section), -1);
});

test('entering, leaving and trying a section are guest code, placed once', ()=>{
    // The structure the program passes is the lock, and every export that
    // touches it points at a few instructions rather than at a trap. What the
    // host places is the code, the two traps it falls back to, and nothing
    // else; asking twice places nothing more.
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    const builder = fakeBuilder();

    const enter = fns.EnterCriticalSection.guest(builder);
    const leave = fns.LeaveCriticalSection.guest(builder);
    const attempt = fns.TryEnterCriticalSection.guest(builder);

    assert.deepEqual(builder.registered.map(one=>one.label), ['<cs-wait>', '<cs-wake>']);
    assert.ok(enter !== leave && leave !== attempt && enter !== attempt, 'three places');
    const counters = host.critical.counters();
    const code = sectionCode(false, counters);
    for (const [at, routine] of /** @type {const} */ ([[enter, code.enter], [leave, code.leave],
        [attempt, code.tryEnter]]))
    {
        assert.deepEqual([...host.bytes.slice(at, at + routine.code.length)],
            [...linkedAt(routine, at, { wait: 0x105010, wake: 0x105020 })]);
    }

    assert.equal(fns.EnterCriticalSection.guest(builder), enter, 'the same place again');
    assert.equal(builder.registered.length, 2, 'and no more traps');
    // The trap beside it is a 64-bit process's (critical-paths.itest.js).
    assert.equal(typeof fns.EnterCriticalSection.handler, 'function');
});

test('the fast paths are placed where the host keeps code, not in the heap beside data',
    ()=>{
        // Code beside data a program writes is code a translator keeps finding
        // stored into: in one title the entry ran interpreted thirty-two million
        // times in two minutes, because the counters sat eight bytes before it.
        const host = fakeHost();
        /** @type {number[]} */
        const placed = [];
        /** @type {any} */ (host).allocateCode = ()=>{
            const at = 0x400 + placed.length * 0x80;
            placed.push(at);
            return at;
        };
        const fns = createSyncFunctions(/** @type {any} */ (host));
        const builder = fakeBuilder();
        const enter = fns.EnterCriticalSection.guest(builder);
        const leave = fns.LeaveCriticalSection.guest(builder);
        const attempt = fns.TryEnterCriticalSection.guest(builder);
        assert.deepEqual([enter, leave, attempt], placed, 'every fast path from the code pages');
    });

test('the traps behind the fast paths queue a loser and wake it', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    const builder = fakeBuilder();
    fns.EnterCriticalSection.guest(builder);
    const [wait, wake] = builder.registered.map(one=>one.trap);
    const section = 0x200;

    // The first thread holds it; the second lost the bit and traps.
    host.run(host.threads.first);
    fns.InitializeCriticalSection.handler([section]);
    fns.EnterCriticalSection.handler([section]);
    host.run(host.threads.second);
    assert.equal(wait.handler([section]), PARKED);
    assert.equal(host.kernel.state.blocked.length, 1);
    assert.equal(host.kernel.state.blocked[0].thread, host.threads.second);

    // The owner's release found the count saying somebody waits.
    host.run(host.threads.first);
    new DataView(host.bytes.buffer).setInt32(section + CS_LOCK_COUNT, -5, true);
    assert.equal(wake.handler([section]), 0);
    assert.deepEqual(host.kernel.state.woken, [host.threads.second]);
    assert.equal(host.readI32(section + CS_LOCK_COUNT), -3, 'free, one on its way');
    // It runs to find the first in again, and says so.
    fns.EnterCriticalSection.handler([section]);
    host.run(host.threads.second);
    assert.equal(wait.handler([section, 1]), PARKED);
    assert.equal(host.critical.diagnostics().lost, 1);
});

test('initialising or deleting a section forgets whoever was queued on it', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    const builder = fakeBuilder();
    fns.EnterCriticalSection.guest(builder);
    const [wait] = builder.registered.map(one=>one.trap);

    for (const section of [0x200, 0x300])
    {
        fns.InitializeCriticalSection.handler([section]);
        fns.EnterCriticalSection.handler([section]);
    }
    host.run(host.threads.second);
    wait.handler([0x200]);
    assert.equal(host.critical.diagnostics().queued, 1);
    fns.DeleteCriticalSection.handler([0x200]);
    assert.equal(host.critical.diagnostics().queued, 0);

    wait.handler([0x300]);
    fns.InitializeCriticalSection.handler([0x300]);
    assert.equal(host.critical.diagnostics().queued, 0);
    assert.equal(host.readI32(0x300 + CS_LOCK_COUNT), CS_UNLOCKED);
});

test('a spin count is recorded where a guest looks for it', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);

    assert.equal(fns.InitializeCriticalSectionAndSpinCount.handler([0x200, 4000]), 1);
    assert.equal(host.readI32(0x200 + CS_SPIN_COUNT), 4000);
    assert.equal(host.readI32(0x200 + CS_LOCK_COUNT), CS_UNLOCKED);
});

test('InitializeCriticalSectionEx makes InitializeCriticalSection\'s section, flags aside', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    host.bytes.fill(0xcc, 0x200, 0x200 + 0x18);

    assert.equal(argBytesOf(fns.InitializeCriticalSectionEx), 12);
    // CRITICAL_SECTION_NO_DEBUG_INFO, as the 2015 runtime passes it.
    assert.equal(fns.InitializeCriticalSectionEx.handler([0x200, 4000, 0x01000000]), 1);
    assert.equal(host.readI32(0x200), -1, 'no debug record');
    assert.equal(host.readI32(0x200 + CS_LOCK_COUNT), CS_UNLOCKED);
    assert.equal(host.readI32(0x200 + CS_RECURSION_COUNT), 0);
    assert.equal(host.readI32(0x200 + CS_OWNING_THREAD), 0);
    assert.equal(host.readI32(0x200 + CS_SPIN_COUNT), 4000);
    // The count's top byte holds flags, not count.
    fns.InitializeCriticalSectionEx.handler([0x200, 0x80000fa0, 0]);
    assert.equal(host.readI32(0x200 + CS_SPIN_COUNT), 0xfa0);
});

test('InitializeCriticalSectionEx has no debug information unless it is forced', ()=>{
    // Wine's kernel32 sync.c test_crit_section, as Windows 8 on answers it.
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    for (const flags of [0, 0x01000000])
    {
        assert.equal(fns.InitializeCriticalSectionEx.handler([0x200, 4000, flags]), 1);
        assert.equal(host.readI32(0x200), -1, 'DebugInfo');
        assert.equal(host.readI32(0x200 + CS_LOCK_COUNT), CS_UNLOCKED);
        assert.equal(host.readI32(0x200 + CS_SPIN_COUNT), 4000);
    }
    assert.equal(fns.InitializeCriticalSectionEx.handler([0x200, 0, 0x10000000]), 1);
    const debug = host.readI32(0x200);
    assert.ok(debug !== 0 && debug !== -1, 'RTL_CRITICAL_SECTION_FLAG_FORCE_DEBUG_INFO');
    assert.equal(host.readI32(debug + 4), 0x200, 'naming its section');
    assert.equal(fns.InitializeCriticalSectionEx.handler([0x200, 0, 0x10]), 0);
    assert.equal(host.errors.at(-1), 87);
});

test('a 64-bit section past 4 GiB and its forced debug record name each other whole', ()=>{
    // Each pointer the record and the section hold is eight bytes: the section's
    // own address was written as its low dword, the record's 4 GiB below it.
    const base = 0x1_4000_0000;
    const host = fakeHost(base, 8);
    const fns = createSyncFunctions(/** @type {any} */ ({ ...host, pointerSize: 8 }));
    const section = base + 0x200;
    assert.equal(fns.InitializeCriticalSectionEx.handler([section, 0, 0x10000000]), 1);
    const debug = host.readU64(section);
    assert.ok(debug >= base && debug < base + 0x1000, `DebugInfo 0x${debug.toString(16)}`);
    assert.equal(host.readU64(debug + 8), section, 'CriticalSection, after Type and its index');
});

test('SetCriticalSectionSpinCount keeps the count in the section and answers the old one', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    fns.InitializeCriticalSectionAndSpinCount.handler([0x200, 4000]);

    assert.equal(argBytesOf(fns.SetCriticalSectionSpinCount), 8);
    assert.equal(fns.SetCriticalSectionSpinCount.handler([0x200, 1500]), 4000);
    assert.equal(host.readI32(0x200 + CS_SPIN_COUNT), 1500);
    assert.equal(host.readI32(0x200 + CS_LOCK_COUNT), CS_UNLOCKED, 'nothing else in it moves');
    assert.equal(fns.SetCriticalSectionSpinCount.handler([0x200, 0]), 1500);
});

test('the interlocked exports are guest code, placed once where the host keeps code', ()=>{
    // One locked instruction on the program's dword each: nothing to trap
    // into, so the export binds to the code and registers no trap at all.
    const host = fakeHost();
    /** @type {number[]} */
    const placed = [];
    /** @type {any} */ (host).allocateCode = (/** @type {number} */ size)=>{
        const at = 0x900 + placed.length * 0x20;
        assert.ok(size <= 0x20);
        placed.push(at);
        return at;
    };
    const fns = createSyncFunctions(/** @type {any} */ (host));
    const builder = fakeBuilder();
    const every = { ...INTERLOCKED, ...INTERLOCKED_64 };
    const names = /** @type {(keyof typeof every)[]} */ (Object.keys(every));
    assert.deepEqual(names.sort(), ['InterlockedCompareExchange',
        'InterlockedCompareExchange64', 'InterlockedDecrement', 'InterlockedExchange',
        'InterlockedExchangeAdd', 'InterlockedIncrement']);
    for (const name of names)
    {
        const entry = /** @type {any} */ (fns[name]);
        assert.equal('handler' in entry, false, `${name} has nothing to trap into`);
        assert.equal(argBytesOf(entry), argBytesOf(every[name]));
        const at = entry.guest(builder);
        assert.ok(placed.includes(at), `${name} is in the code pages`);
        const { code } = every[name];
        assert.deepEqual([...host.bytes.slice(at, at + code.length)], [...code]);
        assert.equal(entry.guest(builder), at, 'the same place again');
    }
    assert.equal(placed.length, names.length, 'each placed once');
    assert.deepEqual(builder.registered, [], 'and no trap registered for any');
});

test('each interlocked routine is its one locked instruction, and pops what it was passed',
    ()=>{
        // What each answers -- the value after for an increment and a
        // decrement, the value before for the rest -- is run through the
        // import on both engines by kernel32-inguest.itest.
        /** @param {Uint8Array} code @param {number[]} instruction */
        const holds = (code, instruction)=>code.join(',').includes(instruction.join(','));
        const { InterlockedIncrement, InterlockedDecrement, InterlockedExchange,
            InterlockedExchangeAdd, InterlockedCompareExchange } = INTERLOCKED;
        assert.ok(holds(InterlockedIncrement.code, [0xf0, 0x0f, 0xc1, 0x01, 0x40]),
            'lock xadd [ecx], eax; inc eax');
        assert.ok(holds(InterlockedDecrement.code, [0xf0, 0x0f, 0xc1, 0x01, 0x48]),
            'lock xadd [ecx], eax; dec eax');
        assert.ok(holds(InterlockedExchange.code, [0x87, 0x01]), 'xchg [ecx], eax');
        assert.ok(holds(InterlockedExchangeAdd.code, [0xf0, 0x0f, 0xc1, 0x01, 0xc2]),
            'lock xadd [ecx], eax, and nothing after it');
        assert.ok(holds(InterlockedCompareExchange.code, [0xf0, 0x0f, 0xb1, 0x11]),
            'lock cmpxchg [ecx], edx');
        for (const spec of Object.values(INTERLOCKED))
        {
            const { code } = spec;
            assert.deepEqual([...code.slice(-3)], [0xc2, argBytesOf(spec), 0x00], 'ret argBytes');
            assert.deepEqual([...code.slice(0, 4)], [0x8b, 0x4c, 0x24, 0x04],
                'the pointer from the first argument');
        }
        // At 64 bits the same instruction on [rcx], the value from EDX and
        // the comparand from R8D, and a plain ret: x64 has its callers pop.
        assert.ok(holds(InterlockedIncrement.long, [0xf0, 0x0f, 0xc1, 0x01, 0xff, 0xc0]),
            'lock xadd [rcx], eax; inc eax');
        assert.ok(holds(InterlockedDecrement.long, [0xf0, 0x0f, 0xc1, 0x01, 0xff, 0xc8]),
            'lock xadd [rcx], eax; dec eax');
        assert.ok(holds(InterlockedExchange.long, [0x89, 0xd0, 0x87, 0x01]),
            'mov eax, edx; xchg [rcx], eax');
        assert.ok(holds(InterlockedExchangeAdd.long, [0x89, 0xd0, 0xf0, 0x0f, 0xc1, 0x01]),
            'mov eax, edx; lock xadd [rcx], eax');
        assert.ok(holds(InterlockedCompareExchange.long,
            [0x44, 0x89, 0xc0, 0xf0, 0x0f, 0xb1, 0x11]), 'mov eax, r8d; lock cmpxchg [rcx], edx');
        for (const { long } of Object.values(INTERLOCKED))
        {
            assert.equal(long[long.length - 1], 0xc3, 'ret');
        }
        const { InterlockedCompareExchange64 } = INTERLOCKED_64;
        assert.ok(holds(InterlockedCompareExchange64.code, [0xf0, 0x0f, 0xc7, 0x0e]),
            'lock cmpxchg8b [esi]');
        assert.deepEqual([...InterlockedCompareExchange64.code.slice(-5)],
            [0x5e, 0x5b, 0xc2, 20, 0x00], 'esi and ebx back, ret 20');
        assert.ok(holds(InterlockedCompareExchange64.long, [0xf0, 0x48, 0x0f, 0xb1, 0x11]),
            'lock cmpxchg [rcx], rdx');
    });

test('waiting for all of several objects reports one answer, not an index', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    const first = host.kernel.createEvent({ signalled: true, manualReset: true });
    const second = host.kernel.createEvent({ signalled: true, manualReset: true });
    host.register(0x10, 'event', first);
    host.register(0x14, 'event', second);

    const array = 0x400;
    const view = new DataView(host.bytes.buffer);
    view.setUint32(array, 0x10, true);
    view.setUint32(array + 4, 0x14, true);

    assert.equal(fns.WaitForMultipleObjects.handler([2, array, 1, INFINITE]), WAIT_OBJECT_0);
});

test('waiting for any one of them reports which one, as an offset from the base', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    const first = host.kernel.createEvent({ signalled: false });
    const second = host.kernel.createEvent({ signalled: true });
    host.register(0x10, 'event', first);
    host.register(0x14, 'event', second);

    const array = 0x400;
    const view = new DataView(host.bytes.buffer);
    view.setUint32(array, 0x10, true);
    view.setUint32(array + 4, 0x14, true);

    assert.equal(fns.WaitForMultipleObjects.handler([2, array, 0, INFINITE]),
        WAIT_OBJECT_0 + 1, 'the second one, which is what makes it a base');
});

test('a 64-bit caller\'s handle array holds a quadword a handle', ()=>{
    // HANDLE is a pointer: read four bytes apart, the second handle of the set
    // was the first's high half -- zero, an invalid handle, and the whole
    // wait failed.
    const host = fakeHost();
    const fns = createSyncFunctions({ ...host, pointerSize: 8 });
    host.register(0x10, 'event', host.kernel.createEvent({ signalled: false }));
    host.register(0x14, 'event', host.kernel.createEvent({ signalled: true }));

    const array = 0x400;
    const view = new DataView(host.bytes.buffer);
    view.setBigUint64(array, 0x10n, true);
    view.setBigUint64(array + 8, 0x14n, true);

    assert.equal(fns.WaitForMultipleObjects.handler([2, array, 0, INFINITE]), WAIT_OBJECT_0 + 1);
});

test('a zero timeout that finds nothing ready times out instead of blocking', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    host.register(0x10, 'event', host.kernel.createEvent({ signalled: false }));
    new DataView(host.bytes.buffer).setUint32(0x400, 0x10, true);

    assert.equal(fns.WaitForMultipleObjects.handler([1, 0x400, 0, 0]), WAIT_TIMEOUT);
    assert.equal(host.kernel.state.blocked.length, 0, 'and did not join the queue');
    assert.deepEqual(host.kernel.state.advanced, [], 'nor credit a clock it never waited on');
});

test('a zero timeout that finds an object ready still takes it', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    const event = host.kernel.createEvent({ signalled: true });
    host.register(0x10, 'event', event);
    new DataView(host.bytes.buffer).setUint32(0x400, 0x10, true);

    assert.equal(fns.WaitForMultipleObjects.handler([1, 0x400, 0, 0]), WAIT_OBJECT_0);
    assert.equal(event.signalled, false, 'an auto-reset event was consumed, not merely peeked');
});

test('a waitable timer in a set is ready once the clock has signalled it', ()=>{
    // WaitForSingleObject stopped needing a timer special case; a timer among
    // several handles is the same test as an event's, because the clock owns
    // the object's signalled state and a poll only reads it.
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    const timer = host.kernel.createTimer({ manualReset: false });
    timer.signalled = true;
    host.register(0x10, 'timer', timer);
    const idle = host.kernel.createTimer({ manualReset: false });
    host.register(0x14, 'timer', idle);
    new DataView(host.bytes.buffer).setUint32(0x400, 0x10, true);

    assert.equal(fns.WaitForMultipleObjects.handler([1, 0x400, 0, 0]), WAIT_OBJECT_0);
    assert.equal(timer.signalled, false, 'a synchronisation timer is consumed by the wait');

    new DataView(host.bytes.buffer).setUint32(0x400, 0x14, true);
    assert.equal(fns.WaitForMultipleObjects.handler([1, 0x400, 0, 0]), WAIT_TIMEOUT,
        'an armed but not-yet-due timer is not ready');
});

test('a thread in a polled set is ready once it has ended', ()=>{
    // Joining a worker by polling its handle with WaitForMultipleObjects: an
    // ended thread is signalled, one still running is not.
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    const worker = { kind: 'thread', id: 0x108, exitCode: /** @type {number | null} */ (null) };
    host.register(0x20, 'thread', worker);
    new DataView(host.bytes.buffer).setUint32(0x400, 0x20, true);

    assert.equal(fns.WaitForMultipleObjects.handler([1, 0x400, 0, 0]), WAIT_TIMEOUT);
    worker.exitCode = 0;
    assert.equal(fns.WaitForMultipleObjects.handler([1, 0x400, 0, 0]), WAIT_OBJECT_0);
    assert.equal(fns.WaitForMultipleObjects.handler([1, 0x400, 1, 0]), WAIT_OBJECT_0,
        'and stays so, for a wait on all of the set too');
});

test('a finite timeout is a wait with a deadline, not an immediate refusal', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    host.kernel.state.now = 1000;
    host.register(0x10, 'event', host.kernel.createEvent({ signalled: false }));
    new DataView(host.bytes.buffer).setUint32(0x400, 0x10, true);

    // Parked, not refused. Answering at once that the time elapsed never lets
    // whoever would signal the object have a turn, so the loop a program wraps
    // around this cannot terminate however long it runs.
    assert.equal(fns.WaitForMultipleObjects.handler([1, 0x400, 0, 250]), PARKED);
    assert.deepEqual(host.kernel.state.timed.at(-1), { deadline: 1250, result: WAIT_TIMEOUT },
        'the deadline is guest time, not a duration: the scheduler compares, it does not count');

    // INFINITE carries no deadline at all rather than one far away, so nothing
    // downstream has to decide how far away is far enough.
    fns.WaitForMultipleObjects.handler([1, 0x400, 0, INFINITE]);
    assert.equal(host.kernel.state.timed.at(-1), undefined);
});

test('a wait for all of a set naming one object twice fails; a wait for any of it does not', ()=>{
    // WaitForMultipleObjects: the array "may not contain multiple copies of the
    // same handle"; Windows refuses one for all of them with ERROR_INVALID_PARAMETER,
    // under one handle or two onto the object, and takes one for any of them.
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    const semaphore = { kind: 'semaphore', count: 1, maximum: 4, waiters: [] };
    host.register(0x10, 'semaphore', semaphore);
    host.register(0x14, 'semaphore', semaphore);
    const view = new DataView(host.bytes.buffer);
    for (const second of [0x10, 0x14])
    {
        view.setUint32(0x400, 0x10, true);
        view.setUint32(0x404, second, true);
        assert.equal(fns.WaitForMultipleObjects.handler([2, 0x400, 1, INFINITE]), WAIT_FAILED);
        assert.equal(host.errors.at(-1), 87, 'ERROR_INVALID_PARAMETER');
        assert.equal(semaphore.count, 1, 'nothing taken');
    }
    assert.equal(fns.WaitForMultipleObjects.handler([2, 0x400, 0, 0]), WAIT_OBJECT_0);
    assert.equal(semaphore.count, 0, 'one count taken for any of them');
});

test('a wait on nothing, or on too much, fails rather than guessing', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);

    assert.equal(fns.WaitForMultipleObjects.handler([0, 0x400, 0, INFINITE]), WAIT_FAILED);
    assert.equal(fns.WaitForMultipleObjects.handler([65, 0x400, 0, INFINITE]), WAIT_FAILED);
});

test('suspending another thread reports the count before, and resuming undoes it', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    const other = host.threads.second;
    host.register(0x20, 'thread', other);

    assert.equal(fns.SuspendThread.handler([0x20]), 0, 'nobody had suspended it yet');
    assert.equal(fns.SuspendThread.handler([0x20]), 1, 'and now one caller had');
    assert.equal(other.suspendCount, 2);

    assert.equal(fns.ResumeThread.handler([0x20]), 2);
    assert.equal(fns.ResumeThread.handler([0x20]), 1);
    assert.equal(other.suspendCount, 0);
    assert.equal(fns.ResumeThread.handler([0x20]), 0, 'resuming a running thread changes nothing');
    assert.equal(host.kernel.state.blocked.length, 0,
        'suspension is a count beside the thread\'s state, not a wait of its own');
});

test('a suspension past MAXIMUM_SUSPEND_COUNT fails and leaves the count alone', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    const other = host.threads.second;
    host.register(0x20, 'thread', other);

    for (let count = 0; count < 127; count++)
    {
        assert.equal(fns.SuspendThread.handler([0x20]), count);
    }
    assert.equal(fns.SuspendThread.handler([0x20]), 0xffffffff, '(DWORD)-1');
    assert.equal(other.suspendCount, 127);
    assert.deepEqual(host.errors, [ERROR_SIGNAL_REFUSED]);
});

test('GetThreadTimes fills a FILETIME per slot, zero exit for a running thread', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    host.register(0x20, 'thread', host.threads.second);

    const read64 = (/** @type {number} */ at)=>new DataView(host.bytes.buffer).getBigInt64(at, true);
    assert.equal(fns.GetThreadTimes.handler([0x20, 0x300, 0x308, 0x310, 0x318]), 1);
    assert.notEqual(read64(0x300), 0n, 'a creation time');
    assert.equal(read64(0x308), 0n, 'a running thread has no exit time');
    assert.equal(read64(0x310), 0n);
    assert.equal(read64(0x318), 0n);

    host.threads.second.exitCode = 0;
    assert.equal(fns.GetThreadTimes.handler([0x20, 0x300, 0x308, 0x310, 0x318]), 1);
    assert.notEqual(read64(0x308), 0n, 'an ended thread has an exit time');

    assert.equal(fns.GetThreadTimes.handler([0x1234, 0x300, 0x308, 0x310, 0x318]), 0);
    assert.deepEqual(host.errors, [6], 'ERROR_INVALID_HANDLE');
});

test('GetProcessTimes fills the same four FILETIMEs for this process', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    const read64 = (/** @type {number} */ at)=>new DataView(host.bytes.buffer).getBigInt64(at, true);
    assert.equal(fns.GetProcessTimes.handler([0xffffffff, 0x300, 0x308, 0x310, 0x318]), 1);
    assert.notEqual(read64(0x300), 0n, 'a creation time');
    assert.deepEqual([read64(0x308), read64(0x310), read64(0x318)], [0n, 0n, 0n],
        'running: no exit time');
    assert.equal(fns.GetProcessTimes.handler([0x1234, 0x300, 0x308, 0x310, 0x318]), 0);
    assert.deepEqual(host.errors, [6], 'ERROR_INVALID_HANDLE');
});

test('the user times are the processor time the scheduler gave, the process\'s past the wall'
    + ' clock when its threads ran at once', ()=>{
    const host = fakeHost();
    /** @type {any} */ (host.kernel).processCpuMs = ()=>2500;
    const fns = createSyncFunctions(host);
    host.register(0x20, 'thread', host.threads.second);
    host.threads.second.cpuMs = 1250.5;
    const read64 = (/** @type {number} */ at)=>new DataView(host.bytes.buffer).getBigInt64(at, true);
    assert.equal(fns.GetThreadTimes.handler([0x20, 0, 0, 0x310, 0x318]), 1);
    assert.deepEqual([read64(0x310), read64(0x318)], [0n, 12_505_000n], '100 ns units, user time');
    assert.equal(fns.GetProcessTimes.handler([0xffffffff, 0, 0, 0x310, 0x318]), 1);
    assert.equal(read64(0x318), 25_000_000n);
});

test('SetThreadAffinityMask records the mask and answers the one before', ()=>{
    // One processor: its mask is the only one there is to set, and the one a
    // thread had before (Wine's kernel32 test_thread_processor).
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    host.register(0x20, 'thread', host.threads.second);

    assert.equal(fns.SetThreadAffinityMask.handler([0x20, 1]), 1, 'the process\'s, before');
    assert.equal(host.threads.second.affinityMask, 1);
    assert.equal(fns.SetThreadAffinityMask.handler([0x20, 0xffffffff]), 1, 'every processor');

    assert.equal(fns.SetThreadAffinityMask.handler([0x20, 2]), 0, 'a processor there is not');
    assert.equal(fns.SetThreadAffinityMask.handler([0x20, 0]), 0, 'no processor');
    assert.equal(fns.SetThreadAffinityMask.handler([0x1234, 1]), 0, 'not a thread');
    assert.deepEqual(host.errors, [87, 87, 6], 'ERROR_INVALID_PARAMETER, then _HANDLE');
    assert.equal(host.threads.second.affinityMask, 1, 'nothing changed by a refusal');
});

test('GetThreadGroupAffinity answers the thread\'s mask in group zero, the mask a pointer wide',
    ()=>{
        for (const pointerSize of [4, 8])
        {
            const host = fakeHost();
            /** @type {any} */ (host.kernel).processors = ()=>4;
            const fns = createSyncFunctions({ ...host, pointerSize });
            host.register(0x20, 'thread', host.threads.second);
            assert.equal(fns.SetThreadAffinityMask.handler([0x20, 6]), 0xf);
            const out = 0x500;
            host.bytes.fill(0xcc, out, out + 32);
            assert.equal(fns.GetThreadGroupAffinity.handler([0x20, out]), 1);
            const view = new DataView(host.bytes.buffer);
            assert.equal(view.getUint32(out, true), 6, 'the mask');
            if (pointerSize === 8)
            {
                assert.equal(view.getUint32(out + 4, true), 0, 'all eight bytes of it');
            }
            assert.deepEqual([...host.bytes.subarray(out + pointerSize, out + pointerSize + 8)],
                new Array(8).fill(0), 'group zero, the reserved words zero');
            assert.equal(host.bytes[out + pointerSize + 8], 0xcc, 'and nothing past them');
            assert.equal(fns.GetThreadGroupAffinity.handler([0x1234, out]), 0, 'not a thread');
            assert.equal(fns.GetThreadGroupAffinity.handler([0x20, 0]), 0,
                'no structure to fill is refused, not written through');
        }
    });

test('on four processors a thread is kept to the ones its mask names, within its process\'s',
    ()=>{
        const host = fakeHost();
        /** @type {any} */ (host.kernel).processors = ()=>4;
        const fns = createSyncFunctions(host);
        host.register(0x20, 'thread', host.threads.second);

        assert.equal(fns.SetThreadAffinityMask.handler([0x20, 4]), 0xf, 'every processor before');
        assert.equal(fns.SetThreadAffinityMask.handler([0x20, 0x13]), 4,
            'the bits past the fourth go');
        assert.equal(host.threads.second.affinityMask, 3);
        assert.equal(fns.SetThreadAffinityMask.handler([0x20, 0x10]), 0, 'none of the four');
        assert.deepEqual(host.errors, [87]);
    });

test('a thread that moves itself off its processor gives up its turn and answers the old mask',
    ()=>{
        // A program pins itself to each processor in turn and reads the APIC id
        // there: the call returns on one the new mask names.
        const host = fakeHost();
        /** @type {any} */
        const kernel = host.kernel;
        kernel.processors = ()=>4;
        kernel.processorOf = (/** @type {any} */ thread)=>(thread === host.threads.first ? 2 : 0);
        /** @type {any[]} */
        const blocked = [];
        kernel.block = (/** @type {any} */ thread, /** @type {string} */ reason,
            /** @type {any} */ timed)=>blocked.push({ thread, reason, timed });
        host.kernel.state.now = 50;
        const fns = createSyncFunctions(host);

        assert.equal(fns.SetThreadAffinityMask.handler([0xfffffffe, 0xc]), 0xf, 'still on 2');
        assert.deepEqual(blocked, []);
        assert.equal(fns.SetThreadAffinityMask.handler([0xfffffffe, 1]), PARKED, 'off 2');
        assert.deepEqual(blocked, [{ thread: host.threads.first, reason: 'SetThreadAffinityMask',
            timed: { deadline: 47, result: 0xc } }], 'woken at once, with the mask before');
        assert.equal(host.threads.first.affinityMask, 1);

        host.register(0x20, 'thread', host.threads.second);
        assert.equal(fns.SetThreadAffinityMask.handler([0x20, 2]), 0xf, 'another thread: no wait');
        assert.equal(blocked.length, 1);
    });

test('SetThreadIdealProcessor records the ideal and answers the one before', ()=>{
    const host = fakeHost();
    /** @type {any} */ (host.kernel).processors = ()=>4;
    const fns = createSyncFunctions(host);
    host.register(0x20, 'thread', host.threads.second);

    assert.equal(fns.SetThreadIdealProcessor.handler([0x20, 1]), 0, 'processor 0 before');
    assert.equal(fns.SetThreadIdealProcessor.handler([0x20, 3]), 1);
    assert.equal(host.threads.second.idealProcessor, 3);
    assert.equal(fns.SetThreadIdealProcessor.handler([0x20, 32]), 3, 'MAXIMUM_PROCESSORS reads');
    assert.equal(host.threads.second.idealProcessor, 3);
});

test('SetThreadIdealProcessor refuses a processor the machine does not have', ()=>{
    // Wine's kernel32 test_thread_processor: MAXIMUM_PROCESSORS + 1 is (DWORD)-1
    // and ERROR_INVALID_PARAMETER, MAXIMUM_PROCESSORS itself an answer.
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    assert.equal(fns.SetThreadIdealProcessor.handler([0xfffffffe, 0]), 0);
    assert.equal(fns.SetThreadIdealProcessor.handler([0xfffffffe, 1]), 0xffffffff, 'one: 0 only');
    assert.equal(fns.SetThreadIdealProcessor.handler([0xfffffffe, 33]), 0xffffffff);
    assert.equal(fns.SetThreadIdealProcessor.handler([0xfffffffe, 32]), 0);
    assert.equal(fns.SetThreadIdealProcessor.handler([0x1234, 0]), 0xffffffff, 'not a thread');
    assert.deepEqual(host.errors, [87, 87, 6]);
});

test('MAXIMUM_PROCESSORS is the bits of a mask: 64 in a 64-bit process', ()=>{
    const host = fakeHost(0, 8);
    const fns = createSyncFunctions(host);
    assert.equal(fns.SetThreadIdealProcessor.handler([0xfffffffe, 64]), 0);
    assert.equal(fns.SetThreadIdealProcessor.handler([0xfffffffe, 65]), 0xffffffff);
    assert.equal(fns.SetThreadIdealProcessor.handler([0xfffffffe, 32]), 0xffffffff, 'the 33rd');
    assert.deepEqual(host.errors, [87, 87]);
});

test('a thread resumed while queued behind a released section takes it', ()=>{
    // Suspended behind a section, a thread is passed over by the release that
    // nobody else could take; resuming it wakes it then.
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    const builder = fakeBuilder();
    fns.EnterCriticalSection.guest(builder);
    fns.LeaveCriticalSection.guest(builder);
    const [wait] = builder.registered.map(one=>one.trap);
    const section = 0x200;
    const waiter = host.threads.second;
    host.register(0x20, 'thread', waiter);
    fns.InitializeCriticalSection.handler([section]);
    fns.EnterCriticalSection.handler([section]);

    host.run(waiter);
    wait.handler([section]);
    host.run(host.threads.first);
    fns.SuspendThread.handler([0x20]);
    fns.LeaveCriticalSection.handler([section]);
    assert.deepEqual(host.kernel.state.woken, [], 'nobody could take it');

    assert.equal(fns.ResumeThread.handler([0x20]), 1);
    assert.deepEqual(host.kernel.state.woken, [waiter]);
});

test('a thread that has ended cannot be suspended', ()=>{
    // Wine's thread test: SuspendThread on a thread that has finished answers
    // (DWORD)-1, with ERROR_ACCESS_DENIED.
    const host = fakeHost();
    Object.assign(host.kernel, { ThreadState: { TERMINATED: 'terminated' } });
    const fns = createSyncFunctions(host);
    const other = host.threads.second;
    other.state = 'terminated';
    host.register(0x20, 'thread', other);

    assert.equal(fns.SuspendThread.handler([0x20]), 0xffffffff);
    assert.deepEqual(host.errors, [ERROR_ACCESS_DENIED]);
    assert.equal(other.suspendCount ?? 0, 0, 'and nothing is counted');
});

test('resuming a child\'s first thread is asked of the child, where it runs', async()=>{
    // CREATE_SUSPENDED, WriteProcessMemory, ResumeThread is how a launcher
    // hollows its child. The thread is the child's, so its count is too: the
    // call is made there, on the thread of the id CreateProcess answered.
    const host = /** @type {any} */ (fakeHost());
    /** @type {any[]} */
    const asked = [];
    host.askChild = (/** @type {any} */ record, /** @type {any} */ call)=>{
        asked.push({ record, call });
        return Promise.resolve({ result: 1, error: 0, outs: [null] });
    };
    /** @type {any[]} */
    const errors = [];
    /** @type {any} */ (host).setLastErrorFor = (/** @type {any} */ thread, /** @type {number} */ code)=>
        errors.push({ thread, code });
    const fns = createSyncFunctions(host);
    const child = { imagePath: 'C:\\App\\child.exe', threadId: 0x2c };
    host.register(0x24, 'process-thread', childThread(child, 0x2c));

    assert.equal(await fns.ResumeThread.handler([0x24]), 1, 'the count the child\'s thread had');
    assert.deepEqual(asked, [{ record: child, call: { call: 'ResumeThread',
        args: [{ thread: 0x2c }] } }]);
    assert.deepEqual(errors, [{ thread: host.threads.first, code: 0 }],
        'the last error set on the thread that asked');
});

test('a child no run can ask fails the resume with ERROR_ACCESS_DENIED', ()=>{
    // Answering as if resumed would tell the launcher its child is running.
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    host.register(0x24, 'process-thread',
        childThread({ imagePath: 'C:\\App\\child.exe', threadId: 0x2c }, 0x2c));

    assert.equal(fns.ResumeThread.handler([0x24]), WAIT_FAILED);
    assert.equal(fns.SuspendThread.handler([0x24]), WAIT_FAILED);
    assert.deepEqual(host.errors, [ERROR_ACCESS_DENIED, ERROR_ACCESS_DENIED]);
});

test('argument sizes match what the guest compiled against', ()=>{
    const fns = createSyncFunctions(fakeHost());

    assert.equal(argBytesOf(fns.InitializeCriticalSection), 4);
    assert.equal(argBytesOf(fns.InitializeCriticalSectionAndSpinCount), 8);
    assert.equal(argBytesOf(fns.InterlockedIncrement), 4);
    assert.equal(argBytesOf(fns.InterlockedDecrement), 4);
    assert.equal(argBytesOf(fns.InterlockedExchange), 8);
    assert.equal(argBytesOf(fns.InterlockedExchangeAdd), 8);
    assert.equal(argBytesOf(fns.InterlockedCompareExchange), 12);
    assert.equal(argBytesOf(fns.WaitForMultipleObjects), 16);
    assert.equal(argBytesOf(fns.GetCurrentThread), 0);
});

// --- waiting on a child process ---

/**
 * A child as the kernel records it: running beside its parent, its exit the
 * manual-reset event the kernel sets when it ends.
 *
 * @param {ReturnType<typeof fakeHost>} host
 */
const childOf = host=>({ imagePath: 'C:\\App\\child.exe',
    exited: host.kernel.createEvent({ manualReset: true }) });

test('a wait on a set holding a child is a wait on its exit', ()=>{
    // The child runs beside its parent, so its exit is an ordinary signal:
    // the parent blocks on it like on any other object, until it is set.
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    const child = childOf(host);
    host.register(0x20, 'process', child);
    new DataView(host.bytes.buffer).setUint32(0x400, 0x20, true);

    assert.equal(fns.WaitForMultipleObjects.handler([1, 0x400, 0, INFINITE]), PARKED);
    assert.equal(host.kernel.state.blocked.length, 1, 'blocked like any other wait');

    child.exited.signalled = true;
    assert.equal(fns.WaitForMultipleObjects.handler([1, 0x400, 0, INFINITE]), WAIT_OBJECT_0);
    assert.equal(child.exited.signalled, true, 'an exit stays signalled for every waiter');
});

test('polling a set with a running child times out rather than blocking', ()=>{
    // A zero timeout is a question, not a wait: a program checking whether
    // its child has finished is told it has not, and goes on.
    for (const all of [0, 1])
    {
        const host = fakeHost();
        const fns = createSyncFunctions(host);
        host.register(0x10, 'event',
            host.kernel.createEvent({ signalled: true, manualReset: true }));
        host.register(0x20, 'process', childOf(host));
        const view = new DataView(host.bytes.buffer);
        view.setUint32(0x400, 0x20, true);
        view.setUint32(0x404, 0x10, true);

        assert.equal(fns.WaitForMultipleObjects.handler([2, 0x400, all, 0]),
            all ? WAIT_TIMEOUT : WAIT_OBJECT_0 + 1, `bWaitAll=${all}`);
        assert.equal(host.kernel.state.blocked.length, 0, 'and did not join a queue');
    }
});

test('a child that has exited satisfies a wait for all of a set with it', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    const child = childOf(host);
    child.exited.signalled = true;
    host.register(0x10, 'event', host.kernel.createEvent({ signalled: true }));
    host.register(0x20, 'process', child);
    const view = new DataView(host.bytes.buffer);
    view.setUint32(0x400, 0x10, true);
    view.setUint32(0x404, 0x20, true);

    assert.equal(fns.WaitForMultipleObjects.handler([2, 0x400, 1, 0]), WAIT_OBJECT_0);
});

test('an event the running child signals answers a wait for any before its exit', ()=>{
    // A launcher waits for its game's process or a named event the game sets
    // once it is running; the game, beside it, sets the event, and the
    // launcher goes on while the game runs.
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    const event = host.kernel.createEvent({ signalled: false, manualReset: false });
    host.register(0x20, 'process', childOf(host));
    host.register(0x10, 'event', event);
    const view = new DataView(host.bytes.buffer);
    view.setUint32(0x400, 0x20, true);
    view.setUint32(0x404, 0x10, true);

    event.signalled = true;
    assert.equal(fns.WaitForMultipleObjects.handler([2, 0x400, 0, INFINITE]), WAIT_OBJECT_0 + 1);
    assert.equal(event.signalled, false, 'and the wait took it, as an auto-reset event is taken');
});

test('a set with a pseudo-handle or a stale handle fails with ERROR_INVALID_HANDLE', ()=>{
    // Unlike WaitForSingleObject, no pseudo-handle is accepted in a set, the
    // running process and thread included, wherever in the set it stands.
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    host.register(0x10, 'event', host.kernel.createEvent({ signalled: true, manualReset: true }));
    const view = new DataView(host.bytes.buffer);
    for (const bad of [0xffffffff, 0xfffffffe, 0xfffffffd, 0xfffffffc, 0xdeadbee0])
    {
        view.setUint32(0x400, 0x10, true);
        view.setUint32(0x404, bad, true);
        host.errors.length = 0;
        assert.equal(fns.WaitForMultipleObjects.handler([2, 0x400, 0, 0]), WAIT_FAILED);
        assert.equal(fns.WaitForMultipleObjects.handler([2, 0x400, 1, 0]), WAIT_FAILED);
        assert.deepEqual(host.errors, [6, 6]);
    }
});

test('a set reads its handles without their two tag bits, and a standard stream is ready', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    host.register(0x10, 'event', host.kernel.createEvent({ signalled: false }));
    host.register(0x14, 'event', host.kernel.createEvent({ signalled: true, manualReset: true }));
    const view = new DataView(host.bytes.buffer);
    view.setUint32(0x400, 0x13, true);
    view.setUint32(0x404, 0x15, true);
    assert.equal(fns.WaitForMultipleObjects.handler([2, 0x400, 0, 0]), WAIT_OBJECT_0 + 1);

    for (const stream of [0xfffffff6, 0xfffffff5, 0xfffffff4, 1, 2, 3])
    {
        view.setUint32(0x400, stream, true);
        assert.equal(fns.WaitForMultipleObjects.handler([1, 0x400, 0, 0]), WAIT_OBJECT_0);
    }
});

test('a count of nothing or of too much is ERROR_INVALID_PARAMETER', ()=>{
    const host = fakeHost();
    const fns = createSyncFunctions(host);
    fns.WaitForMultipleObjects.handler([0, 0x400, 0, INFINITE]);
    fns.WaitForMultipleObjects.handler([65, 0x400, 0, INFINITE]);
    assert.deepEqual(host.errors, [87, 87]);
});

test('GetThreadContext fills the groups asked for, of the calling thread and another', ()=>{
    const host = /** @type {any} */ (fakeHost());
    host.guest.snapshot = ()=>assert.fail('local context read made a snapshot');
    host.registers = ()=>({ eax: 1, ecx: 2, edx: 3, ebx: 4, esp: 0x5000, ebp: 6, esi: 7, edi: 8,
        eip: 0x401000, eflags: 0x246 });
    const fns = createSyncFunctions(host);
    const other = host.threads.second;
    other.context = { reg32: Int32Array.of(10, 11, 12, 13, 0x6000, 15, 16, 17), eip: 0x402000,
        flags: 0x202 };
    host.register(0x20, 'thread', other);
    const at = 0x400;
    const view = new DataView(host.bytes.buffer);
    const CONTEXT_FULL = 0x10007;

    view.setUint32(at, CONTEXT_FULL, true);
    assert.equal(fns.GetThreadContext.handler([0xfffffffe, at]), 1, 'the calling thread');
    assert.deepEqual([view.getUint32(at + 0xb0, true), view.getUint32(at + 0xc4, true),
        view.getUint32(at + 0xb8, true)], [1, 0x5000, 0x401000]);
    assert.equal(view.getUint32(at, true), CONTEXT_FULL, 'the flags stay as given');

    view.setUint32(at, 0x10001, true);
    view.setUint32(at + 0xb0, 0xcccccccc, true);
    assert.equal(fns.GetThreadContext.handler([0x20, at]), 1, 'a switched-away thread');
    assert.equal(view.getUint32(at + 0xb8, true), 0x402000);
    assert.equal(view.getUint32(at + 0xc4, true), 0x6000);
    assert.equal(view.getUint32(at + 0xb0, true), 0xcccccccc, 'integer registers not asked for');

    assert.equal(fns.GetThreadContext.handler([0x99, at]), 0, 'no such thread');
});

test('the calling thread goes on with the groups a record names, each call with its answer',
    async()=>{
        const host = /** @type {any} */ (fakeHost());
        const own = { eax: 1, ecx: 2, edx: 3, ebx: 4, esp: 0x5000, ebp: 6, esi: 7, edi: 8,
            eip: 0x401000, eflags: 0x246 };
        host.registers = ()=>own;
        host.continueAt = (/** @type {any} */ registers, /** @type {any} */ { below })=>(
            { registers, below });
        const fns = createSyncFunctions(host);
        const goOn = /** @type {any} */ (fns.SetThreadContext).natives.NtContinue.handler;
        const at = 0x400;
        const view = new DataView(host.bytes.buffer);
        [[0xb0, 0x77], [0xa4, 0x99], [0xb4, 0x10], [0xb8, 0x402000], [0xc0, 0x202], [0xc4, 0x6000]]
            .forEach(([offset, value])=>view.setUint32(at + offset, value, true));
        /** @param {number} flags @param {() => any} call */
        const after = async(flags, call)=>{
            view.setUint32(at, flags, true);
            return await call();
        };
        const set = ()=>fns.SetThreadContext.handler([0xfffffffe, at]);
        assert.deepEqual(await after(0x10002, set), { below: 0x5000,
            registers: { ...own, edi: 0, esi: 0, ebx: 0x99, edx: 0, ecx: 0, eax: 1 } },
        'the integer group: where it stands, with SetThreadContext\'s answer');
        const control = { ebp: 0x10, eip: 0x402000, eflags: 0x202, esp: 0x6000 };
        assert.deepEqual(await after(0x10001, set),
            { below: 0x6000, registers: { ...own, ...control, eax: 1 } }, 'the control group');
        assert.deepEqual(await after(0x10001, ()=>fns.SetThreadContext.handler(
            [0xfffffffe, at, 0])), { below: 0x6000, registers: { ...own, ...control, eax: 0 } },
        'a status, where ntdll asks');
        assert.equal((await after(0x10003, ()=>goOn([at, 0]))).registers.eax, 0x77,
            'NtContinue: the record\'s own');
        assert.equal((await after(0x10001, ()=>goOn([at, 0]))).registers.eax, 1,
            'which stays where the record does not name it');
        assert.equal(goOn([0, 0]), 0xc0000005, 'no record');
    });

test('SetThreadContext puts its groups where the thread next runs: a stopped one from them,'
    + ' a waiting one after its wait', ()=>{
    const host = /** @type {any} */ (fakeHost());
    host.guest.snapshot = ()=>assert.fail('local context read made a snapshot');
    /** @type {any[]} */
    const scheduled = [];
    host.kernel.scheduleResume = (/** @type {any} */ thread, /** @type {any} */ where)=>{
        scheduled.push(where);
        thread.parkedReturn = where.eip;
        thread.resumeStack = where.esp ?? null;
        thread.resumeRegisters = where.registers;
    };
    const fns = createSyncFunctions(host);
    const other = host.threads.second;
    other.context = { reg32: Int32Array.of(10, 11, 12, 13, 0x6000, 15, 16, 17), eip: 0x402000,
        flags: 0x202 };
    host.register(0x20, 'thread', other);
    const at = 0x400;
    const view = new DataView(host.bytes.buffer);
    view.setUint32(at, 0x10003, true); // control and integer
    view.setUint32(at + 0xb8, 0x403000, true); // Eip
    view.setUint32(at + 0xc4, 0x5f00, true); // Esp
    view.setUint32(at + 0xa4, 0x1234, true); // Ebx
    assert.equal(fns.SetThreadContext.handler([0x20, at]), 1);
    assert.equal(scheduled[0].eip, 0x403000);
    assert.equal(scheduled[0].esp, 0x5f00);
    assert.equal(scheduled[0].registers.ebx, 0x1234);
    view.setUint32(at + 0xb8, 0, true);
    view.setUint32(at + 0xa4, 0, true);
    assert.equal(fns.GetThreadContext.handler([0x20, at]), 1);
    assert.deepEqual([view.getUint32(at + 0xb8, true), view.getUint32(at + 0xa4, true)],
        [0x403000, 0x1234], 'read back as it will run');

    // Waiting in a call: integer registers alone keep the wait's continuation.
    const waiting = { id: 0x108, parkedReturn: 0x404000, resumeStack: 0x5e00,
        context: { reg32: Int32Array.of(0, 0, 0, 0, 0x5d00, 0, 0, 0), eip: 0x7ff00000 } };
    host.register(0x24, 'thread', waiting);
    view.setUint32(at, 0x10002, true);
    view.setUint32(at + 0xa4, 0x55, true);
    assert.equal(fns.SetThreadContext.handler([0x24, at]), 1);
    assert.equal(scheduled.length, 1, 'no new continuation');
    assert.equal(waiting.parkedReturn, 0x404000);
    assert.equal(/** @type {any} */ (waiting).resumeRegisters.ebx, 0x55);
});

test("a stopped thread's x87 and SSE state is read into its CONTEXT and put back from it",
    ()=>{
        // A .NET runtime suspends a thread for a collection, takes its context
        // whole, and puts it back once the collection is over - the
        // floating-point groups too, which it restores itself. Read as
        // nothing, the record put back whatever it held before.
        const host = /** @type {any} */ (fakeHost());
        host.guest.snapshot = ()=>assert.fail('local context read made a snapshot');
        host.kernel.scheduleResume = ()=>{};
        host.float = { images: floatImages, restore: restoreFloatImages };
        const fns = createSyncFunctions(host);
        const layout = { x87: 64, x87Top: 192, x87Empty: 193, x87Control: 194, x87Status: 196,
            x87Exact: 198, xmm: 208, mxcsr: 336 };
        const block = new Uint8Array(512);
        const state = new DataView(block.buffer);
        block[layout.x87Top] = 7;
        block[layout.x87Empty] = 0x7f;
        state.setUint16(layout.x87Control, 0x27f, true);
        state.setFloat64(layout.x87 + 7 * 16, 1.5, true);
        block.fill(0xab, layout.xmm, layout.xmm + 16);
        state.setUint32(layout.mxcsr, 0x9fc0, true);
        const other = host.threads.second;
        other.context = { reg32: Int32Array.of(0, 0, 0, 0, 0x6000, 0, 0, 0), eip: 0x402000,
            flags: 0x202, block, layout };
        host.register(0x20, 'thread', other);
        const at = 0x400;
        const view = new DataView(host.bytes.buffer);
        host.bytes.fill(0xcc, at, at + 0x2cc);
        const CONTEXT_FLOATING_POINT = 0x10008;
        const CONTEXT_EXTENDED_REGISTERS = 0x10020;
        view.setUint32(at, CONTEXT_FLOATING_POINT | CONTEXT_EXTENDED_REGISTERS, true);
        assert.equal(fns.GetThreadContext.handler([0x20, at]), 1);
        // 1.5 is 0x3fff c000000000000000, ST(0) the register at the top.
        /** The high mantissa word and the exponent of the value at `offset`. @param {number} offset */
        const highOf = offset=>[view.getUint32(at + offset + 4, true),
            view.getUint16(at + offset + 8, true)];
        assert.deepEqual(highOf(0xcc + 32),
            [0xc0000000, 0x3fff], "FXSAVE's ST(0)");
        assert.equal(view.getUint16(at + 0xcc + 2, true) >>> 11 & 7, 7, 'its TOP');
        assert.equal(view.getUint32(at + 0xcc + 24, true), 0x9fc0, 'MXCSR');
        assert.equal(host.bytes[at + 0xcc + 160], 0xab, 'XMM0');
        assert.deepEqual(highOf(0x1c + 28),
            [0xc0000000, 0x3fff], "FLOATING_SAVE_AREA's ST(0)");
        assert.equal(view.getUint32(at + 0x1c + 8, true) & 0xffff, 0x3fff,
            'the tag word: R7 valid, the rest empty');

        // A collector's stub ran with other values; the record puts them back.
        block.fill(0, layout.x87, layout.mxcsr + 4);
        block[layout.x87Top] = 0;
        block[layout.x87Empty] = 0xff;
        view.setUint32(at, 0x10000 | 0x20, true);
        assert.equal(fns.SetThreadContext.handler([0x20, at]), 1);
        assert.equal(state.getFloat64(layout.x87 + 7 * 16, true), 1.5);
        assert.deepEqual([block[layout.x87Top], block[layout.x87Empty]], [7, 0x7f]);
        assert.equal(state.getUint32(layout.mxcsr, true), 0x9fc0);
        assert.equal(block[layout.xmm], 0xab);
    });

test('GetThreadContext of a thread still running on another executor answers once it has'
    + ' stopped, with where it stopped', async()=>{
    const host = /** @type {any} */ (fakeHost());
    const fns = createSyncFunctions(host);
    const other = host.threads.second;
    other.context = { reg32: Int32Array.of(0, 0, 0, 0, 0x6000, 0, 0, 0), eip: 0x402000, flags: 0 };
    host.register(0x20, 'thread', other);
    // Not brought back at once (the caller answers another executor's call): the
    // thread goes on running, and stops later at its slice's end.
    /** @type {() => void} */
    let stop = ()=>{};
    host.kernel.settleThread = ()=>false;
    host.kernel.settledThread = ()=>new Promise(resolve=>{
        stop = ()=>resolve(undefined);
    });
    const at = 0x400;
    const view = new DataView(host.bytes.buffer);
    view.setUint32(at, 0x10001, true);
    view.setUint32(at + 0xc4, 0xcccccccc, true);
    const answer = fns.GetThreadContext.handler([0x20, at]);
    assert.ok(answer instanceof Promise, 'the caller waits for the stop');
    assert.equal(view.getUint32(at + 0xc4, true), 0xcccccccc, 'nothing written while it runs');
    // Where it stopped, not where it was last placed.
    other.context = { reg32: Int32Array.of(0, 0, 0, 0, 0x5f00, 0, 0, 0), eip: 0x403000, flags: 0 };
    stop();
    assert.equal(await answer, 1);
    assert.deepEqual([view.getUint32(at + 0xb8, true), view.getUint32(at + 0xc4, true)],
        [0x403000, 0x5f00]);
});

test('the debug registers a thread is given are the ones it reads back, its own included', ()=>{
    // Dr0-Dr3, Dr6 and Dr7 after ContextFlags; the values kept, an enabled
    // breakpoint said because nothing raises it.
    const host = /** @type {any} */ (fakeHost());
    const said = /** @type {string[]} */ ([]);
    host.divergence = (/** @type {string} */ api, /** @type {string} */ detail)=>
        said.push(`${api}: ${detail}`);
    const fns = createSyncFunctions(host);
    host.register(0x20, 'thread', host.threads.second);
    const at = 0x400;
    const view = new DataView(host.bytes.buffer);
    const CONTEXT_DEBUG_REGISTERS = 0x10010;
    const given = [0x42424240, 0, 0x126bb070, 0x0badbad0, 0, 0xffff0115];
    /** @param {number[]} values */
    const lay = values=>{
        view.setUint32(at, CONTEXT_DEBUG_REGISTERS, true);
        values.forEach((value, index)=>view.setUint32(at + 4 + index * 4, value, true));
    };
    const read = ()=>given.map((_, index)=>view.getUint32(at + 4 + index * 4, true));
    for (const handle of [0x20, 0xfffffffe])
    {
        lay(given);
        assert.equal(fns.SetThreadContext.handler([handle, at]), 1);
        lay(given.map(()=>0xcccccccc));
        assert.equal(fns.GetThreadContext.handler([handle, at]), 1);
        assert.deepEqual(read(), given, `thread ${handle.toString(16)}`);
    }
    assert.deepEqual(said, ['SetThreadContext: hardware breakpoints are kept and not raised',
        'SetThreadContext: hardware breakpoints are kept and not raised']);

    // A thread never given any reads them clear.
    host.register(0x24, 'thread', { ...host.threads.second, debugRegisters: undefined });
    lay(given.map(()=>0xcccccccc));
    assert.equal(fns.GetThreadContext.handler([0x24, at]), 1);
    assert.deepEqual(read(), [0, 0, 0, 0, 0, 0]);

    // Cleared again, nothing is said.
    said.length = 0;
    lay([0, 0, 0, 0, 0, 0]);
    assert.equal(fns.SetThreadContext.handler([0x20, at]), 1);
    assert.deepEqual(said, []);
});

test('a 64-bit record\'s debug registers are quadwords, set beside other groups too', async()=>{
    const host = /** @type {any} */ (fakeHost(0, 8));
    host.pointerSize = 8;
    host.longRegisters = ()=>({ gpr: new Array(16).fill(0n), xmm: new Uint8Array(256),
        mxcsr: 0x1f80, eflags: 0x202, rip: 0x401000 });
    host.continueAt = (/** @type {any} */ registers)=>registers;
    const fns = createSyncFunctions(host);
    const at = 0x400;
    const view = new DataView(host.bytes.buffer);
    view.setUint32(at + 0x30, 0x100012, true);
    view.setBigUint64(at + 0x48, 0x1_00001000n, true);
    view.setBigUint64(at + 0x90, 0x5_00000005n, true);
    const { long, eip } = await fns.SetThreadContext.handler([0xfffffffe, at]);
    assert.deepEqual([long.gpr[3], long.gpr[0], eip], [0x5_00000005n, 1n, 0x401000]);
    view.setUint32(at + 0x30, 0x100010, true);
    view.setBigUint64(at + 0x48, 0n, true);
    assert.equal(fns.GetThreadContext.handler([0xfffffffe, at]), 1);
    assert.equal(view.getBigUint64(at + 0x48, true), 0x1_00001000n);
});

test('GetThreadSelectorEntry describes the flat selectors and the thread block behind FS', ()=>{
    const host = /** @type {any} */ (fakeHost());
    const fns = createSyncFunctions(host);
    const self = host.currentThread();
    self.tebAddress = 0x7ffd0000;
    const at = 0x400;
    assert.equal(fns.GetThreadSelectorEntry.handler([0xfffffffe, 0x3b, at]), 1);
    const bytes = host.bytes.subarray(at, at + 8);
    const base = (bytes[7] << 24 | bytes[4] << 16 | bytes[2] | bytes[3] << 8) >>> 0;
    assert.equal(base, 0x7ffd0000, 'FS is the thread block');
    assert.equal(bytes[0] | bytes[1] << 8, 0xfff);
    assert.equal(bytes[5] & 0x1f, 0x13);
    assert.equal(fns.GetThreadSelectorEntry.handler([0xfffffffe, 0x1b, at]), 1);
    assert.equal(bytes[6] & 0xc0, 0xc0, 'flat code: 32-bit and page granular');
    assert.equal(fns.GetThreadSelectorEntry.handler([0xfffffffe, 3, at]), 1, 'the null one');
    assert.equal(fns.GetThreadSelectorEntry.handler([0xfffffffe, 0x123, at]), 0);
    assert.equal(fns.GetThreadSelectorEntry.handler([0xfffffffe, 0xdeadbeef, at]), 0);
});

test('ReinitializeCriticalSection makes a section new again, as InitializeCriticalSection does',
    ()=>{
        const host = fakeHost();
        const fns = /** @type {any} */ (createSyncFunctions(host));
        assert.equal(argBytesOf(fns.ReinitializeCriticalSection), 4);
        host.bytes.fill(0x55, 0x100, 0x118);
        fns.ReinitializeCriticalSection.handler([0x100]);
        const reinitialised = host.bytes.slice(0x100, 0x118);
        host.bytes.fill(0x55, 0x100, 0x118);
        fns.InitializeCriticalSection.handler([0x100]);
        assert.deepEqual(reinitialised, host.bytes.slice(0x100, 0x118));
        assert.equal(host.readI32(0x104), -1, 'LockCount: free');
    });

test('GetSystemTimes: the processors\' time since boot, user what this process ran, idle the'
    + ' rest, kernel including idle', ()=>{
    const host = fakeHost();
    /** @type {any} */ (host.kernel).processCpuMs = ()=>250;
    /** @type {any} */ (host.kernel).clock.virtualTime = ()=>1000;
    const fns = createSyncFunctions(host);
    const read64 = (/** @type {number} */ at)=>new DataView(host.bytes.buffer).getBigUint64(at, true);
    assert.equal(fns.GetSystemTimes.handler([0x300, 0x308, 0x310]), 1);
    const [idle, kernelTime, user] = [read64(0x300), read64(0x308), read64(0x310)];
    assert.equal(user, 2500000n);
    assert.equal(idle, kernelTime);
    assert.equal((idle + user) % 10000000n, 0n, 'whole seconds of whole processors');
    assert.ok(idle + user >= 10000000n);
    assert.equal(fns.GetSystemTimes.handler([0, 0, 0]), 1, 'every pointer may be null');
});

test('GetSystemTimes: neither share of the processors\' time ever goes back, and they add up to the'
    + ' clock\'s', ()=>{
    const host = fakeHost();
    let [now, busy] = [1000, 0];
    /** @type {any} */ (host.kernel).processCpuMs = ()=>busy;
    /** @type {any} */ (host.kernel).clock.virtualTime = ()=>now;
    const fns = createSyncFunctions(host);
    const view = new DataView(host.bytes.buffer);
    const read = ()=>{
        fns.GetSystemTimes.handler([0x300, 0x308, 0x310]);
        return [0x300, 0x308, 0x310].map(at=>Number(view.getBigUint64(at, true)) / 10000);
    };
    const [idle, , user] = read();
    const processors = (idle + user) / now;
    let last = [idle, idle, user];
    // The clock's milliseconds and the threads', which run ahead of it: inside a slice, as
    // another executor's is booked, over a stall the clock is not credited with whole.
    for (const [clock, run] of [[0, 3], [0, 5], [10, 0], [2, 400], [0, 1], [500, 0], [1, 1]])
    {
        now += clock;
        busy += run;
        const times = read();
        times.forEach((ms, at)=>assert.ok(ms >= last[at], `${last} then ${times}`));
        assert.equal(times[0] + times[2], now * processors);
        assert.equal(times[1], times[0], 'kernel time has the idle time in it');
        last = times;
    }
    assert.equal(last[2], busy, 'the clock come up to them, every one of theirs is in it');
});


test('64-bit local contexts read in place and keep only the state needed on resume', ()=>{
    const host = /** @type {any} */ (fakeHost(0, 8));
    host.pointerSize = 8;
    const retain = host.guest.snapshot;
    host.guest.view = ()=>assert.fail('assembled a local context');
    host.guest.contiguous = ()=>null;
    host.guest.snapshot = (/** @type {number} */ from, /** @type {number} */ size,
        /** @type {Uint8Array} */ into)=>
    {
        assert.equal(from, 0x400 + 0x1a0);
        assert.equal(size, 256, 'only the XMM image lives until resume');
        assert.equal(into, host.threads.second.resumeRegisters.long.xmm);
        return retain(from, size, into);
    };
    const other = host.threads.second;
    const block = new Uint8Array(512);
    const layout = { regs: 0, eflags: 128, xmm: 144, mxcsr: 400 };
    other.context = { block, layout, reg32: new Int32Array(8), eip: 0x401000 };
    other.context.reg32[4] = 0x5100;
    block[layout.xmm] = 0x42;
    host.register(0x20, 'thread', other);
    host.kernel.scheduleResume = (/** @type {any} */ thread, /** @type {any} */ where)=>{
        thread.parkedReturn = where.eip;
        thread.resumeStack = where.esp ?? null;
        thread.resumeRegisters = where.registers;
    };
    const fns = createSyncFunctions(host);
    const at = 0x400;
    const view = new DataView(host.bytes.buffer, at);
    view.setUint32(0x30, 0x100009, true);
    assert.equal(fns.GetThreadContext.handler([0x20, at]), 1);
    assert.equal(view.getBigUint64(0x98, true), 0x5100n);
    assert.equal(view.getUint8(0x1a0), 0x42);
    view.setUint32(0x30, 0x100002, true);
    view.setBigUint64(0x78, 0x1122334455667788n, true);
    assert.equal(fns.SetThreadContext.handler([0x20, at]), 1);
    block[layout.xmm] = 0;
    view.setUint32(0x30, 0x10000a, true);
    view.setBigUint64(0x78, 0n, true);
    view.setUint8(0x1a0, 0);
    assert.equal(fns.GetThreadContext.handler([0x20, at]), 1);
    assert.equal(view.getBigUint64(0x78, true), 0x1122334455667788n);
    assert.equal(view.getUint8(0x1a0), 0x42);
    view.setUint32(0x30, 0x100008, true);
    view.setUint8(0x1a0, 0x67);
    assert.equal(fns.SetThreadContext.handler([0x20, at]), 1);
    view.setUint8(0x1a0, 0);
    assert.equal(fns.GetThreadContext.handler([0x20, at]), 1);
    assert.equal(view.getUint8(0x1a0), 0x67);
});

test('a stopped exception uses requested groups without overwriting the saved flags', ()=>{
    const host = /** @type {any} */ (fakeHost());
    const other = host.threads.second;
    other.debugStop = 0x800;
    host.register(0x20, 'thread', other);
    const fns = createSyncFunctions(host);
    const view = new DataView(host.bytes.buffer);
    const at = 0x400;
    view.setUint32(at, 0x10002, true);
    view.setUint32(at + 0xb8, 0x1234, true);
    view.setUint32(other.debugStop, 0x10001, true);
    view.setUint32(other.debugStop + 0xb0, 0x5678, true);
    assert.equal(fns.GetThreadContext.handler([0x20, at]), 1);
    assert.equal(view.getUint32(at + 0xb0, true), 0x5678);
    assert.equal(view.getUint32(at + 0xb8, true), 0x1234);
    assert.equal(view.getUint32(other.debugStop, true), 0x10001);
});

test('the input wait appends a kernel event without touching the guest handle array', ()=>{
    for (const width of /** @type {const} */ ([4, 8]))
    {
        const base = width === 8 ? 0x140000000 : 0;
        const host = fakeHost(base, width);
        const fns = createSyncFunctions({ ...host, pointerSize: width });
        const input = host.kernel.createEvent({ signalled: true });
        const first = host.kernel.createEvent({ signalled: false });
        const second = host.kernel.createEvent({ signalled: false });
        host.register(0x10, 'event', first);
        host.register(0x14, 'event', second);
        const at = host.bytes.length - 2 * width;
        const view = new DataView(host.bytes.buffer);
        view.setUint32(at, 0x10, true);
        view.setUint32(at + width, 0x14, true);
        const args = [2, base + at, INFINITE];
        assert.equal(fns[WAIT_WITH_INPUT](args, input), WAIT_OBJECT_0 + 2);
        assert.equal(input.signalled, false);
        second.signalled = input.signalled = true;
        assert.equal(fns[WAIT_WITH_INPUT](args, input), WAIT_OBJECT_0 + 1);
        assert.equal(input.signalled, true);
        assert.equal(view.getUint32(at, true), 0x10);
        assert.equal(view.getUint32(at + width, true), 0x14);
        assert.equal(fns[WAIT_WITH_INPUT]([64, base + at, 0], input), WAIT_FAILED);
    }
});

test('x64 control addresses survive a wait, a partial edit and a new continuation', ()=>{
    const host = /** @type {any} */ (fakeHost(0, 8));
    host.pointerSize = 8;
    const other = host.threads.second;
    const layout = { regs: 0, eflags: 128, xmm: 144, mxcsr: 400 };
    const block = new Uint8Array(512);
    other.context = { block, layout, reg32: new Int32Array(8), eip: 0x1_00401000 };
    other.context.reg32[4] = 0x5100;
    new DataView(block.buffer).setUint32(4 * 8 + 4, 2, true);
    host.register(0x20, 'thread', other);
    host.kernel.scheduleResume = (/** @type {any} */ thread, /** @type {any} */ where)=>{
        thread.parkedReturn = where.eip;
        thread.resumeStack = where.esp;
        thread.resumeRegisters = where.registers;
    };
    const fns = createSyncFunctions(host);
    const at = 0x400;
    const view = new DataView(host.bytes.buffer, at);
    const control = ()=>{
        view.setUint32(0x30, 0x100001, true);
        view.setBigUint64(0x98, 0n, true);
        view.setBigUint64(0xf8, 0n, true);
        assert.equal(fns.GetThreadContext.handler([0x20, at]), 1);
        return [view.getBigUint64(0x98, true), view.getBigUint64(0xf8, true)];
    };
    assert.deepEqual(control(), [0x2_00005100n, 0x1_00401000n]);
    other.parkedReturn = 0x3_00402000;
    other.resumeStack = 0x4_00006000;
    assert.deepEqual(control(), [0x4_00006000n, 0x3_00402000n]);
    view.setUint32(0x30, 0x100002, true);
    assert.equal(fns.SetThreadContext.handler([0x20, at]), 1);
    assert.deepEqual(control(), [0x4_00006000n, 0x3_00402000n]);
    view.setBigUint64(0x98, 0x5_00007000n, true);
    view.setBigUint64(0xf8, 0x6_00403000n, true);
    assert.equal(fns.SetThreadContext.handler([0x20, at]), 1);
    assert.equal(other.resumeStack, 0x5_00007000);
    assert.deepEqual(control(), [0x5_00007000n, 0x6_00403000n]);
});

test('a 32-bit thread in a wait stands where its call returns to, not in our stub', ()=>{
    // The stub's address, put back by a program that restores the context it read, sent the
    // thread to the place our own waits park at, for good.
    const host = /** @type {any} */ (fakeHost());
    const other = host.threads.second;
    other.context = { ...other.context, reg32: new Int32Array(8), eip: 0x10051a };
    other.context.reg32[4] = 0x5000;
    other.parkedReturn = 0x401551;
    other.resumeStack = 0x500c;
    host.register(0x20, 'thread', other);
    const fns = createSyncFunctions(host);
    const view = new DataView(host.bytes.buffer);
    const at = 0x400;
    view.setUint32(at, 0x10001, true);
    assert.equal(fns.GetThreadContext.handler([0x20, at]), 1);
    assert.deepEqual([view.getUint32(at + 0xb8, true), view.getUint32(at + 0xc4, true)],
        [0x401551, 0x500c]);
});

test('a context read and put back in a call keeps the call\'s answer, one way or another', ()=>{
    // In a wait, and in a call the host has yet to answer: EAX in the record is what the
    // thread held as it called, and the call has not said its own yet.
    const host = /** @type {any} */ (fakeHost());
    /** @type {any[]} */
    const scheduled = [];
    /** @type {any[]} */
    const sent = [];
    host.kernel.scheduleResume = (/** @type {any} */ _thread, /** @type {any} */ where)=>
        scheduled.push(where);
    const context = { reg32: Int32Array.of(0x51, 0, 0, 0x77, 0x5d00, 0, 0, 0), eip: 0x10051a,
        flags: 0x202 };
    const waiting = { id: 1, parkedReturn: 0x404000, resumeStack: 0x5e00, waitResult: 0xc0,
        context };
    const calling = { id: 2, context };
    host.goesOnAt = (/** @type {any} */ thread)=>(thread === calling
        ? { eip: 0x405000, esp: 0x5e10, registers: null } : null);
    host.sendOn = (/** @type {any} */ thread, /** @type {any} */ where)=>sent.push([thread, where]);
    host.register(0x20, 'thread', waiting);
    host.register(0x24, 'thread', calling);
    const fns = createSyncFunctions(host);
    const view = new DataView(host.bytes.buffer);
    const at = 0x400;
    for (const handle of [0x20, 0x24])
    {
        view.setUint32(at, 0x10003, true);
        assert.equal(fns.GetThreadContext.handler([handle, at]), 1);
        assert.equal(fns.SetThreadContext.handler([handle, at]), 1);
    }
    assert.equal(scheduled.length, 1, 'the thread in the host\'s call is not moved');
    assert.deepEqual([scheduled[0].eip, scheduled[0].esp, scheduled[0].returnValue],
        [0x404000, 0x5e00, 0xc0]);
    assert.equal(sent[0][0], calling);
    assert.deepEqual([sent[0][1].eip, sent[0][1].esp], [0x405000, 0x5e10]);
    for (const { registers } of [scheduled[0], sent[0][1]])
    {
        assert.equal(registers.ebx, 0x77);
        assert.equal(registers.eax, undefined, 'the answer is the call\'s');
    }
});

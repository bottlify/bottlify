/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The kernel's objects with their words in a program's memory and the ring of what is posted
 * (`cpu/internal/posts.js`), as a process of two executors has them, and a call of a thread on
 * another executor: the guest's own code's, else the table's in Rust, else the host's.
 */

import { placeWords, wordsAt } from '../../system/placed-words.js';
import { testRun } from '../../system/byte-run.fixture.js';
import { Word } from '../cpu/internal/executor-channel.js';
import { POST_WORDS, openPosts } from '../cpu/internal/posts.js';
import { PLACE, schedKernelOf } from './internal/sched-kernel.js';
import { SyncKind, WaitResult, createSyncObjects } from './internal/sync.js';
import { createSyncWords, pinWords } from './internal/sync-words.js';

const [HANDLES, EVENTS, MUTEXES, SEMAPHORES] = [0x1000, 0x12000, 0x12100, 0x12200];
const TEB = 0x13000;
/** Where a set of handles is written for its wait. */
const SET = 0x13800;
const TAGS = { [SyncKind.EVENT]: 1, [SyncKind.MUTEX]: 2, [SyncKind.SEMAPHORE]: 3 };
const RAM = 0x14000;
const SLOTS = 16;
/** What a call answers that is the host's to answer. */
export const HOST = Symbol('the host\'s');
export const TIMEOUT = WaitResult.TIMEOUT;
const MOST = 3;
/** The traps of the calls an executor may answer. @type {Record<string, number>} */
const TRAPS = { release: 1, set: 2, unlock: 3, wait: 4, waitSet: 5 };
/** What the table says of a wait its thread is to sleep through (`calls.rs`). */
const ASLEEP = 2;

/** The objects, over `words` or none, and their threads' wakes as they come. */
export function kernel(/** @type {any} */ words = null){
    /** @type {any[]} */
    const wakes = [];
    /** @type {(thread: any) => void} */
    let stop = ()=>{};
    const threads = [0, 1, 2].map(id=>({ id: id * 4 + 4, name: `t${id}`, state: 'ready',
        waitResult: /** @type {number | null} */ (null), timed: false, suspendCount: 0 }));
    const sync = createSyncObjects({ words, run: testRun, scheduler: {
        block: (/** @type {any} */ thread, /** @type {any} */ _, /** @type {any} */ timed)=>{
            thread.state = 'blocked';
            thread.timed = timed !== undefined;
        },
        wake: (/** @type {any} */ thread)=>{
            thread.state = 'ready';
            wakes.push([thread.name, thread.waitResult]);
            return true;
        },
        onTimeout: (/** @type {(thread: any) => void} */ given)=>{
            stop = given;
        } } });
    const objects = [sync.createEvent({ name: 'auto' }), sync.createEvent({ name: 'other' }),
        sync.createEvent({ name: 'manual', manualReset: true }),
        sync.createSemaphore({ name: 'semaphore', initial: 1, maximum: MOST }),
        sync.createSemaphore({ name: 'empty', initial: 0, maximum: MOST }),
        sync.createMutex({ name: 'mutex' })];
    /** What a call answers of the host. @type {Record<string, (thread: any, call: any) => any>} */
    const answers = {
        set: (_, { which })=>(sync.setEvent(objects[which]), 1),
        reset: (_, { which })=>(sync.resetEvent(objects[which]), 1),
        release: (_, { which, n })=>{
            const object = /** @type {any} */ (objects[which]);
            return object.count + n > object.maximum ? 0 : (sync.releaseSemaphore(object, n), 1);
        },
        unlock: (thread, { which })=>(sync.releaseMutex(objects[which], thread) ? 1 : 0),
        poll: (thread, { which })=>sync.poll(objects[which], thread) ?? TIMEOUT,
        wait: (thread, { which, timed })=>sync.wait(objects[which], thread,
            timed ? { deadline: 0 } : undefined) ?? 'blocked',
        waitSet: (thread, { set, all, timed })=>sync[all ? 'waitAll' : 'waitAny'](
            set.map((/** @type {number} */ which)=>objects[which]), thread,
            timed ? { deadline: 0 } : undefined) ?? 'blocked',
        runsOut: thread=>{
            stop(thread);
            thread.state = 'ready';
            return thread.waitResult ?? TIMEOUT;
        },
    };
    return { threads, objects, wakes, answers, sync };
}

/** @typedef {{ memory: any, ram: number, ring: number, seat: number, record: number }} Places */

/**
 * The calls of a thread on another executor, which may be another thread of the machine.
 * @param {Places} places  the run's memory, and where in it things lie, by byte
 * @param {any} guestCode  the calls as the guest's own code has them (`sync-guest.js`)
 */
export function executorOver({ memory: run, ram, ring, seat, record }, guestCode){
    const wordsOf = (/** @type {number} */ at, /** @type {number} */ count)=>
        /** @type {any} */ (wordsAt({ memory: run, at, count }));
    const words = new Uint32Array(wordsOf(ram, RAM / 4).buffer, ram, RAM / 4);
    const u32 = (/** @type {number} */ at)=>Number(Atomics.load(words, at >>> 2));
    const setU32 = (/** @type {number} */ at, /** @type {number} */ value)=>
        void Atomics.store(words, at >>> 2, value);
    const compareExchange = (/** @type {number} */ at, /** @type {number} */ was,
        /** @type {number} */ value)=>Number(Atomics.compareExchange(words, at >>> 2, was, value));
    const call = wordsOf(record, Word.ASLEEP);
    const own = wordsOf(seat, PLACE.WORDS);
    const { answers } = schedKernelOf(run);
    guestCode.HANDLE_WORDS[0] = HANDLES;
    /** Whether a call the guest's own code left to the host is answered by the table.
     * @param {any} thread @param {any} what */
    const byTable = (thread, { op, which, n })=>{
        own[PLACE.ID] = thread.id;
        call[Word.THREAD] = seat / 4;
        call[Word.TRAP] = TRAPS[op] ?? 0;
        call[Word.ARGUMENTS] = which * 4 + 4;
        call[Word.ARGUMENTS + 2] = n;
        return TRAPS[op] < TRAPS.wait && answers(ring / 4, record / 4 + Word.THREAD) === 1;
    };
    /** What the guest's own code answers, or `HOST`. @param {any} thread @param {any} call */
    const inGuest = (thread, { op, which, n, set, all, timed })=>{
        const guest = /** @type {any} */ ({ u32, setU32,
            compareExchange, host: ()=>HOST, tscLow: ()=>0,
            pointerBytes: 4, teb: ()=>TEB, ptr: u32 });
        words[TEB + 0x24 >>> 2] = thread.id;
        const handle = which * 4 + 4;
        switch (op)
        {
            case 'set': return guestCode.SetEvent(guest, handle);
            case 'reset': return guestCode.ResetEvent(guest, handle);
            case 'release': return guestCode.ReleaseSemaphore(guest, handle, n, 0);
            case 'unlock': return guestCode.ReleaseMutex(guest, handle);
            case 'poll': return guestCode.WaitForSingleObject(guest, handle, 0);
            case 'wait': return guestCode.WaitForSingleObject(guest, handle, 0xffffffff);
            case 'waitSet': {
                set.forEach((/** @type {number} */ one, /** @type {number} */ at)=>{
                    words[(SET >>> 2) + at] = one * 4 + 4;
                });
                /** @type {any} */
                const answer = guestCode.WaitForMultipleObjects(guest, set.length, SET,
                    all ? 1 : 0, timed ? 1000 : 0xffffffff);
                // As `sync.js` answers: of one handle alone it is a wait for all as well.
                return answer === HOST ? HOST : all ? answer : { index: answer, result: 0 };
            }
            default: return HOST;
        }
    };
    return { words, memory: { readU32: u32, writeU32: setU32, compareExchangeU32: compareExchange },
        byTable, inGuest };
}

/** @param {any} guestCode  the calls as the guest's own code has them (`sync-guest.js`)
 * @param {() => void} [step]  before each time the host reads or changes an object's word */
export function postedKernel(guestCode, step = ()=>{}){
    const ram = placeWords(testRun, RAM / 4, 'ram');
    const placed = placeWords(testRun, POST_WORDS, 'posts');
    const seat = placeWords(testRun, PLACE.WORDS, 'seat');
    const record = placeWords(testRun, Word.ASLEEP, 'record');
    wordsAt(ram).fill(0);
    wordsAt(record).fill(0);
    /** @type {Places} */
    const places = { memory: testRun.memory, ram: ram.at, ring: placed.at, seat: seat.at,
        record: record.at };
    const { words, memory, byTable, inGuest } = executorOver(places, guestCode);
    /** @type {<T extends (...given: any[]) => any>(work: T) => T} */
    const stepped = work=>/** @type {any} */ ((/** @type {any[]} */ ...given)=>{
        step();
        return work(...given);
    });
    const posts = openPosts(placed);
    /** @type {any} */
    let made = null;
    const table = createSyncWords({ readU32: stepped(memory.readU32),
        writeU32: stepped(memory.writeU32),
        compareExchangeU32: stepped(memory.compareExchangeU32) },
    id=>made.threads.find((/** @type {any} */ one)=>one.id === id) ?? null, undefined, ()=>posts);
    made = kernel(table);
    // As the kernel's `placeTables` has them.
    const { tables, at: pinnedAt } = pinWords(testRun, { pin: (kind, where)=>table.pin(kind,
        { ...where, read: stepped(where.read) }) }, { at: (ram.at + HANDLES) / 4, count: SLOTS }, [
        { from: EVENTS, at: (ram.at + EVENTS) / 4, count: (SEMAPHORES - EVENTS) / 4 + SLOTS * 2,
            kinds: [[SyncKind.EVENT, SLOTS], [SyncKind.SEMAPHORE, SLOTS]] },
        { from: MUTEXES, at: (ram.at + MUTEXES) / 4, count: SLOTS,
            kinds: [[SyncKind.MUTEX, SLOTS]] }], made.sync.queues());
    table.attach(SyncKind.EVENT, EVENTS, SLOTS);
    table.attach(SyncKind.MUTEX, MUTEXES, SLOTS);
    table.attach(SyncKind.SEMAPHORE, SEMAPHORES, SLOTS);
    made.objects.forEach((/** @type {any} */ object, /** @type {number} */ which)=>{
        words[(HANDLES >>> 2) + which + 1] = object.word + TAGS[object.kind];
    });
    /** What is done of what is posted, by the ring. */
    const taker = (/** @type {number} */ ring)=>{
        const did = made.sync.takePosts(ring, tables);
        table.settle();
        return did;
    };
    posts.takenBy(taker, tables);
    posts.serves(TRAPS.release, 'semaphore', HANDLES, memory.writeU32);
    posts.serves(TRAPS.set, 'event', HANDLES, memory.writeU32);
    posts.serves(TRAPS.unlock, 'mutex', HANDLES, memory.writeU32);
    posts.serves(TRAPS.wait, 'wait', HANDLES, memory.writeU32);
    posts.serves(TRAPS.waitSet, 'waitSet', HANDLES, memory.writeU32);
    /** The row each sleeps by, on an executor of its own. @type {Map<any, any>} */
    const sleepers = new Map();
    const rust = schedKernelOf(testRun.memory);
    /** Whether a wait is slept through by its own thread, told of in `thread.state` and, as it is
     * handed something, in `wakes` as any is. @param {any} thread @param {any} call */
    const falls = (thread, { op, which, set, all, timed })=>{
        thread.seat ??= { place: seat.at / 4 };
        const sleeper = sleepers.get(thread) ?? made.sync.sleeper(thread, ()=>{
            const handed = rust.sleep_ends(placed.at / 4, sleepers.get(thread).place);
            thread.state = 'ready';
            thread.asleep = false;
            made.wakes.push([thread.name, handed - 1]);
        });
        sleepers.set(thread, sleeper);
        const own = wordsAt(record);
        const ms = timed ? 1000 : -1;
        own[Word.TRAP] = TRAPS[op];
        own[Word.SLEEPER] = sleeper.place;
        own.set(op === 'wait' ? [which * 4 + 4, 0, ms, 0] : [set.length, 0, 0, 0, all ? 1 : 0, 0,
            ms, 0], Word.ARGUMENTS);
        set.forEach((/** @type {number} */ one, /** @type {number} */ at)=>{
            own[Word.SET + at] = one * 4 + 4;
        });
        if (rust.answers(placed.at / 4, record.at / 4 + Word.THREAD) !== ASLEEP)
        {
            return false;
        }
        thread.state = 'blocked';
        thread.timed = timed;
        thread.asleep = true;
        return true;
    };
    /** Its time is over there. @param {any} thread */
    const wakesByTime = thread=>{
        const handed = rust.sleep_ends(placed.at / 4, sleepers.get(thread).place);
        thread.state = 'ready';
        thread.asleep = false;
        return handed === 0 ? TIMEOUT : handed - 1;
    };
    return { ...made, falls, wakesByTime, places, posts, table, taker, tables, byTable, inGuest,
        close(){
            sleepers.forEach(sleeper=>made.sync.unsleeper(sleeper));
            made.sync.settleAll(()=>true, made.threads);
            for (const { at } of [ram, { at: pinnedAt }, placed, seat, record])
            {
                testRun.give(at);
            }
        } };
}

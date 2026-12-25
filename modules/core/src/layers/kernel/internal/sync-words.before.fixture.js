/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The event, mutex and semaphore words as they were before one protocol served
 * them all (`sync-words.js`), their code verbatim and their prose cut: the
 * reference `sync-words.differential.test.js` holds the protocol to.
 */

// event-words.js
const BEFORE_ROOM = 1024;

export const EVENT_WORD = Object.freeze({
    SIGNALLED: 0x1,
    MANUAL: 0x2,
    HOST: 0x80,
});

/** @typedef {Object} EventMemory @property {(address: number) => number} readU32 @property {(address: number, expected: number, value: number) => number} compareExchangeU32 */

/** @param {EventMemory} memory */
export function createEventWords(memory){
    let base = 0;
    let slots = 0;
    let used = 0;
    /** Events made before there was room for their words. @type {any[]} */
    const waiting = [];
    /** Events whose word the host keeps now. @type {Set<any>} */
    const kept = new Set();
    /** Events whose word the guest has now. @type {Set<any>} */
    const given = new Set();
    let detached = false;
    const counts = { givenBack: 0, taken: 0 };

    /** @param {any} event */
    const take = event=>{
        if (event.hostKeeps)
        {
            return;
        }
        let was = memory.readU32(event.word);
        for (;;)
        {
            const seen = memory.compareExchangeU32(event.word, was, (was | EVENT_WORD.HOST) >>> 0);
            if (seen === was)
            {
                break;
            }
            was = seen;
        }
        event.hostKeeps = true;
        kept.add(event);
        given.delete(event);
        event.heldSignalled = (was & EVENT_WORD.SIGNALLED) !== 0;
        counts.taken++;
    };

    /** @param {any} event */
    const publish = event=>{
        const word = EVENT_WORD.HOST | (event.heldSignalled ? EVENT_WORD.SIGNALLED : 0)
            | (event.manualReset ? EVENT_WORD.MANUAL : 0);
        memory.compareExchangeU32(event.word, memory.readU32(event.word), word);
    };

    /** @param {any} event */
    const giveBack = event=>{
        if (detached || !event.hostKeeps || event.waiters.length > 0 || event.remote)
        {
            return;
        }
        const word = (event.heldSignalled ? EVENT_WORD.SIGNALLED : 0)
            | (event.manualReset ? EVENT_WORD.MANUAL : 0);
        memory.compareExchangeU32(event.word, memory.readU32(event.word), word);
        event.hostKeeps = false;
        kept.delete(event);
        given.add(event);
        counts.givenBack++;
    };

    /** @param {any} event */
    const wire = event=>{
        if (used >= slots)
        {
            return;
        }
        const signalled = event.signalled === true;
        event.word = base + used * 4;
        used++;
        event.hostKeeps = true;
        event.heldSignalled = signalled;
        kept.add(event);
        publish(event);
        Object.defineProperty(event, 'signalled', {
            get(){
                take(event);
                return event.heldSignalled;
            },
            set(value){
                take(event);
                event.heldSignalled = value === true;
                publish(event);
            },
        });
        giveBack(event);
    };

    return {
        /** @param {number} at @param {number} count */
        attach(at, count){
            base = at >>> 0;
            slots = count;
            for (const event of waiting.splice(0))
            {
                wire(event);
            }
        },

        /** @param {any} event  just made, its state set */
        made(event){
            if (event.remote)
            {
                return;
            }
            if (slots === 0)
            {
                if (waiting.length < BEFORE_ROOM)
                {
                    waiting.push(event);
                }
                return;
            }
            wire(event);
        },

        settle(){
            for (const event of [...kept])
            {
                giveBack(event);
            }
        },

        detach(){
            detached = true;
            for (const event of [...given])
            {
                take(event);
            }
        },

        reattach(){
            detached = false;
            for (const event of [...kept])
            {
                giveBack(event);
            }
        },

        diagnostics: ()=>({ words: used, slots, hostKeeps: kept.size, detached, ...counts }),
    };
}

// mutex-words.js
export const MUTEX_WORD = Object.freeze({
    HOST: 0x80,
    RECURSION: 0x7f,
    OWNER_SHIFT: 8,
});

const MAX_OWNER = 1 << 24;


/** @typedef {Object} MutexMemory @property {(address: number) => number} readU32 @property {(address: number, expected: number, value: number) => number} compareExchangeU32 */

/** @param {MutexMemory} memory @param {(id: number) => any} threadById  a thread of this process, or null */
export function createMutexWords(memory, threadById){
    let base = 0;
    let slots = 0;
    let used = 0;
    /** Mutexes made before there was room for their words. @type {any[]} */
    const waiting = [];
    /** Mutexes whose word the host keeps now. @type {Set<any>} */
    const kept = new Set();
    /** Mutexes whose word the guest has now. @type {Set<any>} */
    const given = new Set();
    let detached = false;

    /** @param {any} mutex */
    const take = mutex=>{
        if (mutex.hostKeeps)
        {
            return;
        }
        let was = memory.readU32(mutex.word);
        for (;;)
        {
            const seen = memory.compareExchangeU32(mutex.word, was, (was | MUTEX_WORD.HOST) >>> 0);
            if (seen === was)
            {
                break;
            }
            was = seen;
        }
        mutex.hostKeeps = true;
        kept.add(mutex);
        given.delete(mutex);
        const id = was >>> MUTEX_WORD.OWNER_SHIFT;
        const owner = id === 0 ? null : threadById(id) ?? null;
        mutex.heldOwner = owner;
        mutex.heldRecursion = owner === null ? 0 : was & MUTEX_WORD.RECURSION;
        if (id !== 0 && owner === null)
        {
            mutex.abandoned = true;
        }
    };

    /** @param {any} mutex */
    const giveBack = mutex=>{
        if (detached || !mutex.hostKeeps || mutex.abandoned || mutex.waiters.length > 0
            || mutex.remote)
        {
            return;
        }
        const owner = mutex.heldOwner;
        const count = mutex.heldRecursion;
        if (owner !== null && (owner.id >= MAX_OWNER || owner.id <= 0 || count < 1
            || count > MUTEX_WORD.RECURSION))
        {
            return;
        }
        const word = owner === null ? 0 : ((owner.id << MUTEX_WORD.OWNER_SHIFT) | count) >>> 0;
        const was = memory.readU32(mutex.word);
        memory.compareExchangeU32(mutex.word, was, word);
        mutex.hostKeeps = false;
        kept.delete(mutex);
        given.add(mutex);
    };

    /** @param {any} mutex */
    const wire = mutex=>{
        if (used >= slots)
        {
            return;
        }
        const owner = mutex.owner;
        const recursion = mutex.recursion;
        mutex.word = base + used * 4;
        used++;
        mutex.hostKeeps = true;
        mutex.heldOwner = owner;
        mutex.heldRecursion = recursion;
        kept.add(mutex);
        if (detached)
        {
            memory.compareExchangeU32(mutex.word, memory.readU32(mutex.word), MUTEX_WORD.HOST);
        }
        Object.defineProperty(mutex, 'owner', {
            get(){
                take(mutex);
                return mutex.heldOwner;
            },
            set(value){
                take(mutex);
                mutex.heldOwner = value;
            },
        });
        Object.defineProperty(mutex, 'recursion', {
            get(){
                take(mutex);
                return mutex.heldRecursion;
            },
            set(value){
                take(mutex);
                mutex.heldRecursion = value;
            },
        });
        giveBack(mutex);
    };

    return {
        /** @param {number} at @param {number} count */
        attach(at, count){
            base = at >>> 0;
            slots = count;
            for (const mutex of waiting.splice(0))
            {
                wire(mutex);
            }
        },

        /** @param {any} mutex  just made, its owner and count set */
        made(mutex){
            if (mutex.remote)
            {
                return;
            }
            if (slots === 0)
            {
                if (waiting.length < BEFORE_ROOM)
                {
                    waiting.push(mutex);
                }
                return;
            }
            wire(mutex);
        },

        settle(){
            for (const mutex of [...kept])
            {
                giveBack(mutex);
            }
        },

        detach(){
            detached = true;
            for (const mutex of [...given])
            {
                take(mutex);
            }
        },

        reattach(){
            detached = false;
            for (const mutex of [...kept])
            {
                giveBack(mutex);
            }
        },

        diagnostics: ()=>({ words: used, slots, hostKeeps: kept.size, detached }),
    };
}

// semaphore-words.js

export const SEMAPHORE_WORD = Object.freeze({
    HOST: 0x1,
    COUNT_SHIFT: 1,
    SIZE: 8,
});

/** @typedef {Object} SemaphoreMemory @property {(address: number) => number} readU32 @property {(address: number, value: number) => void} writeU32 @property {(address: number, expected: number, value: number) => number} compareExchangeU32 */

/** @param {SemaphoreMemory} memory */
export function createSemaphoreWords(memory){
    let base = 0;
    let slots = 0;
    let used = 0;
    /** Semaphores made before there was room for their words. @type {any[]} */
    const waiting = [];
    /** Semaphores whose word the host keeps now. @type {Set<any>} */
    const kept = new Set();
    /** Semaphores whose word the guest has now. @type {Set<any>} */
    const given = new Set();
    let detached = false;
    const counts = { givenBack: 0, taken: 0 };

    /** @param {any} semaphore */
    const take = semaphore=>{
        if (semaphore.hostKeeps)
        {
            return;
        }
        let was = memory.readU32(semaphore.word);
        for (;;)
        {
            const seen = memory.compareExchangeU32(semaphore.word, was,
                (was | SEMAPHORE_WORD.HOST) >>> 0);
            if (seen === was)
            {
                break;
            }
            was = seen;
        }
        semaphore.hostKeeps = true;
        kept.add(semaphore);
        given.delete(semaphore);
        semaphore.heldCount = was >>> SEMAPHORE_WORD.COUNT_SHIFT;
        counts.taken++;
    };

    /** @param {any} semaphore */
    const publish = semaphore=>{
        memory.compareExchangeU32(semaphore.word, memory.readU32(semaphore.word),
            (SEMAPHORE_WORD.HOST
                | semaphore.heldCount << SEMAPHORE_WORD.COUNT_SHIFT) >>> 0);
    };

    /** @param {any} semaphore */
    const giveBack = semaphore=>{
        if (detached || !semaphore.hostKeeps || semaphore.waiters.length > 0 || semaphore.remote)
        {
            return;
        }
        memory.compareExchangeU32(semaphore.word, memory.readU32(semaphore.word),
            (semaphore.heldCount << SEMAPHORE_WORD.COUNT_SHIFT) >>> 0);
        semaphore.hostKeeps = false;
        kept.delete(semaphore);
        given.add(semaphore);
        counts.givenBack++;
    };

    /** @param {any} semaphore */
    const wire = semaphore=>{
        if (used >= slots)
        {
            return;
        }
        const count = semaphore.count;
        semaphore.word = base + used * SEMAPHORE_WORD.SIZE;
        used++;
        semaphore.hostKeeps = true;
        semaphore.heldCount = count;
        kept.add(semaphore);
        memory.writeU32(semaphore.word + 4, semaphore.maximum >>> 0);
        publish(semaphore);
        Object.defineProperty(semaphore, 'count', {
            get(){
                take(semaphore);
                return semaphore.heldCount;
            },
            set(value){
                take(semaphore);
                semaphore.heldCount = value;
                publish(semaphore);
            },
        });
        giveBack(semaphore);
    };

    return {
        /** @param {number} at @param {number} count */
        attach(at, count){
            base = at >>> 0;
            slots = count;
            for (const semaphore of waiting.splice(0))
            {
                wire(semaphore);
            }
        },

        /** @param {any} semaphore  just made, its count and maximum set */
        made(semaphore){
            if (semaphore.remote)
            {
                return;
            }
            if (slots === 0)
            {
                if (waiting.length < BEFORE_ROOM)
                {
                    waiting.push(semaphore);
                }
                return;
            }
            wire(semaphore);
        },

        settle(){
            for (const semaphore of [...kept])
            {
                giveBack(semaphore);
            }
        },

        detach(){
            detached = true;
            for (const semaphore of [...given])
            {
                take(semaphore);
            }
        },

        reattach(){
            detached = false;
            for (const semaphore of [...kept])
            {
                giveBack(semaphore);
            }
        },

        diagnostics: ()=>({ words: used, slots, hostKeeps: kept.size, detached, ...counts }),
    };
}

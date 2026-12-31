/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One short write at a time, into a place the program's side gave with the call that has the
 * bytes read (`offer`), or else requested once the GPU has supplied them, which wakes a program
 * that sleeps for the answer once more. The program never waits for the renderer: it can take
 * the place back at any point up to COPYING, after which only a synchronous store remains. If
 * it is busy, the worker sends the bytes through the ring.
 */

import { bufferReaching, openWords, wordsBytes } from '@bottlify/cellar';

const STATE = 0;
const LOW = 1;
const HIGH = 2;
/** Whose bytes an offered place is for: the program's address, and how many. */
const FOR_LOW = 3;
const FOR_HIGH = 4;
const FOR_BYTES = 5;
/** The worker that writes, for one that ended inside a store (`gone`). */
const WRITER = 6;
const COUNT = 7;
export const WRITE_BYTES = wordsBytes({ count: COUNT });

// A positive state is a request number. A reply still in the ring after
// a timeout must not be able to grant permission to a later request.
const IDLE = 0;
const GRANTED = -1;
const COPYING = -2;
const DONE = -3;
const FAILED = -4;
const WORD = 2 ** 32;

/**
 * @typedef {{ memory: WebAssembly.Memory | SharedArrayBuffer, at: number }} Place
 * @typedef {{ at: number, close: () => void }} Loan
 * @typedef {(address: number, length: number, stop: () => boolean) => Loan | null} OpenWrite
 */

/**
 * How a wait of the program's thread for the played side is made (the memory layer's
 * `outsideFrames`): with none of the program's frames held by it, as the played side may wait for
 * room that only one going out gives. What it reads meanwhile is held (`holdPages`) or kept.
 *
 * @typedef {<T>(wait: () => T) => T} Outside
 */
/**
 * The frames of a range kept where they lie; `missing` it could not bring back.
 *
 * @typedef {(address: number, length: number) => { missing: number, letGo: () => void } | null}
 *     KeepFrames
 */

/**
 * The program's side. openWrite has already pinned and translated the destination when it
 * returns. A conflicting use calls stop before letting the pages go, as a completion from the
 * worker or a closing root does.
 *
 * @param {Place} place @param {OpenWrite} openWrite @param {(bytes: number) => void} count
 * @param {import('@bottlify/cellar').Identity} [identity] @param {Outside} [outside]
 */
export function grantWrites(place, openWrite, count, identity, outside = wait=>wait()){
    const words = openWords({ ...place, count: COUNT });
    /** @type {Loan | null} */
    let active = null;
    let size = 0;
    let worker = 0;
    const gone = ()=>worker > 0 && identity && !identity.identities.live(worker);
    const stop = ()=>{
        if (words.cmpxchg(STATE, GRANTED, IDLE) === GRANTED)
        {
            words.wake(STATE);
            return false;
        }
        if (words.load(STATE) === COPYING)
        {
            if (!gone())
            {
                outside(()=>words.wait(STATE, COPYING, 1000));
            }
            if (gone())
            {
                // A terminated writer cannot resume its store. Losing a
                // device or timing out alone is not proof of termination.
                words.cmpxchg(STATE, COPYING, FAILED);
            }
            if (words.load(STATE) === COPYING)
            {
                // A slow worker might still complete its store. Never give
                // the page back to a second owner while this is possible.
                throw new Error('remote: graphics worker did not finish its RAM store');
            }
        }
        if (words.load(STATE) === DONE)
        {
            count(size);
            return true;
        }
        return false;
    };
    return {
        /**
         * Gives the place before it is asked for, till `finish`. A place taken from it
         * meanwhile, or one not given, leaves the worker to ask.
         *
         * @param {number} address @param {number} length
         */
        offer(address, length){
            if (words.load(STATE) !== IDLE)
            {
                return false;
            }
            const loan = openWrite(address, length, stop);
            if (!loan)
            {
                return false;
            }
            words.store(LOW, loan.at);
            words.store(HIGH, Math.floor(loan.at / WORD));
            words.store(FOR_LOW, address);
            words.store(FOR_HIGH, Math.floor(address / WORD));
            words.store(FOR_BYTES, length);
            active = loan;
            size = length;
            worker = words.load(WRITER);
            if (words.cmpxchg(STATE, IDLE, GRANTED) === IDLE)
            {
                return true;
            }
            loan.close();
            active = null;
            return false;
        },
        /** @param {number} request @param {number} address @param {number} length */
        grant(request, address, length){
            if (request <= 0 || words.load(STATE) !== request)
            {
                return;
            }
            try
            {
                const loan = openWrite(address, length, stop);
                if (loan)
                {
                    active = loan;
                    size = length;
                    worker = words.load(WRITER);
                    words.store(LOW, loan.at);
                    words.store(HIGH, Math.floor(loan.at / WORD));
                    if (words.cmpxchg(STATE, request, GRANTED) !== request)
                    {
                        loan.close();
                        active = null;
                    }
                }
            }
            finally
            {
                words.cmpxchg(STATE, request, IDLE);
                words.wake(STATE);
            }
        },
        /** Whether what was given has been written whole, asked before `finish`. */
        written: ()=>words.load(STATE) === DONE,
        finish(){
            if (!active)
            {
                return;
            }
            active.close();
            active = null;
            words.cmpxchg(STATE, DONE, IDLE);
            words.cmpxchg(STATE, FAILED, IDLE);
        },
    };
}

/**
 * The played side. A deferred request cannot be serviced until this thread returns, so it is
 * not waited for. No post, service, guest access or wait in COPYING.
 *
 * @param {Place} place
 * @param {(request: number, address: number, length: number) => boolean} ask
 * @param {() => void} finished
 * @param {number} [timeoutMs]
 * @param {number} [writer]  this worker's identity (`grantWrites`)
 */
export function requestWrites({ memory, at }, ask, finished, timeoutMs = 50, writer = 0){
    const words = openWords({ memory, at, count: COUNT });
    words.store(WRITER, writer);
    let serial = 0;
    /** @param {Uint8Array} bytes */
    const copy = bytes=>{
        let status = FAILED;
        try
        {
            const to = (words.load(LOW) >>> 0) + words.load(HIGH) * WORD;
            // A place the other thread names, in a memory it may have grown for it.
            const ram = memory instanceof WebAssembly.Memory
                ? bufferReaching(memory, to + bytes.length) : memory;
            new Uint8Array(ram, to, bytes.length).set(bytes);
            status = DONE;
        }
        finally
        {
            words.store(STATE, status);
            words.wake(STATE);
        }
    };
    return (/** @type {number} */ address, /** @type {Uint8Array} */ bytes)=>{
        if (words.load(STATE) === GRANTED && words.load(FOR_BYTES) === bytes.length
            && (words.load(FOR_LOW) >>> 0) + words.load(FOR_HIGH) * WORD === address
            && words.cmpxchg(STATE, GRANTED, COPYING) === GRANTED)
        {
            // The answer that follows ends it.
            copy(bytes);
            return true;
        }
        // Never reuse a number, including after a timeout.
        const request = serial + 1;
        if (request > 0x7fffffff || words.cmpxchg(STATE, IDLE, request) !== IDLE)
        {
            return false;
        }
        serial = request;
        try
        {
            if (ask(request, address, bytes.length) && words.load(STATE) === request)
            {
                words.wait(STATE, request, timeoutMs);
            }
        }
        finally
        {
            words.cmpxchg(STATE, request, IDLE);
        }
        if (words.cmpxchg(STATE, GRANTED, COPYING) !== GRANTED)
        {
            return false;
        }
        try
        {
            copy(bytes);
        }
        finally
        {
            finished();
        }
        return true;
    };
}

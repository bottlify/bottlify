/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The program's memory as a capture kept it, for a played root made again in node: the side
 * of the lending a played device reads (`createBorrower` in `remote/lending.js`) over what
 * each call read (`capturedBatches`). A lend a call was given lies in a place of its own, as
 * a stashed one does; everything else, what was lent ahead of its call too, lies at its
 * address, laid there before the call that read it. A read of anything the capture has no
 * bytes near is said.
 *
 * Address space alone, taken as it is written: the pages no read reached cost nothing.
 */

import { IN_PLACE } from '@bottlify/cellar';
import { NOT_LENT, coveredBy, readsKept }
    from '../../modules/core/src/layers/graphics/remote/capture-memory.js';
import { wholeAddress } from '../../modules/core/src/system/address.js';

/** A frame of the program's memory: what `in-place.js` reads together. */
const FRAME = 0x10000;

/** The program's addresses are given room by windows, a window's own place where it is free,
 * so ranges that follow one another do here too. With the lends below, 4 GiB in all, the longest
 * buffer JavaScriptCore makes: a capture is played on Safari's engine as well. */
const WINDOW = 64 << 20;
const WINDOWS = 48;

/** Where the lends of a batch lie, past the windows, and the room they have. */
const LENDS_AT = WINDOW * WINDOWS;
const LENDS_ROOM = 2 ** 30;

/** A lend lies as it lay to this, as its copy in the stash does. */
const ALIGNED = 16;

/** @typedef {import('../../modules/core/src/layers/graphics/remote/capture.js').CapturedRead} CapturedRead */

/**
 * @param {any} stamps  the engine's own (`createWriteStamps`), of the checkout played
 * @param {(detail: string) => void} lost  told of a read with no memory near it, once a root
 * @param {boolean} [checked]  every read is held to what the capture has for its call
 *     (`missing`): it costs time, so not in a play that is timed
 */
export function createCaptureBorrower(stamps, lost, checked = false){
    const memory = new Uint8Array(new SharedArrayBuffer(LENDS_AT + LENDS_ROOM));
    /** The window at each place, and the place of each window. @type {Map<number, number>} */
    const windows = new Map();
    /** @type {Set<number>} */
    const taken = new Set();
    /** The frames any read reached. @type {Set<number>} */
    const known = new Set();
    /** Where each lend given to a call of the batch lies. @type {Map<number, number>} */
    const given = new Map();
    /** The lends made ahead and not done. @type {Map<number, CapturedRead>} */
    const coming = new Map();
    /** The batch's reads that were not of its calls' own lends, and how far they are laid.
     * @type {CapturedRead[]} */
    let reads = [];
    let laid = 0;
    let played = 0;

    /** Where an address lies, its window given a place. @param {number} address */
    const placeAt = address=>{
        const window = Math.floor(address / WINDOW);
        let at = windows.get(window);
        if (at === undefined)
        {
            at = window % WINDOWS;
            for (let tried = 0; taken.has(at); tried++, at = (at + 1) % WINDOWS)
            {
                if (tried === WINDOWS)
                {
                    throw new Error('capture-borrower: the calls read more than'
                        + ` ${WINDOWS} windows of ${WINDOW} bytes`);
                }
            }
            taken.add(at);
            windows.set(window, at);
        }
        return at * WINDOW + address % WINDOW;
    };
    /**
     * The frames of `[address, address + length)` that lie together, one run at a time.
     *
     * @param {number} address @param {number} length
     * @param {(place: number, done: number, take: number) => void} each
     */
    const eachFrame = (address, length, each)=>{
        for (let done = 0; done < length;)
        {
            const take = Math.min(FRAME - (address + done) % FRAME, length - done);
            each(placeAt(address + done), done, take);
            done += take;
        }
    };
    /** @param {number} address @param {number} length */
    const placed = (address, length)=>{
        const first = Math.floor(address / FRAME);
        const last = Math.floor((address + Math.max(length, 1) - 1) / FRAME);
        for (let frame = first; frame <= last; frame++)
        {
            if (!known.has(frame))
            {
                return -1;
            }
        }
        const at = placeAt(address);
        return placeAt(last * FRAME) - at === last * FRAME - address ? at : -1;
    };
    /** @param {number} address @param {number} length */
    const know = (address, length)=>{
        const last = Math.floor((address + length - 1) / FRAME);
        for (let frame = Math.floor(address / FRAME); frame <= last; frame++)
        {
            known.add(frame);
        }
    };
    /** What the capture has for the call being played: a start and an end each. */
    const has = /** @type {number[]} */ ([]);
    /** The batch's reads in order, and how many are of calls up to this one. */
    let all = /** @type {CapturedRead[]} */ ([]);
    let looked = 0;
    let checks = false;
    /** @type {{ reads: number, first: string }} */
    const missing = { reads: 0, first: '' };
    const lookUp = ()=>{
        has.length = 0;
        for (; looked < all.length && all[looked].call <= played; looked++)
        {
            const { address, bytes } = all[looked];
            has.push(address, address + bytes.length);
        }
    };
    /** The place a capture's own list has in a run (`readsKept`), counting in its stead. */
    const check = {
        keep(){},
        ahead(){},
        forget(){},
        callPlayed(){},
        /** @param {any} _ @param {number} signed @param {number} length */
        reads(_, signed, length){
            const address = wholeAddress(signed);
            if (!coveredBy(has, has.length, address, length))
            {
                missing.reads++;
                missing.first ||= `${length} bytes at 0x${address.toString(16)}`;
            }
        },
    };
    /** What the call about to be played reads, laid where it lies. */
    const lay = ()=>{
        for (; laid < reads.length && reads[laid].call <= played; laid++)
        {
            const { address, bytes } = reads[laid];
            eachFrame(address, bytes.length, (place, done, take)=>
                memory.set(bytes.subarray(done, done + take), place));
        }
    };
    /** The call is played: what the next reads is laid. */
    const callPlayed = ()=>{
        played++;
        lay();
        lookUp();
    };
    return {
        /** The next batch's reads, before it is played. @param {CapturedRead[]} batch */
        prepare(batch){
            all = batch;
            looked = 0;
            given.clear();
            reads = [];
            laid = played = 0;
            let at = LENDS_AT;
            for (const one of all)
            {
                const { lend, address, bytes } = one;
                if (lend === NOT_LENT)
                {
                    know(address, bytes.length);
                    reads.push(one);
                }
                else if (one.ahead)
                {
                    coming.set(lend, one);
                }
                else
                {
                    const place = at + address % ALIGNED;
                    memory.set(bytes, place);
                    given.set(lend, place);
                    at += Math.ceil(bytes.length / ALIGNED + 1) * ALIGNED;
                }
            }
            lay();
            lookUp();
        },
        /**
         * The reads the capture had nothing or not all for, which read zeros there, and the
         * first; null where they were not looked at: not `checked`, or a checkout played from
         * before a device read through anything (`Borrower`).
         */
        missing: ()=>(checks ? missing : null),
        /** @param {any} inPlace */
        reading(inPlace){
            checks = checked;
            const read = checked ? readsKept(inPlace, ()=>check) : inPlace;
            return { ...read, unlend(){
                read.unlend();
                callPlayed();
            } };
        },
        stamps, placed, lost,
        /** @param {number} address @param {number} along @param {number} size
         * @param {Uint8Array} out @param {number} into */
        copy(address, along, size, out, into){
            const at = placed(address + along, size);
            at >= 0 && out.set(memory.subarray(at, at + size), into);
            return at >= 0;
        },
        memory: ()=>memory,
        from: 0,
        past: ()=>memory,
        lends: {
            /** @param {number} lend */
            begin(lend){
                const made = coming.get(lend);
                if (!made)
                {
                    return given.get(lend) ?? -1;
                }
                know(made.address, made.length);
                return IN_PLACE;
            },
            release: (/** @type {number} */ lend)=>coming.delete(lend),
            done: (/** @type {number} */ lend)=>coming.delete(lend),
            figures: ()=>({ given: given.size, told: coming.size }),
            /** @param {number} lend @param {number} at @param {number} length
             * @param {Uint8Array} out @param {number} into */
            readBegun(lend, at, length, out, into){
                const from = given.get(lend);
                from !== undefined
                    && out.set(memory.subarray(from + at, from + at + length), into);
                return from !== undefined;
            },
        },
        close: ()=>stamps.close(),
    };
}

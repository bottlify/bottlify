/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A command ring read by the graphics worker too (`roadmap/ring-read-in-place.md`): each run is
 * told of by where it lies (`RUN_WORD`), and is read through once it was played. The
 * program writes the next round meanwhile, as far as the worker is in the one before; where that is
 * not far enough its call is the host's, as with any full ring, and nobody waits.
 *
 * `draws`, as a run has it: no copy goes, and the worker plays the ring, and reads what its draws
 * read of dynamic buffers where it lies. `place`: those bytes are lent. `copy`: the worker reads no
 * ring.
 */

import { mayWait, viewReaching } from '@bottlify/cellar';
import { readThrough } from '@bottlify/cellar/advanced';
import { OP, RUN_WORD } from './wire.js';
import { spareStorages } from '../d3d8/spare-storages.js';

/** D3DUSAGE_DYNAMIC. */
const DYNAMIC = 0x200;

/**
 * Where the run handed on lies: its ring's first byte and its reader's words in the run's memory,
 * from where to where in the ring, and the runs before it nobody was told of yet, from and to, the
 * first `waiting` numbers of `unread`: written over, as a list emptied gives its room back.
 *
 * @typedef {{ ring: number, reader: number, from: number, to: number, unread: number[],
 *     waiting: number }} RunPlace
 */
/** @typedef {{ flush?: () => void, ended?: () => boolean }} Carrier  what carries the records */
/** @typedef {import('@bottlify/cellar/advanced').openTape} OpenTape */

/** The switch of this thread's devices, looked at as one is made, and what its rings came to. */
export const ringReads = {
    on: false,
    /** No copy is sent. */
    place: false,
    /** And nothing is lent of what its draws read of dynamic buffers (`draw-places.js`). */
    draws: false,
    /** How often a write waited for the worker to have read a storage, and how long in all. */
    waits: 0,
    waitedMs: 0,
    /** Buffers written over before they were read (`breaches.js`). */
    breaches: 0,
    /** Moves of a buffer off a storage still read, made by this side, the bytes they took along,
     * and the storages given back since. */
    moves: 0,
    movedBytes: 0,
    back: 0,
    runs: 0,
    bytes: 0,
    /** Runs this side said read itself: no worker was given them. */
    own: 0,
    /** What the program locked of buffers it makes dynamic, a range from the first byte locked
     * to the last since this side looked; of them, how many were the whole buffer. */
    locks: 0,
    lockedBytes: 0,
    wholeLocks: 0,
    /** Takes after which the longest record had no room: the worker was a round behind. */
    full: 0,
    /** @param {{ usage?: number, length?: number }} buffer @param {number} bytes */
    locked({ usage = 0, length = 0 }, bytes){
        if ((usage & DYNAMIC) !== 0)
        {
            this.locks++;
            this.lockedBytes += bytes;
            this.wholeLocks += bytes >= length ? 1 : 0;
        }
    },
    /** @param {number | undefined} lent  what this side had to lend of dynamic buffers, in bytes */
    line(lent){
        return this.on ? `${this.runs} runs of ${this.bytes} bytes told of by where they lie, `
            + `${this.own} read here; ${this.full} takes with the worker a round behind; `
            + `dynamic buffers locked ${this.locks} times, ${this.lockedBytes} bytes, `
            + `${this.wholeLocks} of them whole; draws were lent ${lent ?? 'none'} bytes of them`
            + (this.draws ? `; ${this.waits} writes waited for the worker, ${
                this.waitedMs.toFixed(0)} ms, ${this.breaches} buffers written over unread; ${
                this.moves} moves off them with ${this.movedBytes} bytes, ${
                spareStorages.count} spare storages of ${spareStorages.bytes} bytes, ${
                spareStorages.more} beyond three a buffer; at the most ${spareStorages.most} and ${
                spareStorages.mostMore}; ${this.back} given back` : '')
            : null;
    },
};
/**
 * A run's are played in place, and what their draws read, unless it asks otherwise.
 *
 * @param {'draws' | 'place' | 'copy' | undefined} asked  `graphics.ringReads` of its
 *     options
 */
export const readRings = (asked = 'draws')=>{
    ringReads.on = asked !== 'copy' && mayWait();
    ringReads.place = (asked === 'place' || asked === 'draws') && ringReads.on;
    ringReads.draws = asked === 'draws' && ringReads.on;
};

/**
 * What a ring's runs are told by, for the reader of a ring on the program's side
 * (`seam/shadow.js`), one at a time in the ring's order.
 *
 * @param {WebAssembly.Memory} memory  the run's
 * @param {NonNullable<ReturnType<OpenTape>>} tape @param {number} at  the ring's first byte there
 * @param {number} marks  the reader's words there
 */
export function createRingHand(memory, tape, at, marks){
    /** @type {RunPlace} */
    const run = { ring: at, reader: marks, from: 0, to: 0, unread: [], waiting: 0 };
    /** The place the worker comes to with all it was told of. */
    let told = tape.seen();
    /** Whether a record was sent of the run, and who carried one last. */
    let sent = false;
    /** @type {Carrier | null} */
    let carrier = null;
    /** What its draws read where it lies. @type {DrawPlaces | null} */
    let places = null;
    /** How a wait for the worker is made. @type {(wait: () => boolean) => boolean} */
    let outsideOf = wait=>wait();
    const readHere = ()=>{
        for (let k = 0; k < run.waiting; k += 2)
        {
            readThrough(memory, at, marks, run.unread[k], run.unread[k + 1]);
            told = told + run.unread[k + 1] - run.unread[k] | 0;
            ringReads.own++;
        }
        run.waiting = 0;
    };
    const hand = {
        /** A run about to be handed on. @param {number} begins @param {number} ends */
        begins(begins, ends){
            run.from = begins;
            run.to = ends;
            sent = false;
        },
        /** The run, for who records it. */
        run,
        /**
         * A record was made of it: the worker reads it through, and those before it nobody was told
         * of. @param {Carrier} by @param {DrawPlaces | null} read  what its draws read in place
         */
        sent(by, read){
            sent = true;
            carrier = by;
            places = read ?? places;
            for (let k = 0; k < run.waiting; k += 2)
            {
                told = told + run.unread[k + 1] - run.unread[k] | 0;
            }
            run.waiting = 0;
            told = told + run.to - run.from | 0;
        },
        /** Whether it was. */
        isSent: ()=>sent,
        /** @param {number} place */
        passed: place=>tape.passed(place),
        /** Waits for the worker to be past a place. @param {number} place */
        waitFor(place){
            carrier?.flush?.();
            let seen = tape.seen();
            const waits = ()=>tape.moved(seen, 50);
            for (; !tape.passed(place) && !carrier?.ended?.(); seen = tape.seen())
            {
                outsideOf(waits);
            }
        },
        /** What the worker is past by now. */
        look: ()=>places?.look(),
        /** `then` once no draw reads the storage at `base`. @param {number} base
         * @param {() => void} then */
        whenRead(base, then){
            places ? places.whenRead(base, then) : then();
        },
        /** @param {typeof outsideOf} outside */
        waitsBy(outside){
            outsideOf = outside;
        },
        /** The run was handed on. Of none a record was sent of, it is read here in its turn. */
        ends(){
            if (!sent)
            {
                run.unread[run.waiting++] = run.from;
                run.unread[run.waiting++] = run.to;
                tape.seen() === told && readHere();
                return;
            }
            places?.ended(hand, told);
            ringReads.runs++;
            ringReads.bytes += run.to - run.from;
        },
        /**
         * The worker done with all it was told of, `ms` at most, before the ring's memory goes: it
         * writes there. False where it is not, and did not end.
         *
         * @param {number} ms @param {(wait: () => boolean) => boolean} outside  how a wait is made
         */
        over(ms, outside){
            const until = performance.now() + ms;
            let seen = tape.seen();
            seen === told || carrier?.flush?.();
            const waits = ()=>tape.moved(seen, 50);
            while ((seen = tape.seen()) !== told && !carrier?.ended?.())
            {
                if (performance.now() > until)
                {
                    return false;
                }
                outside(waits);
            }
            places?.close(hand);
            return true;
        },
    };
    return hand;
}

/** @typedef {ReturnType<typeof createRingHand>} RingHand */
/** @typedef {import('./draw-places.js').DrawPlaces} DrawPlaces */

/**
 * The worker's side: the runs of the program's rings, each played where it lies and then read
 * through (`RUN_WORD`).
 *
 * @param {object | null} memoryOf  this thread's part of the run's memory
 */
export function createRingRuns(memoryOf){
    /** What was played so, in bytes, for a report. */
    const figures = { placed: 0 };
    const { memory } = /** @type {{ memory: WebAssembly.Memory }} */ (memoryOf ?? {});
    let view = new Uint8Array(0);
    const runs = {
        figures,
        /**
         * Plays one, and reads it through whatever became of it: the ring goes on after a run that
         * failed.
         *
         * @param {any} call  a run's record @param {(call: any) => any} play
         */
        play(call, play){
            const { batch, runAt } = call;
            runs.begins(call);
            try
            {
                play(call);
            }
            finally
            {
                runs.ends(batch, runAt);
            }
        },
        /** The call a run's record was read as is given what it plays. @param {any} call */
        begins(call){
            const { a: args, batch, runAt } = call;
            const ring = batch.getUint32(runAt + RUN_WORD.RING * 4, true) * 4;
            const from = ring + batch.getUint32(runAt + RUN_WORD.FROM * 4, true);
            const to = ring + batch.getUint32(runAt + RUN_WORD.TO * 4, true);
            args[0] = view = viewReaching(view, memory, to);
            args[2] = from;
            args[3] = to;
            call.op = OP.CALL;
            figures.placed += to - from;
        },
        /** It was played. @param {DataView} batch @param {number} at  its head in it */
        ends(batch, at){
            if (batch.getUint32(at + RUN_WORD.THROUGH * 4, true) === 0)
            {
                return;
            }
            const ring = batch.getUint32(at + RUN_WORD.RING * 4, true) * 4;
            const reader = batch.getUint32(at + RUN_WORD.READER * 4, true) * 4;
            let before = at + (RUN_WORD.HEAD + batch.getUint32(at + RUN_WORD.OBJECTS * 4, true)) * 4;
            for (let k = batch.getUint32(at + RUN_WORD.BEFORE * 4, true); k > 0; k--, before += 8)
            {
                readThrough(memory, ring, reader, batch.getUint32(before, true),
                    batch.getUint32(before + 4, true));
            }
            readThrough(memory, ring, reader, batch.getUint32(at + RUN_WORD.FROM * 4, true),
                batch.getUint32(at + RUN_WORD.TO * 4, true));
        },
    };
    return runs;
}

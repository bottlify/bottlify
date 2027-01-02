/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A command ring read by the graphics worker too (`roadmap/ring-read-in-place.md`): each run is
 * told of by where it lies, and that the ring is read through up to its end once it was played. The
 * program writes the next round meanwhile, as far as the worker is in the one before; where that is
 * not far enough its call is the host's, as with any full ring, and nobody waits.
 *
 * `draws`, as a run has it: no copy goes, and the worker plays the ring, and reads what its draws
 * read of dynamic buffers where it lies. `place`: those bytes are lent. `compare`: the runs go as
 * copies, and the worker compares each with the ring. `copy`: the worker reads no ring.
 */

import { mayWait, viewReaching } from '@bottlify/cellar';
import { readThrough } from '@bottlify/cellar/advanced';
import { BytePieces } from '../../../system/byte-source.js';
import { spareStorages } from '../d3d8/spare-storages.js';

/** D3DUSAGE_DYNAMIC. */
const DYNAMIC = 0x200;

/** What a run's record in the ring of calls says: where the next run lies, or what was read. */
export const RING = Object.freeze({ LIES: 0, THROUGH: 1 });

/** @typedef {(at: number, marks: number, from: number, to: number) => void} Through  the ring's
 *     first byte and its reader's words in the run's memory, and bytes of the ring */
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
 * @param {'compare' | 'draws' | 'place' | 'copy' | undefined} asked  `graphics.ringReads` of its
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
    /** Runs nobody was told of yet, from and to, while the worker has others before them: the
     * first `waiting` numbers, written over, as a list emptied gives its room back. */
    const mine = /** @type {number[]} */ ([]);
    let waiting = 0;
    /** The place the worker comes to with all it was told of. */
    let told = tape.seen();
    let from = 0;
    let to = 0;
    /** Who recorded the run, and who carried one last. @type {Through | null} */
    let record = null;
    /** @type {Carrier | null} */
    let carrier = null;
    /** What its draws read where it lies. @type {DrawPlaces | null} */
    let places = null;
    /** How a wait for the worker is made. @type {(wait: () => boolean) => boolean} */
    let outsideOf = wait=>wait();
    const readHere = ()=>{
        for (let k = 0; k < waiting; k += 2)
        {
            readThrough(memory, at, marks, mine[k], mine[k + 1]);
            told = told + mine[k + 1] - mine[k] | 0;
            ringReads.own++;
        }
        waiting = 0;
    };
    const hand = {
        /** A run about to be handed on. @param {number} begins @param {number} ends */
        begins(begins, ends){
            from = begins;
            to = ends;
            record = null;
        },
        /** Where it lies in the run's memory. */
        lies: ()=>at + from,
        /** A record was made of the run. @param {Through} write  says what was read through
         * @param {Carrier} by @param {DrawPlaces | null} [read] */
        recorded(write, by, read = null){
            record = write;
            carrier = by;
            places = read ?? places;
        },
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
        /**
         * The run was handed on. Recorded, the worker is told that it was read, and those before it
         * nobody was told of; else it is read here in its turn.
         */
        ends(){
            mine[waiting++] = from;
            mine[waiting++] = to;
            if (record === null)
            {
                tape.seen() === told && readHere();
                return;
            }
            for (let k = 0; k < waiting; k += 2)
            {
                record(at, marks, mine[k], mine[k + 1]);
                told = told + mine[k + 1] - mine[k] | 0;
            }
            waiting = 0;
            places?.ended(hand, told);
            ringReads.runs++;
            ringReads.bytes += to - from;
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
 * The worker's side: a run where it lies compared with its copy, and the ring read through.
 *
 * @param {object | null} run  this thread's part of the run's memory
 */
export function createRingCheck(run){
    const figures = { runs: 0, bytes: 0, others: 0, first: '', placed: 0, cut: 0 };
    /** @type {any[]} */
    const args = [null, null, 0, 0];
    const { memory } = /** @type {{ memory: WebAssembly.Memory }} */ (run ?? {});
    let view = new Uint8Array(0);
    let length = 0;
    const check = {
        figures,
        /** Where in the run's memory the next run lies, -1 where nothing said so. */
        next: -1,
        /**
         * A word of the program's side (`RING`). @param {number | undefined} kind
         * @param {DataView} words @param {number} from  the byte of them it begins at
         */
        word(kind, words, from){
            const at = words.getUint32(from, true) * 4;
            const last = words.getUint32(from + 12, true);
            if (kind === RING.THROUGH)
            {
                readThrough(memory, at, words.getUint32(from + 4, true) * 4,
                    words.getUint32(from + 8, true), last);
                return;
            }
            check.lies(at, last);
        },
        /**
         * The arguments of a run sent as its place alone: the run's memory, its objects, and from
         * where to where it lies there.
         *
         * @param {any} objects
         */
        played(objects){
            args[0] = view;
            args[1] = objects;
            args[2] = check.next;
            args[3] = check.next + length;
            check.next = -1;
            figures.placed += length;
            return args;
        },
        /**
         * The call that plays the next run, as it is read: given what it plays where that was
         * sent as its place, else compared. What differs, null for none.
         *
         * @param {any} call  a `commands` of the reader's @returns {string | null}
         */
        meets(call){
            const given = call.a[0];
            if (given === null)
            {
                call.a = check.played(call.a[1]);
                return null;
            }
            return given instanceof BytePieces ? check.pieces(given)
                : check.run(given, call.a[2] ?? 0, call.a[3] ?? given.byteLength);
        },
        /**
         * The next run in pieces: read where it lies where they came without their bytes
         * (`placed`), else compared with the copy, and counted apart where a marked piece went
         * without a part of its own. What differs, null for none.
         *
         * @param {import('../internal/guest-span.js').BytePieces} pieces @returns {string | null}
         */
        pieces(pieces){
            if (pieces.base < 0)
            {
                pieces.records = view;
                pieces.base = check.next;
                check.next = -1;
                figures.placed += length;
                return null;
            }
            const { base, cuts, cutsAt, count, marks, marksAt } = pieces;
            const copied = count > 0 ? cuts[cutsAt + count * 2 - 1] : 0;
            let marked = 0;
            for (let k = 0; k < count; k++)
            {
                marked |= marks[marksAt + k];
            }
            if (copied < length && marked !== 0)
            {
                check.next = -1;
                figures.cut++;
                return null;
            }
            return check.run(/** @type {Uint8Array} */ (pieces.records), base, base + copied);
        },
        /** Where the next run lies. @param {number} place @param {number} bytes */
        lies(place, bytes){
            view = viewReaching(view, memory, place + bytes);
            check.next = place;
            length = bytes;
        },
        /**
         * The run played next, its copy's bytes from `from` to `to`. What differs, null for none.
         *
         * @param {Uint8Array} copy @param {number} from @param {number} to @returns {string | null}
         */
        run(copy, from, to){
            const place = check.next;
            check.next = -1;
            figures.runs++;
            figures.bytes += to - from;
            const most = length === to - from ? length : 0;
            let k = 0;
            while (k < most && view[place + k] === copy[from + k])
            {
                k++;
            }
            return k === to - from ? null : otherAt(figures, to - from, length, k);
        },
    };
    return check;
}

/** @param {{ runs: number, others: number, first: string }} figures @param {number} copied
 * @param {number} length @param {number} byte */
const otherAt = (figures, copied, length, byte)=>{
    figures.others++;
    const what = `run ${figures.runs} of ${copied} bytes, ${length} in the ring, is another from`
        + ` byte ${byte} on`;
    figures.first ||= what;
    return what;
};

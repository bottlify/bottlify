/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The words a bundle's unpacker and the engine's thread hand blocks over by, in the run's
 * memory: two counts, one a side, moved as it has written a slot, and the slots, each a block
 * the worker has. A place may lie past 4 GiB: it is two words.
 */

import { bufferReaching, openWords, wordsBytes } from '@bottlify/cellar';

/** How many blocks the worker is handed at once: one it works on, one to go on with. */
export const SLOTS = 2;
/** The words: the engine's count, the worker's, and whether the worker is there. */
const [ASKED, ANSWERED, READY, FIRST] = [0, 1, 2, 3];
/** A slot's: its state, the codec, where from (two), how long, where to (two), its length,
 * whether its checksum is known, and that. */
const SLOT_WORDS = 10;
const [STATE, CODEC, FROM, PACKED, TO, LENGTH, CHECKED, CRC] = [0, 1, 2, 4, 5, 7, 8, 9];
/** A slot's states. */
const [FREE, GIVEN, DONE] = [0, 1, 2];
const COUNT = FIRST + SLOTS * SLOT_WORDS;
const HIGH = 2 ** 32;

export const DESK_BYTES = wordsBytes({ count: COUNT });

/** Answered in a length's place: not unpacked, and the packed bytes are not what they should be. */
export const [NOT_MADE, DAMAGED] = [-1, -2];

/** `crc`: what the packed bytes' checksum is to be, null for one not checked.
 * @typedef {{ codec: number, from: number, packed: number, to: number, length: number,
 *     crc: number | null }} Job */

/** @param {any} memory @param {number} at  `DESK_BYTES` there, zeros as the first side opens it */
export function openDesk(memory, at){
    if (memory instanceof WebAssembly.Memory)
    {
        bufferReaching(memory, at + DESK_BYTES);
    }
    const words = openWords({ memory, at, count: COUNT });
    const wordOf = (/** @type {number} */ slot, /** @type {number} */ word)=>
        FIRST + slot * SLOT_WORDS + word;
    const setPlace = (/** @type {number} */ word, /** @type {number} */ place)=>{
        words.store(word, place | 0);
        words.store(word + 1, Math.floor(place / HIGH));
    };
    const placeAt = (/** @type {number} */ word)=>(words.load(word) >>> 0)
        + words.load(word + 1) * HIGH;
    const move = (/** @type {number} */ count)=>{
        words.add(count, 1);
        words.wake(count);
    };
    return {
        /** The engine's: slot `slot`, which is free, given `job`. @param {number} slot @param {Job} job */
        give(slot, { codec, from, packed, to, length, crc }){
            words.store(wordOf(slot, CODEC), codec);
            setPlace(wordOf(slot, FROM), from);
            words.store(wordOf(slot, PACKED), packed);
            setPlace(wordOf(slot, TO), to);
            words.store(wordOf(slot, LENGTH), length);
            words.store(wordOf(slot, CHECKED), crc === null ? 0 : 1);
            words.store(wordOf(slot, CRC), (crc ?? 0) | 0);
            words.store(wordOf(slot, STATE), GIVEN);
            move(ASKED);
        },
        /** Whether the worker is there. */
        ready: ()=>words.load(READY) !== 0,
        /** The length slot `slot` unpacked to, or `NOT_MADE` or `DAMAGED`, the slot free then;
         * null while it is the worker's. @param {number} slot */
        taken(slot){
            if (words.load(wordOf(slot, STATE)) !== DONE)
            {
                return null;
            }
            const made = words.load(wordOf(slot, LENGTH));
            words.store(wordOf(slot, STATE), FREE);
            return made;
        },
        answered: ()=>words.load(ANSWERED),
        /** Settles once the worker has answered since `seen`. @param {number} seen */
        answer: seen=>words.waitAsync(ANSWERED, seen),
        /** Ends this side's own `answer`. */
        leave: ()=>move(ANSWERED),

        /** The worker's: it is there. */
        come(){
            words.store(READY, 1);
            move(ANSWERED);
        },
        asked: ()=>words.load(ASKED),
        /** Settles once a slot was given since `seen`. @param {number} seen */
        ask: seen=>words.waitAsync(ASKED, seen),
        /** What slot `slot` holds to unpack, or null. @param {number} slot @returns {Job | null} */
        given: slot=>(words.load(wordOf(slot, STATE)) !== GIVEN ? null
            : { codec: words.load(wordOf(slot, CODEC)), from: placeAt(wordOf(slot, FROM)),
                packed: words.load(wordOf(slot, PACKED)), to: placeAt(wordOf(slot, TO)),
                length: words.load(wordOf(slot, LENGTH)),
                crc: words.load(wordOf(slot, CHECKED)) === 0 ? null
                    : words.load(wordOf(slot, CRC)) >>> 0 }),
        /** Slot `slot` answered: the length made, or why none. @param {number} slot @param {number} made */
        done(slot, made){
            words.store(wordOf(slot, LENGTH), made);
            words.store(wordOf(slot, STATE), DONE);
            move(ANSWERED);
        },
    };
}

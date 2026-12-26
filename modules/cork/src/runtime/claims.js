/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * claims - the entries of the regions translators have formed and nothing has published yet,
 * by key (`keyOf`), in a page of the run's memory every translator of the runtime reads and
 * writes: two asked at once for places in one region make one region, that of the batch sent
 * first. A later one waits till those before it have formed theirs, then gives way.
 *
 * A claim lost to another of its slot costs a copy of some code. One left behind would keep
 * its address from ever being translated, so the runtime clears them when no batch is out.
 */

/** The page's first words: by a batch's ticket, the last that has formed its regions. */
const TURNS = 64;
/** A claim's low bits are its batch's ticket, from 1, the rest its key's. */
const TICKETS = 0x3ff;
/** A batch is waited for no longer: its translator may be gone. */
export const PATIENCE_MS = 50;

/** @param {number} key */
const folded = key=>(key | 0) ^ Math.floor(key / 2 ** 32);
/** @param {number} key  above what a ticket takes */
const markOf = key=>Math.imul(folded(key), 0x9e3779b1) & ~TICKETS;
/** Whether one ticket is of a batch sent before another's, the numbers going round.
 * @param {number} one @param {number} other */
const before = (one, other)=>(other - one & TICKETS) - 1 >>> 0 < TICKETS >> 1;

/** The ticket of the `n`th batch. @param {number} n */
export const ticketOf = n=>1 + n % TICKETS;

/** @param {Int32Array} words  as many as a power of two, zeros at first */
export const createClaims = words=>new Claims(words);

class Claims {
    /** @param {Int32Array} words */
    constructor(words){
        this.words = words;
    }

    /** @param {number} key */
    #slotOf(key){
        const mask = this.words.length - 1;
        return TURNS + ((Math.imul(folded(key), 0x85ebca6b) >>> 12) & mask) % (mask + 1 - TURNS);
    }

    /** @param {number} key @param {number} ticket */
    claim(key, ticket){
        const { words } = this;
        const slot = this.#slotOf(key), mark = markOf(key);
        for (;;)
        {
            const now = Atomics.load(words, slot);
            if ((now & ~TICKETS) === mark && before(now & TICKETS, ticket)
                || Atomics.compareExchange(words, slot, now, mark | ticket) === now)
            {
                return;
            }
        }
    }

    /** Whether a batch sent before this one's has it. @param {number} key
     * @param {number} ticket */
    taken(key, ticket){
        const now = Atomics.load(this.words, this.#slotOf(key));
        return (now & ~TICKETS) === markOf(key) && before(now & TICKETS, ticket);
    }

    /** @param {number} key @param {number} [ticket]  that batch's claim alone */
    release(key, ticket = 0){
        const { words } = this;
        const slot = this.#slotOf(key), now = Atomics.load(words, slot);
        if ((now & ~TICKETS) === markOf(key) && (ticket === 0 || (now & TICKETS) === ticket))
        {
            Atomics.compareExchange(words, slot, now, 0);
        }
    }

    /** This batch's regions are formed, or never will be. @param {number} ticket */
    formed(ticket){
        Atomics.store(this.words, ticket % TURNS, ticket);
        Atomics.notify(this.words, ticket % TURNS);
    }

    /** Waits till the batches sent before have formed theirs. @param {number[]} tickets */
    await(tickets){
        const { words } = this;
        for (let i = 0; i < tickets.length; i++)
        {
            const ticket = tickets[i], turn = ticket % TURNS;
            const now = Atomics.load(words, turn);
            if (now !== ticket)
            {
                Atomics.wait(words, turn, now, PATIENCE_MS);
            }
        }
    }

    /** The claims, not whose turn it is. */
    clear(){
        this.words.fill(0, TURNS);
    }
}

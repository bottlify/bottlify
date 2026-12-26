/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Many small things' memory in the run's (Cellar's spans). A level's five thousand vertex
 * buffers, most under 2 KB, asked the cache for a room each in one frame, and the graphics thread
 * slept 0.4 s for the keeper's answers. A span is placed by the thread itself, no one asked.
 *
 * They lie in steps of `STEP`, each given back once it is empty some seconds, which a thing left
 * in one puts off for all of it: so a step is short, and what is over `MOST` has a room of the
 * cache as before.
 */

import { bufferReaching, zero } from '@bottlify/cellar';
import { roomDenied } from '../../../system/byte-range.js';

/** Four pages of 64 KB with the head Cellar puts before them. */
const STEP = 254_976;
const GRAIN = 512;
/** The longest thing placed in spans: two to a step at the least. */
export const MOST = 128 << 10;
/** All the steps together; past it, or with no pages free, a thing has a room of the cache. */
const ALL = 1 << 30;
/** How often a thread looks for steps to let go, and how long after the last thing given. */
const LOOK_MS = 1000;
const LOOKS = 5;

/** A span's length for one of `length`: whole grains, none of them another's. @param {number} length */
const grainsOf = length=>Math.max(1, Math.ceil(length / GRAIN)) * GRAIN;

/** @typedef {Pick<import('@bottlify/cellar').MemoryHandle, 'memory' | 'spans' | 'give'>} Run */
/** @typedef {ReturnType<Run['spans']>} Spans */
/** @typedef {import('../../cache/scratch.js').Held} Held */

/** A thing's memory in a span: a `Held` of the cache's kind. @implements {Held} */
class SpanRoom {
    /** @param {Rooms} rooms @param {Spans} spans @param {number} at @param {number} length */
    constructor(rooms, spans, at, length){
        this.rooms = rooms;
        this.spans = spans;
        this.at = at;
        /** All of its grains, which a store defined again may fill. */
        this.room = rooms.viewOf(at, grainsOf(length));
        this.bytes = length === this.room.length ? this.room : this.room.subarray(0, length);
    }

    release(){
        if (this.at >= 0)
        {
            const { at } = this;
            this.at = -1;
            this.rooms.owned.unregister(this);
            this.rooms.giveBack(this.spans, at);
        }
    }

    /** @param {object} owner */
    until(owner){
        this.rooms.owned.register(owner, this, this);
    }

    /** @param {number} next @param {number} [previous] @param {boolean} [whole] */
    again(next, previous = 0, whole = false){
        const { room } = this;
        if (this.at < 0 || next > room.length
            || grainsOf(Math.max(previous, next)) * 2 < room.length)
        {
            return null;
        }
        whole || zero(room, 0, next);
        return room;
    }
}

/** A thread's spans for one kind of thing. */
class Rooms {
    /** @type {Spans | null} */
    spans = null;
    /** The things in them now, all there were, and those the cache has a room for. */
    counts = { held: 0, placed: 0, elsewhere: 0 };
    /** @type {ReturnType<typeof setInterval> | null} */
    looking = null;
    looks = 0;
    /** @type {FinalizationRegistry<SpanRoom>} */
    owned = new FinalizationRegistry(room=>room.release());

    /** @param {Run} run @param {string} name  of its pages, one to six letters */
    constructor(run, name){
        this.run = run;
        this.name = name;
    }

    /** @param {number} length @returns {SpanRoom | null}  zeros; null with no room for it */
    place(length){
        try
        {
            this.spans ??= this.run.spans(STEP, { most: ALL, name: this.name });
        }
        catch (e){
            if (!roomDenied(e))
            {
                throw e;
            }
            return null;
        }
        const at = this.spans.placeIfRoom(grainsOf(length));
        if (at < 0)
        {
            return null;
        }
        this.counts.held++;
        this.counts.placed++;
        return new SpanRoom(this, this.spans, at, length);
    }

    /** @param {number} at @param {number} length */
    viewOf(at, length){
        return new Uint8Array(bufferReaching(this.run.memory, at + length), at, length);
    }

    close(){
        const { spans } = this;
        this.spans = null;
        spans !== null && this.run.give(spans.memory.at);
    }

    /** @param {Spans} spans @param {number} at */
    giveBack(spans, at){
        this.counts.held--;
        if (this.spans !== spans)
        {
            // Closed since, and its span with them.
            return;
        }
        spans.give(at);
        this.looks = 0;
        if (this.looking === null)
        {
            this.looking = setInterval(()=>this.look(), LOOK_MS);
            /** @type {any} */ (this.looking).unref?.();
        }
    }

    /**
     * The empty steps let go, between turns: Cellar looks for them as something is placed or
     * given, and a level left leaves nothing to do either.
     */
    look(){
        const { spans } = this;
        if (this.counts.held === 0)
        {
            this.close();
        }
        else if (spans !== null)
        {
            const at = spans.placeIfRoom(1);
            at >= 0 && spans.give(at);
        }
        if (this.spans === null || ++this.looks > LOOKS)
        {
            this.looking !== null && clearInterval(this.looking);
            this.looking = null;
        }
    }
}

/** Each run's, on this thread: the contexts that share it place theirs together.
 * @type {WeakMap<object, Map<string, Rooms>>} */
const ofRuns = new WeakMap();

/**
 * @param {Run} run @param {string} name  of their pages, one to six letters a to z
 */
export function spanRooms(run, name){
    let named = ofRuns.get(run);
    named ?? ofRuns.set(run, named = new Map());
    let own = named.get(name);
    own ?? named.set(name, own = new Rooms(run, name));
    const rooms = own;
    return {
        /**
         * Memory of `length` bytes until its `release`, zeros unless the caller writes them all.
         *
         * @param {number} length @param {boolean | undefined} whole
         * @param {(length: number, whole?: boolean) => Held} elsewhere  a room of the cache, for
         *     what is long or finds no span
         * @returns {Held}
         */
        hold(length, whole, elsewhere){
            const room = length > MOST ? null : rooms.place(length);
            if (room === null)
            {
                rooms.counts.elsewhere++;
                return elsewhere(length, whole);
            }
            return room;
        },
        figures(){
            const { held, placed, elsewhere } = rooms.counts;
            const { steps = 0, bytes = 0, usedBytes = 0 } = rooms.spans?.figures() ?? {};
            return { held, placed, elsewhere, steps, bytes, usedBytes };
        },
        /** All of them given back, held or not: whoever they are for ends. */
        close: ()=>rooms.close(),
        /** The look of a second, for a test. */
        look: ()=>rooms.look(),
    };
}

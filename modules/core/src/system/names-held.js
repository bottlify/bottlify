/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The names let go of that stay in a table, past which they go. */
const IDLE_MOST = 1024;

/**
 * Values by a name that is held, let go of and soon held again: a room of the cache, a body being
 * written. The name's place stays, empty, for the next: a key set in a Map and deleted leaves some
 * 600 bytes each time in JavaScriptCore, which makes the table anew. Names are few and come back;
 * where they do not, those idle go together.
 *
 * @template T
 */
export class NamesHeld {
    constructor(){
        /** @type {Map<string, { value: T | null }>} */
        this.places = new Map();
        /** How many are held. */
        this.size = 0;
    }

    /** @param {string} name @returns {T | null} */
    get(name){
        return this.places.get(name)?.value ?? null;
    }

    /** @param {string} name @param {T} value */
    set(name, value){
        let place = this.places.get(name);
        if (place === undefined)
        {
            place = { value: null };
            this.places.set(name, place);
        }
        this.size += Number(place.value === null);
        place.value = value;
    }

    /** @param {string} name @returns {boolean}  whether it was held */
    delete(name){
        const place = this.places.get(name);
        if (place === undefined || place.value === null)
        {
            return false;
        }
        place.value = null;
        this.size--;
        if (this.places.size - this.size > IDLE_MOST)
        {
            this.sweep();
        }
        return true;
    }

    /** The idle names go. */
    sweep(){
        for (const [name, place] of this.places)
        {
            place.value === null && this.places.delete(name);
        }
    }

    /** @param {(value: T) => void} each  every value held */
    forEach(each){
        this.places.forEach(({ value })=>value !== null && each(value));
    }

    clear(){
        this.places.clear();
        this.size = 0;
    }
}

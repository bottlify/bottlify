/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A map and a set for what each of many objects keeps a few of: its interfaces, its locks.
 * V8 gives the smallest Map or Set a table of 260 bytes, and a list grown by `push` or a spread
 * room for seventeen, where most of these hold one. A list here is as long as what it holds
 * (`concat` takes no more), and is looked through one by one.
 */

/** @type {any[]} */
const NONE = [];

/** @template K, V */
export class SmallMap {
    /** Each key, then its value. @type {any[]} */
    #list = NONE;
    /** The list of the last one deleted, for the next: a resource is mapped and unmapped over
     * and over. @type {any[] | null} */
    #spare = null;

    get size(){
        return this.#list.length / 2;
    }

    /** @param {K} key */
    #at(key){
        for (let at = 0; at < this.#list.length; at += 2)
        {
            if (this.#list[at] === key)
            {
                return at;
            }
        }
        return -1;
    }

    /** @param {K} key */
    has(key){
        return this.#at(key) >= 0;
    }

    /** @param {K} key @returns {V | undefined} */
    get(key){
        const at = this.#at(key);
        return at < 0 ? undefined : this.#list[at + 1];
    }

    /** @param {K} key @param {V} value */
    set(key, value){
        const at = this.#at(key);
        if (at < 0)
        {
            if (this.#list === NONE && this.#spare !== null)
            {
                this.#spare[0] = key;
                this.#spare[1] = value;
                this.#list = this.#spare;
                this.#spare = null;
                return this;
            }
            this.#list = this.#list === NONE ? [key, value] : this.#list.concat([key, value]);
        }
        else
        {
            this.#list[at + 1] = value;
        }
        return this;
    }

    /** @param {K} key */
    delete(key){
        const at = this.#at(key);
        if (at >= 0)
        {
            if (this.#list.length === 2)
            {
                this.#spare = this.#list;
                this.#spare[0] = this.#spare[1] = undefined;
                this.#list = NONE;
                return true;
            }
            this.#list = this.#list.filter((_, index)=>index !== at && index !== at + 1);
        }
        return at >= 0;
    }

    clear(){
        if (this.#list.length === 2)
        {
            this.delete(this.#list[0]);
        }
        this.#list = NONE;
    }

    /** @param {(value: V, key: K) => void} each */
    forEach(each){
        const list = this.#list;
        for (let at = 0; at < list.length; at += 2)
        {
            each(list[at + 1], list[at]);
        }
    }

    /** As they are now: what is set or deleted meanwhile is not met. @returns {Generator<[K, V]>} */
    *[Symbol.iterator](){
        const list = this.#list;
        for (let at = 0; at < list.length; at += 2)
        {
            yield [list[at], list[at + 1]];
        }
    }

    /** @returns {Generator<K>} */
    *keys(){
        for (const [key] of this)
        {
            yield key;
        }
    }

    /** @returns {Generator<V>} */
    *values(){
        for (const [, value] of this)
        {
            yield value;
        }
    }
}

/** @template T */
export class SmallSet {
    /** @type {any[]} */
    #list = NONE;

    get size(){
        return this.#list.length;
    }

    /** @param {T} value */
    has(value){
        return this.#list.includes(value);
    }

    /** @param {T} value */
    add(value){
        if (!this.has(value))
        {
            this.#list = this.#list === NONE ? [value] : this.#list.concat([value]);
        }
        return this;
    }

    /** @param {T} value */
    delete(value){
        const held = this.has(value);
        if (held)
        {
            this.#list = this.#list.length === 1 ? NONE : this.#list.filter(one=>one !== value);
        }
        return held;
    }

    clear(){
        this.#list = NONE;
    }

    /** As they are now, as `SmallMap`'s. @returns {IterableIterator<T>} */
    [Symbol.iterator](){
        return this.#list.values();
    }
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** How far past the end of the list a key may be and lengthen it: a name a program made up lies
 * in the map. */
const STRIDE = 1024;

/**
 * What lies under small whole numbers - object names, a texture's levels - with a `Map`'s calls:
 * at its number in a list, which stays when all are taken out. A `Map` makes itself a table anew
 * when it is cleared, when its last leaves and after so many have come and gone. Nothing is
 * undefined in it, and it is walked by the number, not in the order of coming.
 *
 * @template V
 */
export class ByNumber {
    constructor(){
        /** @type {(V | undefined)[]} */
        this.near = [];
        /** Those too far for the list. @type {Map<number, V> | null} */
        this.far = null;
        this.size = 0;
    }

    /** @param {number} key @returns {V | undefined} */
    get(key){
        const value = key < this.near.length ? this.near[key] : undefined;
        return value === undefined && this.far !== null ? this.far.get(key) : value;
    }

    /** @param {number} key */
    has(key){
        return this.get(key) !== undefined;
    }

    /** @param {number} key @param {V} value */
    set(key, value){
        const { near } = this;
        if (this.get(key) === undefined)
        {
            this.size++;
        }
        if (this.far?.has(key) || !(key >= 0 && key < near.length + STRIDE))
        {
            (this.far ??= new Map()).set(key, value);
            return this;
        }
        while (near.length <= key)
        {
            near.push(undefined);
        }
        near[key] = value;
        return this;
    }

    /** @param {number} key @returns {boolean} whether there was one */
    delete(key){
        if (this.get(key) === undefined)
        {
            return false;
        }
        this.size--;
        if (key < this.near.length && this.near[key] !== undefined)
        {
            this.near[key] = undefined;
            return true;
        }
        return /** @type {Map<number, V>} */ (this.far).delete(key);
    }

    clear(){
        if (this.size > 0)
        {
            // `fill` with undefined makes the list anew in Chrome.
            for (let key = 0; key < this.near.length; key++)
            {
                this.near[key] = undefined;
            }
            this.far = null;
            this.size = 0;
        }
    }

    /**
     * @template T
     * @param {(this: T, value: V, key: number, all: this) => void} visit @param {T} [self]
     */
    forEach(visit, self){
        for (let key = 0; key < this.near.length; key++)
        {
            const value = this.near[key];
            if (value !== undefined)
            {
                visit.call(/** @type {T} */ (self), value, key, this);
            }
        }
        this.far !== null && this.forEachFar(visit, self);
    }

    /**
     * Apart, so that a closure is made only where there is one far.
     *
     * @template T
     * @param {(this: T, value: V, key: number, all: this) => void} visit @param {T} [self]
     */
    forEachFar(visit, self){
        this.far?.forEach((value, key)=>visit.call(/** @type {T} */ (self), value, key, this));
    }

    /** @returns {Generator<[number, V]>} */
    *entries(){
        for (let key = 0; key < this.near.length; key++)
        {
            const value = this.near[key];
            if (value !== undefined)
            {
                yield [key, value];
            }
        }
        yield* this.far ?? [];
    }

    /** @returns {Generator<number>} */
    *keys(){
        for (const [key] of this.entries())
        {
            yield key;
        }
    }

    /** @returns {Generator<V>} */
    *values(){
        for (const [, value] of this.entries())
        {
            yield value;
        }
    }

    [Symbol.iterator](){
        return this.entries();
    }
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every texture alive in a set of share groups, as the look for idle levels walks them and
 * asks of one: a set of them all, thousands in a game, was made at each look. One walk at a
 * time; `end` lets go of the textures and keeps the room.
 *
 * @typedef {{ textures: { objects: Map<number, any> } }} Group
 */
export class AliveTextures {
    constructor(){
        /** @type {Iterable<Group>} */
        this.groups = [];
        /** @type {any[]} */
        this.found = [];
        this.size = 0;
        this.at = 0;
        this.result = { done: false, value: /** @type {any} */ (undefined) };
        this.add = (/** @type {any} */ texture)=>{
            this.found[this.size++] = texture;
        };
    }

    /** The textures alive in `groups` now. @param {Iterable<Group>} groups */
    of(groups){
        this.end();
        this.groups = groups;
        for (const group of groups)
        {
            group.textures.objects.forEach(this.add);
        }
        return this;
    }

    /** @param {any} texture */
    has(texture){
        for (const group of this.groups)
        {
            if (group.textures.objects.get(texture.name) === texture)
            {
                return true;
            }
        }
        return false;
    }

    [Symbol.iterator](){
        this.at = 0;
        return this;
    }

    /** The one result, filled again: `for...of` reads it before it asks for the next. */
    next(){
        const { result } = this;
        result.done = this.at === this.size;
        result.value = result.done ? undefined : this.found[this.at++];
        return result;
    }

    end(){
        this.found.fill(undefined, 0, this.size);
        this.size = 0;
        this.groups = [];
    }
}

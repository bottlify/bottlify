/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The share groups already hold all live textures. Walk their maps directly
 * so even a partial walk holds no references to deleted textures.
 *
 * @typedef {{ textures: { objects: Map<number, any> } }} Group
 */
export class AliveTextures {
    /** @param {Set<Group>} groups */
    constructor(groups){
        this.groups = groups;
        // A Set iterator per lookup cost more than walking all the textures.
        this.wanted = /** @type {any} */ (null);
        this.check = (/** @type {Group} */ group)=>{
            if (this.wanted && group.textures.objects.get(this.wanted.name) === this.wanted)
            {
                this.wanted = null;
            }
        };
    }

    /** @param {any} texture */
    has(texture){
        if (!texture)
        {
            return false;
        }
        this.wanted = texture;
        this.groups.forEach(this.check);
        const found = this.wanted === null;
        this.wanted = null;
        return found;
    }

    /** @param {(texture: any) => void} visit */
    forEach(visit){
        this.groups.forEach(visitGroup, visit);
    }
}

/** @this {(texture: any) => void} @param {Group} group */
function visitGroup(group){
    group.textures.objects.forEach(this);
}

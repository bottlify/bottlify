/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What comes first after each UpdateTexture: the ring played for another reason, or something
 * that would have to wait for the call were it a record of the ring - its source let go of, locked
 * by way of the host, or sent again. By these it is known whether the record is worth making
 * (`roadmap/d3d-device-in-rust.md`). A lock the guest answers is not seen; the sending after it is.
 */

export function createUpdateFates(){
    /** How many calls of each source nothing came after yet. @type {Map<object, number>} */
    const waiting = new Map();
    const fates = { plain: 0, other: 0, played: 0, letGo: 0, locked: 0, again: 0 };
    /** @param {object} source @param {'letGo' | 'locked' | 'again'} fate */
    const ended = (source, fate)=>{
        const calls = waiting.get(source);
        if (calls !== undefined)
        {
            fates[fate] += calls;
            waiting.delete(source); // cold: once a texture sent
        }
    };
    return {
        /** One taken: `plain`, both are flat textures of one shape. @param {object} source
         * @param {boolean} plain */
        sent(source, plain){
            ended(source, 'again');
            fates[plain ? 'plain' : 'other']++;
            waiting.set(source, 1);
        },
        /** @param {object} source */
        letGo: source=>ended(source, 'letGo'),
        /** @param {object} source */
        locked: source=>ended(source, 'locked'),
        /** The ring is played for another reason. */
        played(){
            if (waiting.size > 0)
            {
                fates.played += waiting.size;
                waiting.clear(); // cold: once a texture sent
            }
        },
        fates: ()=>({ ...fates, waiting: waiting.size }), // cold: a report
    };
}

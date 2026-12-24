/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The WGSL made of a program's shader, let go of once a module is built from it: ten times
 * what else is kept of the translation, and asked for again only when a new pipeline finds no
 * living module. Then it is made anew from what it was made from, and must come out the same.
 */

import { contentName } from '../../../../system/hash.js';

/**
 * A text by its name: two lanes of its content and its length, by which `createShaderCache`
 * finds the module. Two texts of one name would share a module: about one chance in ten to
 * the twelfth for ten thousand of them.
 *
 * @typedef {Object} ShaderText
 * @property {string} name
 * @property {() => string} read  the text, made anew where it was let go of
 * @property {() => void} letGo
 */

/** The texts of one renderer. @param {(detail: string) => void} lose */
export function createShaderTexts(lose){
    const counts = { living: 0, held: 0, heldCharacters: 0, madeAnew: 0 };
    const gone = new FinalizationRegistry((/** @type {{ length: number }} */ held)=>{
        counts.living--;
        drop(held);
    });
    /** @param {{ length: number }} held  how much of the text is held, 0 once none is */
    const drop = held=>{
        if (held.length > 0)
        {
            counts.held--;
            counts.heldCharacters -= held.length;
            held.length = 0;
        }
    };

    return {
        /**
         * @param {string} text @param {() => string} make  makes it again: of values nothing
         *     writes in place, or another text comes out, which is said as a loss
         * @returns {ShaderText}
         */
        of(text, make){
            /** @type {string | null} */
            let kept = text;
            const held = { length: text.length };
            const made = {
                name: contentName(text),
                read(){
                    if (kept !== null)
                    {
                        return kept;
                    }
                    counts.madeAnew++;
                    const again = make();
                    const name = contentName(again);
                    if (name !== made.name)
                    {
                        lose(`a shader's text made anew is another (${made.name}, now ${name}):`
                            + ' what it was made from was written meanwhile');
                        made.name = name;
                    }
                    return again;
                },
                letGo(){
                    kept = null;
                    drop(held);
                },
            };
            counts.living++;
            if (held.length > 0)
            {
                counts.held++;
                counts.heldCharacters += held.length;
            }
            gone.register(made, held);
            return made;
        },
        /** Those reachable, those whose text is held and its characters, and texts made anew. */
        stats: ()=>({ ...counts }),
    };
}

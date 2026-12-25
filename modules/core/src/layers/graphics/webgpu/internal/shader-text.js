/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The WGSL made of a program's shader, let go of once it has been used: ten times what else is
 * kept of the translation. Asked for again, it is made anew from what it was made from, and
 * must come out the same.
 */

import { contentName } from '../../../../system/hash.js';

/**
 * A text by a name of its content (`contentName`), by which `createShaderCache` finds the
 * module: of ten thousand, two share one by about a chance in ten to the twelfth. `read` makes
 * it anew where it was let go of; `hold` does and keeps it until `QUIET_FRAMES` pass with no
 * other `hold`, for a text a link reads at each new pipeline or at each draw.
 *
 * @typedef {{ name: string, read: () => string, hold: () => string, letGo: () => void }}
 *     ShaderText
 */

/** The frames shown, some seconds of them, after which a text nobody held goes. */
export const QUIET_FRAMES = 300;
/** How often the texts held are looked through. */
const LOOK_FRAMES = 60;

/** The texts of one renderer. @param {(detail: string) => void} lose */
export function createShaderTexts(lose){
    const counts = { living: 0, held: 0, heldCharacters: 0, madeAnew: 0 };
    let shown = 0;
    /** The texts asked to be kept, and the frame each was last. @type {Map<ShaderText, number>} */
    const warm = new Map();
    const gone = new FinalizationRegistry((/** @type {{ length: number }} */ held)=>{
        counts.living--;
        weigh(held, 0);
    });
    /** @param {{ length: number }} held  how much of a text is held @param {number} length */
    const weigh = (held, length)=>{
        counts.held += Number(length > 0) - Number(held.length > 0);
        counts.heldCharacters += length - held.length;
        held.length = length;
    };

    return {
        /**
         * @param {string} text @param {object} source  what it is made of, held weakly: through
         *     its text alone, a shader would outlive its release
         * @param {(source: any) => string} make  makes it again: of values nothing writes in
         *     place, or another text comes out, which is said as a loss
         * @returns {ShaderText}
         */
        of(text, source, make){
            /** @type {string | null} */
            let kept = text;
            const held = { length: 0 };
            const from = new WeakRef(source);
            const made = {
                name: contentName(text),
                read(){
                    if (kept !== null)
                    {
                        return kept;
                    }
                    const still = from.deref();
                    if (still === undefined)
                    {
                        const detail = `a shader's text (${made.name}) is asked for after the`
                            + ' shader is gone: what it was for is not drawn';
                        lose(detail);
                        throw new Error(detail);
                    }
                    counts.madeAnew++;
                    const again = make(still);
                    const name = contentName(again);
                    if (name !== made.name)
                    {
                        lose(`a shader's text made anew is another (${made.name}, now ${name}):`
                            + ' what it was made from was written meanwhile');
                        made.name = name;
                    }
                    return again;
                },
                hold(){
                    kept = made.read();
                    weigh(held, kept.length);
                    warm.set(made, shown);
                    return kept;
                },
                letGo(){
                    kept = null;
                    weigh(held, 0);
                    warm.delete(made);
                },
            };
            counts.living++;
            weigh(held, text.length);
            gone.register(made, held);
            return made;
        },
        /** A frame was shown: those nobody held for long go. */
        frameShown(){
            shown++;
            if (shown % LOOK_FRAMES === 0)
            {
                warm.forEach((at, text)=>{
                    if (shown - at >= QUIET_FRAMES)
                    {
                        text.letGo();
                    }
                });
            }
        },
        /** Those reachable, those whose text is held and its characters, and texts made anew. */
        stats: ()=>({ ...counts }),
    };
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How a program's shaders are used: of those it made how many it drew with, in how many texts
 * each (the state a draw is made in goes into the text), which text came first, and how long
 * after its making. Whether a text could be compiled as the shader is made is read off it.
 */

/** The first texts named in the report. */
const NAMED = 5;

/** @param {number[]} values */
const middle = values=>{
    const sorted = [...values].sort((a, b)=>a - b);
    return sorted.length === 0 ? null : sorted[sorted.length >> 1];
};

/** @param {() => number} [now] */
export function createShaderUse(now = ()=>performance.now()){
    /** Each kind's shaders drawn with, by their first text's making. */
    const kinds = {
        vertex: { drawn: 0, texts: 0, most: 0, leads: /** @type {number[]} */ ([]),
            first: /** @type {Map<string, number>} */ (new Map()) },
        pixel: { drawn: 0, texts: 0, most: 0, leads: /** @type {number[]} */ ([]),
            first: /** @type {Map<string, number>} */ (new Map()) },
    };
    /** Texts by shader. @type {WeakMap<object, number>} */
    const texts = new WeakMap();
    return {
        /**
         * A text of `shader` was made for a draw.
         *
         * @param {'vertex' | 'pixel'} kind @param {{ madeAt?: number }} shader
         * @param {string} tag  the state it was made for
         */
        translated(kind, shader, tag){
            const of = kinds[kind];
            const count = (texts.get(shader) ?? 0) + 1;
            texts.set(shader, count);
            of.texts++;
            of.most = Math.max(of.most, count);
            if (count > 1)
            {
                return;
            }
            of.drawn++;
            of.first.set(tag, (of.first.get(tag) ?? 0) + 1);
            if (shader.madeAt !== undefined)
            {
                of.leads.push(now() - shader.madeAt);
            }
        },
        report(){
            return Object.fromEntries(Object.entries(kinds).map(([kind, of])=>[kind, {
                drawn: of.drawn,
                texts: of.texts,
                most: of.most,
                firstKinds: of.first.size,
                first: [...of.first].sort(([, a], [, b])=>b - a).slice(0, NAMED),
                leadMs: middle(of.leads),
                within100: of.leads.filter(ms=>ms < 100).length,
            }]));
        },
    };
}

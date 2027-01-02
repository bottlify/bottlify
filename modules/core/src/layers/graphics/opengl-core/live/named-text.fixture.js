/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every shader named by its source is made again of the name alone: as it is made, the state being
 * what it was made in, and at the end, whatever the state is by then. A device of Node's tests and
 * of a page's gates alike takes this.
 *
 * @param {any} device
 */
export function namesHeld(device){
    /** @type {Set<(source: string) => string | null>} */
    const makers = new Set();
    /** @type {Map<string, string>} */
    const texts = new Map();
    const came = new Set();
    /** Shaders with no name of a source, and those made again with no program left. */
    const counts = { named: 0, unnamed: 0, again: 0, gone: 0, longest: 0 };
    const sources = (/** @type {string} */ by, /** @type {any} */ textOf)=>{
        makers.add(textOf);
        return { came: (/** @type {string} */ name)=>void came.add(name),
            end: ()=>void makers.delete(textOf) };
    };
    device.sources = sources;
    /** @param {string} source @param {string} code @param {boolean} now */
    const holds = (source, code, now)=>{
        const made = [...makers].map(make=>make(source)).filter(text=>text !== null);
        made.length > 0 ? counts.again++ : counts.gone++;
        if (made.some(text=>text !== code) || (now && made.length === 0))
        {
            throw new Error(`a shader is not made again of its name ${source}:\n${
                made.find(text=>text !== code)}\nfor\n${code}`);
        }
    };
    const { createShaderModule } = device;
    device.createShaderModule = (/** @type {any} */ asked)=>{
        const { source, code } = asked;
        counts[source ? 'named' : 'unnamed']++;
        // Where a list of pipelines is at the device its sources are that one's.
        if (source && device.sources === sources)
        {
            counts.longest = Math.max(counts.longest, source.length);
            holds(source, code, true);
            const other = (texts.get(source) ?? code) !== code;
            const untold = JSON.parse(source).slice(0, -1).find((/** @type {string} */ name)=>
                !came.has(name));
            if (other || untold)
            {
                throw new Error(`${source}: ${other ? 'two texts' : `${untold} was not told of`}`);
            }
            texts.set(source, code);
        }
        return createShaderModule.call(device, asked);
    };
    return { counts, held(){
        texts.forEach((code, source)=>holds(source, code, false));
    } };
}

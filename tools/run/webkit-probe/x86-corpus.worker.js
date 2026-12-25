/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The page's worker: one part of a corpus, one way (`x86-corpus.part.js`). */

import { expandX86Corpus } from '../../../modules/cork/src/testing/x86-corpus.js';
import { placeTestWorkspace } from '../../../modules/cork/src/testing/workspace.fixture.js';
import { runPart } from './x86-corpus.part.js';

/** The part last asked for, and its cases: the ways of one corpus take the same. */
const kept = { of: '', cases: /** @type {any[]} */ ([]) };

/**
 * @param {string} name @param {{ part: number, of: number, every: number, first: number,
 *     last: number }} which  of the cases from `first` to `last` each `every`-th, this part of them
 */
async function corpusOf(name, { part, of, every, first, last }){
    const asked = [name, part, of, every, first, last].join();
    if (kept.of === asked)
    {
        return kept.cases;
    }
    // Read as bytes: a server that names it gzip has the browser unpack it on the way.
    let bytes = new Uint8Array(await (await fetch(`${name}.json.gz`)).arrayBuffer());
    if (bytes[0] === 0x1f && bytes[1] === 0x8b)
    {
        bytes = new Uint8Array(await new Response(new Blob([bytes]).stream()
            .pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    }
    kept.cases = [];
    kept.cases = expandX86Corpus(bytes, index=>index >= first && index <= last
        && index % every === 0 && index / every % of === part);
    kept.of = asked;
    return kept.cases;
}

const ready = placeTestWorkspace();
globalThis.onmessage = async(/** @type {MessageEvent<any>} */ { data })=>{
    const { corpus, way, calls, ...which } = data;
    const { part } = which;
    try
    {
        await ready;
        const cases = await corpusOf(corpus, /** @type {any} */ (which));
        const told = await runPart(cases, way, { calls,
            known: corpus === 'x86-corpus' ? undefined : [],
            progress: done=>postMessage({ part, done }) });
        postMessage({ part, told });
    }
    catch (e){
        const { message, stack } = /** @type {Error} */ (e);
        // WebKit's stack has no message in it.
        postMessage({ part, failed: `${message}\n${stack}` });
    }
};

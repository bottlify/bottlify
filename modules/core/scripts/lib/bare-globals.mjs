/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A use of the host's `performance` by its own name, in minified code: the build's constant
 * (`host-globals.js`) has a short one. */
const BARE = /(?<![\w$.])performance(?=\.[a-zA-Z]+\()/g;

/**
 * The bundles that ask the global object for the clock at each use, and how often each does so:
 * none is to, and a build option that lost the constant would say nothing.
 *
 * @param {Map<string, string>} bundles  each file's text by its name, minified
 * @returns {string[]}
 */
export const bareGlobals = bundles=>[...bundles].flatMap(([name, text])=>{
    const uses = text.match(BARE)?.length ?? 0;
    return uses > 0 ? [`${name}: ${uses} uses of the global performance`] : [];
});

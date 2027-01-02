/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What of the references in JavaScript a package may not carry. A program is translated by the Rust
 * and interpreted by the wasm, so the translator, the interpreter and the decoder in JavaScript are
 * no part of it; nor is the renderer of Direct3D 7 to 9 the one in Rust is held to. Told by the
 * bytes the build wrote of each module, whichever file they went into: an import that brings one
 * back stops the build.
 */

/** The modules that are one of them: cork's three, and the renderer. */
const REFERENCE = new RegExp('(?:^|/)(cork/src/(?:(?:emit|decode)/.+'
    + '|(?:interp|interp64|fast|ir|ir64|ir-\\w+'
    + '|region|region-module|region-switch\\w*)\\.js)'
    + '|core/src/layers/graphics/(?:d3d8/render|d3d9/values-in-script\\.fixture|remote/plays-d3d|d3d10/(?:render|geometry'
    + '|linked-passes|draw-records|pipeline-description|pipeline-key|pipeline\\.fixture))\\.js)$');

/** Names and widths others go by too: no code of a decoder. */
const KEPT = new Set(['cork/src/decode/flag-bits.js', 'cork/src/decode/mode.js']);

/** Those still carried and not meant to be, with who asks for them: each goes from here with the
 * last that does. @type {Record<string, string>} */
export const OWED = Object.fromEntries(['bases', 'calls', 'exit-vectors', 'flags', 'hash-slot',
    'helper-imports', 'helpers', 'math-imports', 'module', 'module-options', 'page-helpers',
    'width', 'workspace', 'x87-helpers'].map(name=>[`cork/src/emit/${name}.js`,
    'the helpers regions call are still made in JavaScript as a run begins']));

/**
 * What is wrong with what a package carries, and what it owes.
 *
 * @param {Map<string, number>} held  bytes written, by module
 * @param {Record<string, string>} [owed]
 * @returns {{ problems: string[], owes: string[] }}
 */
export function carried(held, owed = OWED){
    /** @type {Map<string, number>} */
    const found = new Map();
    for (const [path, bytes] of held)
    {
        const name = REFERENCE.exec(path.replaceAll('\\', '/'))?.[1];
        if (name !== undefined && bytes > 0 && !KEPT.has(name))
        {
            found.set(name, bytes);
        }
    }
    return {
        problems: [
            ...held.size === 0 ? ['nothing was told of what the build wrote'] : [],
            ...[...found].filter(([name])=>!(name in owed)).map(([name, bytes])=>
                `${name}: ${bytes} bytes of it, a reference no package runs`),
            ...Object.keys(owed).filter(name=>!found.has(name)).map(name=>
                `${name}: carried no more, take it from OWED`)],
        owes: [...found].filter(([name])=>name in owed).map(([name, bytes])=>
            `${name}: ${bytes} bytes, as ${owed[name]}`),
    };
}

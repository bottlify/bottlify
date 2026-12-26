/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What of cork's JavaScript a package may carry. Its programs are translated by the Rust and
 * interpreted by the wasm, so the translator, the interpreter and the decoder in JavaScript, the
 * references those are held to, are no part of it. Told by the bytes the build wrote of each
 * module, whichever file they went into: an import that brings one back stops the build.
 */

/** Cork's modules that are one of the three. */
const REFERENCE = new RegExp('(?:^|/)cork/src/((?:emit|decode)/.+'
    + '|(?:interp|interp64|fast|ir|ir64|ir-\\w+'
    + '|region|region-module|region-switch\\w*)\\.js)$');

/** Those beside the translator that every run has: the helpers its regions call are made as a run
 * begins, whoever translates, and so are their names, widths and places. */
const KEPT = new Set(['bases', 'calls', 'exit-vectors', 'flags', 'hash-slot', 'helper-imports',
    'helpers', 'math-imports', 'module', 'module-options', 'page-helpers', 'width', 'workspace',
    'x87-helpers'].map(name=>`emit/${name}.js`));

/** Those still carried and not meant to be, with who asks for them: each goes from here with the
 * last that does. @type {Record<string, string>} */
export const OWED = Object.fromEntries(['decoder', 'flag-bits', 'flag-word', 'mode', 'table']
    .map(name=>[`decode/${name}.js`,
        'the look at a routine\'s frames (`routine-frames`) decodes by it']));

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
                `cork/src/${name}: ${bytes} bytes of it, a reference no package runs`),
            ...Object.keys(owed).filter(name=>!found.has(name)).map(name=>
                `cork/src/${name}: carried no more, take it from OWED`)],
        owes: [...found].filter(([name])=>name in owed).map(([name, bytes])=>
            `cork/src/${name}: ${bytes} bytes, as ${owed[name]}`),
    };
}

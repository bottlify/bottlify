/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The place a call of `map-keys.preload.mjs`'s functions came from, out of a stack's text.
 */

/**
 * @param {string} stack @param {string} counter  the counter's own URL
 * @returns {string}  the function and its file from the package on, `new Map` for a list given
 *     to one as it is made
 */
export function placeOf(stack, counter){
    let made = '';
    for (const line of stack.split('\n').slice(1))
    {
        if (line.includes(counter))
        {
            continue;
        }
        const built = /at new (Map|Set) \(<anonymous>\)/.exec(line);
        if (built)
        {
            made = `new ${built[1]} < `;
            continue;
        }
        const at = /at (?:(.*) \()?(?:file:\/\/)?(.*?):(\d+):\d+\)?$/.exec(line);
        if (at)
        {
            const path = at[2].replace(/^.*\/(modules|tools|cellar[^/]*|k-[^/]*)\//,
                (_, root)=>(/^(modules|tools)$/.test(root) ? `${root}/` : 'cellar/'));
            return `${made}${at[1] ?? '(anonymous)'} ${path}:${at[3]}`;
        }
    }
    return `${made}(no script)`;
}

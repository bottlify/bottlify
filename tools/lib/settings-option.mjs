/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The engine's settings as a command line gives them (`--cork-config JSON` and its like): JSON,
 * where a number may also be `Infinity`, which JSON has no word for. A setting the engine of this
 * tree does not have, or a value it does not take, stops the tool: a run with a name misspelt, or
 * of another branch, measures something else and says nothing of it.
 */

import { optionProblems } from '../../modules/core/src/option-shapes.js';
import { settingProblems } from '../../modules/cork/src/runtime/setting-shapes.js';

/** What stands for a number JSON has not, in a text no setting has. */
const MARK = 'number that is no JSON: ';

/** @param {string} text @returns {any} */
export const parseSettings = text=>JSON.parse(
    text.replace(/"(?:[^"\\]|\\.)*"|-?\bInfinity\b/g, found=>
        (found.startsWith('"') ? found : JSON.stringify(MARK + found))),
    (_key, value)=>(typeof value === 'string' && value.startsWith(MARK)
        ? Number(value.slice(MARK.length)) : value));

/** A value as `parseSettings`, and JavaScript, read it back. @param {unknown} value */
export const settingsText = value=>JSON.stringify(value, (_key, held)=>
    (typeof held === 'number' && !Number.isFinite(held) && !Number.isNaN(held)
        ? MARK + held : held)).replaceAll(new RegExp(`"${MARK}(-?Infinity)"`, 'g'), '$1');

/** By flag, what is wrong with what it gave.
 * @type {Record<string, (given: unknown) => string[]>} */
const PROBLEMS = {
    '--cork-config': settingProblems,
    '--cork': settingProblems,
    '--graphics': graphics=>optionProblems({ graphics }),
    '--cpu-config': cpu=>optionProblems({ cpu }),
    '--win32-config': win32=>optionProblems({ win32 }),
    '--graphics-config': graphics=>optionProblems({ graphics }),
    '--audio-config': audio=>optionProblems({ audio }),
};

/**
 * What a flag gives, null without it.
 *
 * @param {string[]} argv @param {string} flag  one of those above
 * @returns {any}
 */
export function settingsOf(argv, flag){
    const at = argv.indexOf(flag);
    if (at < 0)
    {
        return null;
    }
    /** @type {any} */
    let given;
    try
    {
        given = parseSettings(argv[at + 1]);
    }
    catch (e){
        throw new Error(`${flag} ${argv[at + 1]}: ${/** @type {Error} */ (e).message}`,
            { cause: e });
    }
    const wrong = PROBLEMS[flag](given);
    if (wrong.length > 0)
    {
        throw new Error(`${flag}: ${wrong.join('; ')}`);
    }
    return given;
}

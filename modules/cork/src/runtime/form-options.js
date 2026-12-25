/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How a runtime forms its regions, and that in the store's keys: the same bytes cut otherwise
 * are right for each other but not what was asked for, and an arm of a measurement that took the
 * other arm's regions would show no difference.
 */

import { MODE_64 } from '../decode/decoder.js';
import { digestOfText } from '../hash.js';
import { RUNTIME_HELPERS, routineHelper } from '../helpers.js';
import { DEFAULTS } from './settings.js';

/** @typedef {ReturnType<typeof import('./settings.js').runtimeSettings>} Settings */

/**
 * What `formRegion` is given, the same on this thread, in a batch and in a relink - and
 * `exitKinds`, which the emitter takes (`planPaths`): it cuts the same code otherwise too.
 * @param {Settings} settings @param {import('./state.js').EngineEnv['layout']} layout
 */
export function formOptionsOf(settings, layout){
    return { maxBlocks: settings.maxRegionBlocks, leafCalls: settings.leafCalls,
        leafBytes: settings.leafBytes, formDepth: settings.formDepth,
        coldReach: settings.coldReach,
        // Long mode's code formed as long mode's, the shared emitter's own cuts in it.
        ...layout.bits === 64 ? { mode: MODE_64, exitKinds: settings.longExitKinds } : {},
        // A space's import slots past 4 GiB are not checked as a call through one runs.
        ...layout.space !== undefined ? { slotHelpers: false } : {},
        // The dictionary's functions formed as what they do (`emit/crt.js`), or
        // none; a list of entries in place of the dictionary is a test's.
        ...settings.helpers === true || settings.helpers === undefined
            ? settings.helpersAlso === undefined ? {}
                : { helpers: [...RUNTIME_HELPERS, ...settings.helpersAlso.map(routineHelper)] }
            : { helpers: settings.helpers } };
}

/**
 * The options that are not what the defaults give, as the keys name them: empty where all are,
 * whose regions stores hold under keys without a name. A list by its digest, for the key
 * stands in every record.
 * @param {ReturnType<typeof formOptionsOf>} options
 * @param {import('./state.js').EngineEnv['layout']} layout
 */
export function formingKey(options, layout){
    /** @type {Record<string, unknown>} */
    const usual = formOptionsOf(/** @type {Settings} */ (DEFAULTS), layout);
    return Object.entries(options).filter(([name, value])=>value !== usual[name])
        .map(([name, value])=>`-${name}${Array.isArray(value)
            ? digestOfText(value.map(({ does, hash })=>`.${does}${hash}`).join('')) : value}`)
        .join('');
}

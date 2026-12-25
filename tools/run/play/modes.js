/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The engine's run modes by name, one table for the player
 * (`tools/run/play/index.html`, `?mode=` or `bottlifyMode()` in the console) and
 * the browser harness (`tools/run/game.mjs --mode`), so that a run on a
 * person's machine and one an agent makes are the same configuration when
 * they carry the same name.
 *
 * A mode is what `createApp` is given beyond the bottle: `cores` (`cpu.cores`),
 * the program's threads on that many executors at once, and `cork`, the
 * translator's settings (`EngineConfig`). `default` is the configuration every
 * program runs with when nobody chooses.
 */

/**
 * @typedef {Object} Mode
 * @property {string} what            One line on what the mode is for.
 * @property {number} [cores]
 * @property {Record<string, unknown>} [cork]
 */

/** @type {Record<string, Mode>} */
export const MODES = {
    default: { what: 'the cores the host allows, the translator as shipped: what every program'
        + ' runs with' },
    multi2: { what: 'two cores: threads ready together run at once', cores: 2 },
    multi: { what: 'three cores', cores: 3 },
    multi4: { what: 'four cores', cores: 4 },
    checked: { what: 'translated reads test their pages from the start, not from the first fault',
        cork: { checkReads: true } },
};

/**
 * The mode a name stands for.
 *
 * @param {string | null | undefined} name
 * @returns {Mode & { name: string }}
 */
export function modeOf(name){
    const key = name || 'default';
    const mode = MODES[key];
    if (!mode)
    {
        throw new Error(`no mode "${key}"; modes: ${Object.keys(MODES).join(', ')}`);
    }
    return { name: key, ...mode };
}

/**
 * `AppOptions.cache.hotMost` from MiB by space, as a person writes it: `{"blocks":16}`.
 *
 * @param {Record<string, number>} mib
 * @returns {Record<string, number>}
 */
export function hotBytesOf(mib){
    return Object.fromEntries(Object.entries(mib).map(([space, most])=>{
        if (!(most > 0))
        {
            throw new Error(`the most of ${space} in memory is not a number of MiB: ${most}`);
        }
        return [space, most * 1048576];
    }));
}

/** The parameters of a page's address that set a run, past those that name what is played. */
const SETTINGS = ['mode', 'cores', 'executors', 'memory', 'cacheHot', 'cork', 'translationStore',
    'drive', 'graphics', 'concurrency'];

/**
 * What a run is measured under, from a page's address: a named `mode`, and past it, each over the
 * mode's own, `cores=3`, the program's threads on three executors at once (`cpu.cores`;
 * `executors=3` reads the same); `memory=512`, its RAM in MiB; `cacheHot={"blocks":16}`, MiB of a
 * space of the run's cache in memory at most; `cork={"checkReads":true}`, the translator's
 * settings; `translationStore=0`, no translation kept or read; `drive=0`, host calls written as
 * steps run through promises (`driveGuestCalls`); `graphics=canvas`, `pixels` or `off`, where
 * frames are drawn and shown; `concurrency=2`, every process in a worker of its own.
 *
 * @param {URLSearchParams} query
 * @param {string[]} [others]  the names the page reads itself; any other is refused, as a run
 *     that did not have what it was asked for is told for one that had
 * @returns {{ mode: Mode & { name: string }, cores?: number, cork: Record<string, unknown>,
 *     options: Record<string, any> }}  `options`: createApp's, the translator's settings among them
 */
export function settingsOf(query, others = []){
    const unknown = [...query.keys()].filter(name=>![...SETTINGS, ...others].includes(name));
    if (unknown.length > 0)
    {
        throw new Error(`no setting "${unknown.join('", "')}"; there are: ${SETTINGS.join(', ')}`);
    }
    const mode = modeOf(query.get('mode'));
    const number = (/** @type {string} */ name)=>{
        const value = Number(query.get(name) ?? 0);
        if (!(value >= 0))
        {
            throw new Error(`${name}=${query.get(name)} is no number`);
        }
        return value;
    };
    const cores = number('cores') || number('executors') || mode.cores;
    const [memory, concurrency] = [number('memory'), number('concurrency')];
    const [cacheHot, graphics] = [query.get('cacheHot'), query.get('graphics')];
    const cork = { ...mode.cork, ...JSON.parse(query.get('cork') ?? '{}'),
        ...query.get('translationStore') === '0' ? { store: null } : {} };
    return { mode, cores, cork, options: {
        ...cores ? { cpu: { cores } } : {},
        ...memory ? { memorySize: memory * 1048576 } : {},
        ...cacheHot ? { cache: { hotMost: hotBytesOf(JSON.parse(cacheHot)) } } : {},
        ...Object.keys(cork).length > 0 ? { cork: { config: cork } } : {},
        ...query.get('drive') === '0' ? { driveGuestCalls: false } : {},
        ...concurrency ? { concurrency } : {},
        ...graphics ? { device: { graphicsWorker: graphics === 'off' ? false : graphics } } : {},
    } };
}

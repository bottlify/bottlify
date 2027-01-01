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
 * @property {string} [address]  What it sets by the names an address has (`settingsOf`).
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
    // bottlify-ui 1ceaa35, src/engine/run-options.js and src/settings.js, nothing set by hand. The
    // desktop's picture and the media decoder, which are the launcher's own, are not here.
    launcher: { what: 'what the launcher hands createApp for a bottle nobody has set up',
        address: 'concurrency=2&windows=auto&gpu=host&machine=x86&driverRules=current&maxFps=60'
            + '&quantum=100000&prefetch=0&screen=1024x768&sound=1&network=1' },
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
const SETTINGS = ['mode', 'cores', 'executors', 'placement', 'memory', 'cacheHot', 'cork',
    'translationStore', 'drive', 'graphics', 'concurrency', 'windows', 'gpu', 'machine', 'driverRules', 'maxFps',
    'quantum', 'prefetch', 'screen', 'sound', 'network', 'rust', 'shown'];

/**
 * What a run is measured under, from a page's address: a named `mode`, and past it, each over the
 * mode's own, `cores=3`, the program's threads on three executors at once (`cpu.cores`;
 * `executors=3` reads the same); `placement=beside`, where they run (`cpu.placement`);
 * `memory=512`, its RAM in MiB; `cacheHot={"blocks":16}`, MiB of a
 * space of the run's cache in memory at most; `cork={"checkReads":true}`, the translator's
 * settings; `translationStore=0`, no translation kept or read; `drive=0`, host calls written as
 * steps run through promises (`driveGuestCalls`); `graphics=canvas`, `pixels` or `off`, where
 * frames are drawn and shown; `shown=bitmap` or `canvas`, how the page's canvas has them
 * (`device.shownBy`); `concurrency=2`, every process in a worker of its own;
 * `windows`, `gpu` (`gpuProfile`), `machine`, `driverRules`, `maxFps` and `quantum` as createApp
 * has them; `screen=1024x768`, the display; `prefetch=0`, no copy of the bundle in the background;
 * `rust=1`, `opengl`, `direct3d` or `direct3d9`, what is drawn in Rust (`graphics.rust`);
 * `sound=0|1` and `network=0|1`, which are the page's to open (`sound`, `network` of the answer).
 *
 * @param {URLSearchParams} asked
 * @param {string[]} [others]  the names the page reads itself; any other is refused, as a run
 *     that did not have what it was asked for is told for one that had
 * @returns {{ mode: Mode & { name: string }, cores?: number, cork: Record<string, unknown>,
 *     options: Record<string, any>, mount: Record<string, any>, sound?: boolean,
 *     network?: boolean }}  `options`: createApp's, the translator's settings among them;
 *     `mount`: its bundle's
 */
export function settingsOf(asked, others = []){
    const unknown = [...asked.keys()].filter(name=>![...SETTINGS, ...others].includes(name));
    if (unknown.length > 0)
    {
        throw new Error(`no setting "${unknown.join('", "')}"; there are: ${SETTINGS.join(', ')}`);
    }
    const mode = modeOf(asked.get('mode'));
    const query = new URLSearchParams(mode.address);
    asked.forEach((value, name)=>query.set(name, value));
    const number = (/** @type {string} */ name)=>{
        const value = Number(query.get(name) ?? 0);
        if (!(value >= 0))
        {
            throw new Error(`${name}=${query.get(name)} is no number`);
        }
        return value;
    };
    const cores = number('cores') || number('executors') || mode.cores;
    const placement = asked.get('placement');
    if (placement !== null && !['spread', 'concentrate', 'beside'].includes(placement))
    {
        throw new Error(`placement=${placement} is none of spread, concentrate, beside`);
    }
    const [memory, concurrency] = [number('memory'), number('concurrency')];
    /** Whether a parameter is on, undefined where it is not said. @param {string} name */
    const on = name=>(query.has(name) ? query.get(name) !== '0' : undefined);
    const [, width, height] = /^(\d+)x(\d+)$/.exec(query.get('screen') ?? '') ?? [];
    if (query.has('screen') && !width)
    {
        throw new Error(`screen=${query.get('screen')} is no size (1024x768)`);
    }
    /** @param {string} name @param {string} [option]  createApp's name for it */
    const text = (name, option = name)=>(query.get(name) ? { [option]: query.get(name) } : {});
    const [cacheHot, graphics] = [query.get('cacheHot'), query.get('graphics')];
    const rust = on('rust') ? query.get('rust') : null;
    if (rust && !['1', 'opengl', 'direct3d', 'direct3d9'].includes(rust))
    {
        throw new Error(`rust=${rust} is none of 1, opengl, direct3d, direct3d9`);
    }
    const shown = query.get('shown');
    if (shown && !['bitmap', 'canvas'].includes(shown))
    {
        throw new Error(`shown=${shown} is none of bitmap, canvas`);
    }
    const cork = { ...mode.cork, ...JSON.parse(query.get('cork') ?? '{}'),
        ...query.get('translationStore') === '0' ? { store: null } : {} };
    const prefetch = on('prefetch');
    return { mode, cores, cork, sound: on('sound'), network: on('network'),
        mount: prefetch === undefined ? {} : { prefetch }, options: {
            ...cores || placement ? { cpu: { ...cores ? { cores } : {},
                ...placement ? { placement } : {} } } : {},
            ...memory ? { memorySize: memory * 1048576 } : {},
            ...cacheHot ? { cache: { hotMost: hotBytesOf(JSON.parse(cacheHot)) } } : {},
            ...Object.keys(cork).length > 0 ? { cork: { config: cork } } : {},
            ...query.get('drive') === '0' ? { driveGuestCalls: false } : {},
            ...concurrency ? { concurrency } : {},
            ...text('windows'), ...text('gpu', 'gpuProfile'), ...text('machine'),
            ...query.has('driverRules') || rust ? { graphics: { ...text('driverRules'),
                ...rust ? { rust: rust === '1' ? true : rust } : {} } } : {},
            ...query.has('maxFps') ? { maxFps: number('maxFps') } : {},
            ...query.has('quantum') ? { quantum: number('quantum') } : {},
            ...width ? { screen: { width: Number(width), height: Number(height),
                bitsPerPixel: 32 } } : {},
            ...graphics || shown ? { device: { ...text('shown', 'shownBy'),
                ...graphics ? { graphicsWorker: graphics === 'off' ? false : graphics }
                    : {} } } : {},
        } };
}

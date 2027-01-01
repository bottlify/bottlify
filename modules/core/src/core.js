/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { roomDenied } from './system/byte-range.js';
import { makeScopedHost } from './system/host.js';
import { ModuleRegistry } from './system/registry.js';
import { LAYER_NAMES, bringLayers } from './layers/index.js';
import { normalizeConfig } from './system/config.js';

/**
 * Whether a report wanted a page that is not in memory: it reads what is there alone (the cpu
 * layer's `look`), or one the disk never gave back (`inPage`), and is most wanted then.
 *
 * @param {unknown} e
 */
const wantsMemory = e=>/** @type {any} */ (e)?.name === 'NotInMemory'
    || /** @type {any} */ (e)?.inPage !== undefined;
/**
 * The figures `names` of a layer. A layer gives one that reads the program's memory as a getter:
 * where its page is out it is left out and named in `issues`, and the layer's others are told.
 *
 * @param {Record<string, any>} from @param {string[]} names @param {string[]} issues
 */
function readable(from, names, issues){
    /** @type {Record<string, any>} */
    const read = {};
    for (const name of names)
    {
        try
        {
            read[name] = from[name];
        }
        catch (e){
            if (!wantsMemory(e))
            {
                throw e;
            }
            issues.push(`${name}: not read: ${/** @type {Error} */ (e).message}`);
        }
    }
    return read;
}

/**
 * Assembles the engine's module graph from a configuration.
 *
 * This is internal machinery, not the package's product API: it decides which
 * layers exist in this build and in what order they come up. What a consumer
 * eventually holds is an application controller built on top of this - run,
 * pause, attach a log sink - and that surface lands with the delivery phase.
 *
 * @param {Record<string, unknown>} [config] Map `module name -> boolean | object`.
 *        See system/config.js.
 * @param {import("./system/contract.js").BottlifyModule[]} [modules] The layers to plan from;
 *        the build's own unless a test brings stubs. Of those, one switched off is not
 *        brought.
 * @returns {Promise<import("./system/contract.js").CoreInstance>}
 */
export async function assembleModules(config = {}, modules = undefined){
    const registry = modules ? new ModuleRegistry(modules)
        : new ModuleRegistry(await bringLayers([...normalizeConfig(config, LAYER_NAMES)]
            .filter(([, { enabled }])=>enabled).map(([name])=>name)), LAYER_NAMES);
    const plan = registry.resolve(config);

    /** @type {Map<string, import("./system/contract.js").ModuleApi>} */
    const apis = new Map();

    /**
     * Disposes the given entries last-first, each one even when another throws.
     *
     * @param {typeof plan} entries
     * @returns {Promise<{ causes: unknown[], said: string[] }>}  what was thrown, and whose
     */
    async function disposeReverse(entries){
        const causes = [];
        /** Each that failed and why, for the one line most readers see. @type {string[]} */
        const said = [];
        for (const entry of [...entries].reverse())
        {
            try
            {
                await entry.module.dispose();
            }
            catch (e){
                causes.push(e);
                said.push(`${entry.name} (${e instanceof Error ? e.message : String(e)})`);
            }
        }
        return { causes, said };
    }

    /** @type {typeof plan} */
    const created = [];
    for (const entry of plan)
    {
        try
        {
            const allowedNames = new Set([entry.name, ...entry.module.requires]);
            const host = makeScopedHost(entry.name, allowedNames, apis);
            const api = await entry.module.create(entry.config, host);
            host.provide(entry.name, api);
            created.push(entry);
        }
        catch (e){
            // The creation error is the caller's; a rollback failure must not replace it.
            await disposeReverse(created);
            // Cellar knows the requested byte count. Only the assembler
            // knows which module requested it.
            if (e instanceof Error && roomDenied(e))
            {
                e.message = entry.name + ': ' + e.message;
            }
            throw e;
        }
    }

    /**
     * The teardown under way, once begun: a second dispose - the process's own
     * and the run's ending every process it stands - waits for the first
     * rather than taking down modules already halfway gone.
     *
     * @type {Promise<void> | null}
     */
    let disposing = null;

    /** @type {import("./system/contract.js").CoreInstance} */
    return {
        modules: plan.map(entry=>entry.module),
        api(name){
            const api = apis.get(name);
            if (api === undefined)
            {
                throw new Error(`Module "${name}" is not part of this build`);
            }
            return api;
        },
        /**
         * Every module's table, or the one module's named: what each counts, and `whole` with
         * what it has to walk for (`ModuleDiagnostics.whole`).
         *
         * @param {string | null} [only] @param {boolean} [whole]
         */
        diagnostics(only = null, whole = false){
            return plan.filter(entry=>only === null || entry.module.name === only)
                .map(entry=>{
                    try
                    {
                        const { whole: rest, metrics = {}, ...table } = entry.module.diagnostics();
                        const walked = whole && rest !== undefined ? rest() : {};
                        // One the walk answers is not read twice: reading may ask another thread.
                        const counted = Object.keys(metrics).filter(name=>!(name in walked));
                        /** @type {string[]} */
                        const issues = [];
                        const walks = readable(walked, Object.keys(walked), issues);
                        const told = { ...table, metrics: { ...readable(metrics, counted, issues),
                            ...walks } };
                        return issues.length === 0 ? told
                            : { ...told, issues: [...told.issues ?? [], ...issues] };
                    }
                    catch (e){
                        // One that reads the program's memory outside a figure of its own.
                        if (!wantsMemory(e))
                        {
                            throw e;
                        }
                        const { name, version } = entry.module;
                        return { name, version, status: 'ready',
                            issues: [`not read: ${/** @type {Error} */ (e).message}`] };
                    }
                });
        },
        dispose(){
            disposing ??= (async()=>{
                const { causes, said } = await disposeReverse(created);
                if (causes.length > 0)
                {
                    throw new AggregateError(causes, `${causes.length} modules failed to dispose: ${
                        said.join('; ')}`);
                }
            })();
            return disposing;
        },
    };
}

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
     * @returns {Promise<unknown[]>} Every cause, in the order they happened.
     */
    async function disposeReverse(entries){
        const causes = [];
        for (const entry of [...entries].reverse())
        {
            try
            {
                await entry.module.dispose();
            }
            catch (e){
                causes.push(e);
            }
        }
        return causes;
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
                        return { ...table, metrics: { ...Object.fromEntries(counted.map(name=>
                            [name, metrics[name]])), ...walked } };
                    }
                    catch (e){
                        // A report reads what is in memory (the cpu layer's `look`): one layer
                        // that wanted more says so for itself, and the others are told whole.
                        if (/** @type {any} */ (e)?.name !== 'NotInMemory')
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
                const causes = await disposeReverse(created);
                if (causes.length > 0)
                {
                    throw new AggregateError(causes, `${causes.length} modules failed to dispose`);
                }
            })();
            return disposing;
        },
    };
}

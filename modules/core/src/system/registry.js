/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { normalizeConfig } from './config.js';

/**
 * Build plan: one entry is what to create and with which configuration.
 *
 * @typedef {Object} PlanEntry
 * @property {string} name
 * @property {import("./contract.js").BottlifyModule} module
 * @property {import("./contract.js").ModuleConfig | null} config
 */

/**
 * Registry of module definitions and their resolution into a concrete build plan.
 *
 * Resolution rules:
 *  - a disabled module (false/null) is excluded from the build; one an enabled
 *    module requires is an error naming both, before anything is created: a
 *    layer something needs is never left out quietly;
 *  - creation order is a topological sort over `requires` (cycles rejected);
 *  - an unknown name in `requires` or in the configuration is an error.
 */
export class ModuleRegistry {
    /** @type {Map<string, import("./contract.js").BottlifyModule>} */
    #definitions = new Map();

    /** @type {Set<string>} */
    #names;

    /**
     * @param {readonly import("./contract.js").BottlifyModule[]} definitions
     * @param {readonly string[]} [names]  Every module there is, the definitions of those
     *     switched off left out; those of the definitions unless said.
     */
    constructor(definitions, names = definitions.map(module=>module.name)){
        this.#names = new Set(names);
        for (const module of definitions)
        {
            if (this.#definitions.has(module.name))
            {
                throw new Error(`Duplicate module definition: "${module.name}"`);
            }
            this.#definitions.set(module.name, module);
        }
        this.#assertRequiresKnown();
    }

    /** Every name in `requires` must exist among the definitions. */
    #assertRequiresKnown(){
        for (const module of this.#definitions.values())
        {
            for (const required of module.requires)
            {
                if (!this.#names.has(required))
                {
                    throw new Error(
                        `Module "${module.name}" requires unknown interface "${required}"`);
                }
            }
        }
    }

    /**
     * Resolves a configuration into an ordered creation plan.
     *
     * @param {Record<string, unknown> | undefined} [desired]
     * @returns {PlanEntry[]}
     */
    resolve(desired = {}){
        const selection = normalizeConfig(desired, [...this.#names]);

        // Closure over active names: everything declared in `requires` of an enabled
        // module must be enabled too.
        const active = new Set();
        const activate = (/** @type {string} */ name, /** @type {string | null} */ by)=>{
            if (active.has(name))
            {
                return;
            }
            if (by !== null && selection.get(name)?.enabled !== true)
            {
                throw new Error(`Module "${name}" is required by "${by}" and is switched off`);
            }
            const definition = this.#definitions.get(name);
            if (!definition)
            {
                throw new Error(`Unknown module "${name}"`);
            }
            active.add(name);
            for (const required of definition.requires) activate(required, name);
        };
        for (const [name, toggle] of selection)
        {
            if (toggle.enabled)
            {
                activate(name, null);
            }
        }

        const order = this.#topoOrder(active);
        /** @type {PlanEntry[]} */
        const plan = [];
        for (const name of order)
        {
            const module = /** @type {import("./contract.js").BottlifyModule} */ (
                this.#definitions.get(name));
            plan.push({ name, module, config: selection.get(name)?.config ?? null });
        }
        return plan;
    }

    /**
     * Topological sort over `requires` with cycle detection.
     *
     * @param {Set<string>} names
     * @returns {string[]}
     */
    #topoOrder(names){
        /** @type {Map<string, 0 | 1>} 0 = visiting, 1 = done. */
        const state = new Map();
        /** @type {string[]} */
        const out = [];
        const visit = (/** @type {string} */ name)=>{
            const seen = state.get(name);
            if (seen === 1)
            {
                return;
            }
            if (seen === 0)
            {
                throw new Error(`Dependency cycle involving module "${name}"`);
            }
            state.set(name, 0);
            const definition = this.#definitions.get(name);
            if (!definition)
            {
                throw new Error(`Unknown module "${name}"`);
            }
            for (const required of definition.requires) visit(required);
            state.set(name, 1);
            out.push(name);
        };
        for (const name of names) visit(name);
        return out;
    }
}

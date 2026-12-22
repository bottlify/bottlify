/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Code by name, each part with the `import()` that brings it: who may wait
 * loads one, who must answer the program at once gets it, and one nobody
 * loaded is an error naming it.
 *
 * @template {string | number} K
 * @template T
 * @param {string} what  What the parts are, as an error says it.
 * @param {Readonly<Record<K, () => Promise<T>>>} imports
 */
export function createParts(what, imports){
    /** @type {Map<K, T>} */
    const loaded = new Map();
    /** @type {Map<K, Promise<void>>} */
    const loading = new Map();
    return Object.freeze({
        /** Whether a part is here. @param {K} name */
        has: name=>loaded.has(name),
        /** Brings a part, once however many ask. @param {K} name @returns {Promise<void>} */
        load(name){
            const known = loading.get(name);
            if (known)
            {
                return known;
            }
            if (!Object.hasOwn(imports, name))
            {
                throw new Error(`${what}: there is no ${name}`);
            }
            const coming = imports[name]().then(part=>{
                loaded.set(name, part);
            }, error=>{
                loading.delete(name);
                throw error;
            });
            loading.set(name, coming);
            return coming;
        },
        /** A part already loaded. @param {K} name @returns {T} */
        get(name){
            if (!loaded.has(name))
            {
                throw new Error(`${what}: ${name} is not loaded`);
            }
            return /** @type {T} */ (loaded.get(name));
        },
    });
}

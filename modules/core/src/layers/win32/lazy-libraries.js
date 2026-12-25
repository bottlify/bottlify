/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The engine's libraries made when first asked for. A process loads a few of
 * the ~150 the engine provides; made at its start, every table's functions
 * and the state their factories keep were most of what a process held (some
 * 7 MiB each, for a program that imports kernel32 alone).
 *
 * A library is `define`d by the function that makes it; what another part of
 * the engine adds to it or takes from it - a name shared with a library of
 * another name, an entry Windows moved between two - is a `patch`, applied
 * when it is made, in the order the patches were given, or at once when it
 * was made already. `each` is a patch of every library. The table is a plain
 * object whose properties are getters: its names are read without making
 * anything (`Object.keys`, `in`); a value read is made then.
 *
 * A library's code is a part of its own, brought before it is made by whoever
 * may wait (`bring`); one made without its code is an error naming it.
 */

import { createParts } from '../../system/parts.js';

/** @typedef {Record<string, any>} Library */

/**
 * `around` runs each library's making, for a check of what it did; `brought` is waited for
 * with each library's code: the guest code it declares; `windows`, the number of
 * the machine's, which has no class of a later one.
 *
 * @param {{ around?: (name: string, make: () => Library) => Library,
 *     code?: Readonly<Record<string, import('./library-code.js').LibraryCode>>,
 *     brought?: () => Promise<void>, windows?: number }} [options]
 */
export function createLazyLibraries(options = {}){
    const { around = (name, make)=>make(), code = {}, brought = async()=>{},
        windows = Infinity } = options;
    const parts = createParts('library', Object.fromEntries(
        Object.entries(code).filter(([, one])=>one.code).map(([name, one])=>[name,
            async()=>{
                const own = await one.code?.();
                await brought();
                return own;
            }])));
    /** A library's code, undefined for one with none of its own. @param {string} name */
    const codeOf = name=>(code[name]?.code ? parts.get(name) : undefined);
    /** The library that serves each COM class. @type {Map<string, string>} */
    const servers = new Map(Object.entries(code).flatMap(([name, one])=>
        ((one.since ?? 0) > windows ? [] : one.classes ?? []).map(clsid=>[clsid, name])));
    /** What a library needs, itself first and each once. @param {string} name */
    const withNeeds = name=>{
        const all = new Set([name]);
        for (const each of all)
        {
            for (const need of code[each]?.needs ?? [])
            {
                all.add(need);
            }
        }
        return all;
    };
    /** @type {Record<string, Library>} */
    const table = {};
    /** @type {Map<string, (code: any) => Library>} */
    const makers = new Map();
    /** @type {Map<string, Library>} */
    const made = new Map();
    /** @type {Map<string, ((library: Library) => void)[]>} */
    const patches = new Map();
    /** @type {((library: Library, name: string) => void)[]} */
    const everyOne = [];
    /** The servers of COM classes alone, which the table does not have. @type {Set<string>} */
    const served = new Set();

    /** Only the first lookup needs to bind the factory to its code. @param {string} name */
    const make = name=>made.get(name) ?? build(name);

    /** @param {string} name */
    const build = name=>{
        const maker = /** @type {(code: any) => Library} */ (makers.get(name));
        const own = codeOf(name);
        const library = around(name, ()=>maker(own));
        // Known before its patches run, so one that reads it back - or reads
        // a library that reads it - finds it rather than making it twice.
        made.set(name, library);
        makers.delete(name);
        for (const apply of patches.get(name) ?? [])
        {
            apply(library);
        }
        patches.delete(name);
        for (const apply of everyOne)
        {
            apply(library, name);
        }
        return library;
    };

    // Carried by `mergeLibraries` as it is, so a merged table asks this one:
    // a library taken out of it since is gone from the merge too.
    /** @param {string} name */
    const describe = name=>Object.defineProperty(table, name, {
        enumerable: true,
        configurable: true,
        get: ()=>(Object.hasOwn(table, name) ? make(name) : undefined),
        set: value=>{
            makers.set(name, ()=>value);
            made.delete(name);
        },
    });

    /**
     * Brings a library's code and that of all it needs; null where nothing
     * is to wait for.
     *
     * @param {string} name
     * @returns {Promise<void> | null}
     */
    const bring = name=>{
        const missing = [...withNeeds(name)].filter(each=>
            code[each]?.code && !parts.has(each));
        return missing.length === 0 ? null
            : Promise.all(missing.map(each=>parts.load(each))).then(()=>{});
    };

    return {
        table,
        /**
         * A maker of COM classes alone: no library a program can load.
         *
         * @template {string} N @param {N} name
         * @param {(code: import('./library-code.js').CodeOf<N>) => void} maker
         */
        serve(name, maker){
            served.add(name);
            makers.set(name, own=>{
                maker(own);
                return {};
            });
        },
        /**
         * @template {string} N @param {N} name
         * @param {(code: import('./library-code.js').CodeOf<N>) => Library} maker
         */
        define(name, maker){
            makers.set(name, maker);
            made.delete(name);
            describe(name);
        },
        /** @param {string} name @param {(library: Library) => void} apply */
        patch(name, apply){
            const library = made.get(name);
            if (library !== undefined)
            {
                apply(library);
                return;
            }
            const waiting = patches.get(name) ?? [];
            waiting.push(apply);
            patches.set(name, waiting);
        },
        /** @param {(library: Library, name: string) => void} apply */
        each(apply){
            everyOne.push(apply);
            for (const [name, library] of made)
            {
                apply(library, name);
            }
        },
        /**
         * A library's other version, made with it: `pick` takes it once the library is
         * made, and asked before its code is here it is the library's own error.
         *
         * @param {string} name @param {() => Library} pick @returns {() => Library}
         */
        face: (name, pick)=>()=>{
            make(name);
            return pick();
        },
        /** @param {string} name */
        made: name=>made.has(name),
        /** One made already, null otherwise. @param {string} name @returns {any} */
        peek: name=>made.get(name) ?? null,
        bring,
        /**
         * Brings and makes the server of a COM class; null where that is done
         * at once or there is none.
         *
         * @param {string} clsid @returns {Promise<void> | null}
         */
        bringClass(clsid){
            const name = servers.get(clsid);
            if (name === undefined || !makers.has(name))
            {
                return null;
            }
            const coming = bring(name)?.then(()=>void make(name)) ?? null;
            if (coming === null)
            {
                make(name);
            }
            return coming;
        },
        /**
         * What `use` makes of a library, waited for where its code is not here:
         * for a call that may answer later.
         *
         * @template T @param {string} name @param {(library: any) => T} use
         * @returns {T | Promise<Awaited<T>>}
         */
        arrived(name, use){
            const given = ()=>use(served.has(name) ? make(name) : table[name]);
            return /** @type {any} */ (bring(name)?.then(given) ?? given());
        },
        /** @param {string} name @returns {Record<number, string> | undefined} */
        ordinals: name=>code[name]?.ordinals?.(codeOf(name)),
    };
}


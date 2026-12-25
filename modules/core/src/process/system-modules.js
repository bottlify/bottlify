/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * system-modules - the engine's own libraries made modules in a process: each
 * table the layers export (win32's, the drawing APIs', sound's, input's)
 * synthesised by the loader at its own place in the modules' window, its
 * exports code of their own, guest code placed at bind time, or traps into
 * the host. What the process does with a module once it has it - finding it,
 * loading it, letting it go - is the module table's and the loader's.
 */

import { imagePlacementOf, installedHeaders } from '../layers/loader/internal/synth.js';
import { exportsIn } from './library-exports-text.js';
import { libraryPlaces } from './library-layout.js';

/**
 * @typedef {Object} SystemModulesHost
 * @property {any} loader          the loader layer's api (`hold`)
 * @property {any} bridge          the bridge layer's api (`register`, `labelSpan`)
 * @property {any} cpu             the cpu layer's api (`stubAt`)
 * @property {(address: number, length: number) => void} atomicCode
 *     the kernel's: code that runs unbroken
 * @property {boolean} long        a 64-bit process
 * @property {(library: string, name: string) => boolean} [offers]  whether this Windows has the
 *           export; absent, every one is there
 * @property {Record<string, Record<number, string>>} ordinalsOf
 *     the numbers each library's exports are imported by
 * @property {number} start        where the first module goes
 * @property {any} librarySpace    where a library may go (`placeLibrary`'s bounds)
 * @property {(image: any, space: any) => any} placeLibrary
 * @property {Record<string, Uint8Array>} [clientFiles]  the Steam client's files, by name
 * @property {(api: string, detail: string) => void} reportDivergence
 * @property {(record: any) => number | Promise<number>} release  a module let go of
 * @property {(name: string) => Promise<void> | null} [bring]  has a library's code brought
 * @property {{ from: number,
 *     within: <T>(from: number, to: number, place: (taken: () => number) => T,
 *         name: string) => T }} [engine]
 *     the engine's span (`app.js` `engineCode`): where the libraries' parts of it start,
 *     and what a part's own routines are taken from
 * @property {<T>(from: number, to: number, place: (taken: () => number) => T) => T} [trapsWithin]
 *     the stubs registered taken from a library's own slots (`cpu`)
 * @property {<T>(place: () => T) => T} [placing]  runs a module's exports made, what
 *     they allocate for themselves taken from the engine's span
 * @property {(region: string) => string | null} [listed]  what the build listed of a
 *     library's exports (`library-exports.js`), null where it must be made to be known
 * @property {ReturnType<typeof libraryPlaces>} [places]  each library's places; the
 *     build that measures them is told what each took and is made of (`took`, `made`)
 */

/** What a library's place in the window and in the engine's span is counted in. */
const GRANULE = 0x10000;
const PAGE = 0x1000;

/**
 * @param {SystemModulesHost} host
 */
export function createSystemModules(host){
    const { loader, bridge, cpu, long, ordinalsOf, librarySpace } = host;
    const places = host.places ?? libraryPlaces(long ? 64 : 32);
    /**
     * The exports a 64-bit process's modules leave out: i386 alone -- guest
     * code with neither x86-64 (`long`) nor a host handler to trap into, as
     * `_chkesp` and the __fastcall entries are. Bound, its i386 would run as
     * x86-64; left out, a program that imports one is refused at load, by
     * name. Most have no x64 export on Windows either.
     *
     * @type {string[]}
     */
    const leftOutAt64 = [];

    /** An export's x86-64 as its code, with the pointers laid out in it. @param {any} fn */
    const longOf = fn=>({ ...fn, code: fn.long, pointers: fn.longPointers ?? fn.pointers });
    /**
     * An export that is code of its own, with the traps it jumps to registered
     * and the jumps to them for the loader to fill in.
     *
     * @param {any} fn @param {string} library @param {string} exported
     */
    const codeExport = (fn, library, exported)=>{
        /** @type {{ at: number, target: number }[]} */
        const jumps = [];
        const code = fn.code({
            /** @param {any} trap @param {string} [label]  Its name in the journal. */
            register: (trap, label = exported)=>bridge.register(label, trap, library),
            /** @param {number} at @param {number} target */
            jump: (at, target)=>void jumps.push({ at, target }),
        });
        return { code, jumps, pointers: fn.pointers };
    };
    /**
     * An export the host answers: a trampoline jumping to its trap, or guest
     * code placed at bind time where the function has any (`guest`; in a
     * 64-bit process only where it places its x86-64 there, `guestLong`, and
     * its host handler where the machine had no room for it).
     *
     * ntdll's system calls (Nt*, Zw*) are the trap's own bytes instead. On
     * Windows each is a few position-independent instructions that enter the
     * kernel, and a program may copy one elsewhere and call the copy - a
     * protection does, to call the kernel past a hook on the original; a
     * trampoline's relative jump, copied, lands nowhere. The trap's bytes
     * carry its id and run wherever they are.
     *
     * @param {string} library @param {string} exported @param {any} fn
     */
    const trapExport = (library, exported, fn)=>{
        const systemCall = !long && !fn.guest && library.toLowerCase() === 'ntdll.dll'
            && /^(Nt|Zw)[A-Z]/.test(exported);
        const target = (fn.guest && (!long || fn.guestLong)
            ? fn.guest({
                /** @param {string} label @param {any} trap */
                register: (label, trap)=>bridge.register(label, trap),
            }) : 0)
            || bridge.register(exported, fn, library);
        const own = systemCall ? cpu.stubAt(target) : null;
        return own ? { code: own } : { target };
    };

    /**
     * A table's exports as the loader takes them, their traps registered.
     * The names a 64-bit process leaves out are told to `left`. What they
     * allocate for themselves is the engine's (`placing`).
     *
     * @param {string} name @param {Record<string, any>} table
     * @param {(qualified: string) => void} left
     */
    const exportsOf = (name, table, left)=>{
        const made = ()=>exportsMade(name, table, left);
        return host.placing ? host.placing(made) : made();
    };
    /**
     * @param {string} name @param {Record<string, any>} table
     * @param {(qualified: string) => void} left
     */
    const exportsMade = (name, table, left)=>{
        // A library imported by number has to be synthesised with the numbers
        // the program compiled against; one we assigned ourselves would bind to
        // a different function, silently.
        /** @type {Record<number, string>} */
        const byOrdinal = ordinalsOf[name] ?? {};
        const declared = new Map(Object.entries(byOrdinal)
            .map(([ordinal, exported])=>[exported, Number(ordinal)]));
        return Object.entries(table).filter(([exported, fn])=>{
            // Guest code that places its x86-64 itself (`guestLong`) runs there too.
            const runs = !long || fn.long || fn.handler || fn.data || (fn.guest && fn.guestLong);
            if (!runs)
            {
                left(`${name}!${exported}`);
            }
            return runs;
        }).map(([exported, fn])=>({
            name: exported,
            ordinal: declared.get(exported),
            ...host.offers?.(name, exported) === false ? { unlisted: true } : {},
            // An export is a function that is code of its own, a variable the
            // program reads through its address, a trap into the host, or
            // guest code that decides for itself when to trap: the builder
            // hands such an entry the means to register the traps it falls
            // back to. Code of its own that hands a call to the host jumps to
            // a trap answering as the export, and named as it; the jump's
            // displacement is the loader's, which places the code.
            // A variable may hold other exports' addresses: a vtable's slots.
            // A long-mode process runs no i386: an export that is guest code
            // runs its x86-64 there (`long`), where the build made any, and
            // is a trap into its host handler where it did not.
            // A long export's pointers are its own: its code lays them out apart.
            ...long && fn.long || fn.code && !(long && fn.handler)
                ? codeExport(long && fn.long ? longOf(fn) : fn, name, exported)
                : fn.data ? {
                    data: fn.data(), pointers: fn.pointers, entry: fn.entry,
                } : trapExport(name, exported, fn),
        }));
    };

    /** The export a library starts by, where it has one. @param {{ name: string }[]} exports */
    const entryPointOf = exports=>(exports.some(({ name })=>name === 'DllMain') ? 'DllMain'
        : undefined);

    /**
     * The same exports by the build's list, the library's functions made at the first call of
     * any: a program calls a few of the hundreds a library has, and none of most libraries
     * that come with another.
     *
     * @param {string} name @param {import('./library-exports-text.js').ListedExport[]} listed
     * @param {() => Record<string, any>} tableOf
     */
    const listedExports = (name, listed, tableOf)=>{
        /** @type {Record<string, any> | null} */
        let table = null;
        /** @param {string} exported */
        const specOf = exported=>{
            table ??= tableOf();
            if (!table[exported])
            {
                throw new Error(`system modules: ${name}!${exported} is listed and not made:`
                    + ' process/library-exports.js is stale (npm run build)');
            }
            return table[exported];
        };
        return listed.map(({ name: exported, popBytes, ordinal })=>({ name: exported, ordinal,
            target: bridge.registerListed(exported, popBytes, name, specOf) }));
    };

    /**
     * What a module's exports do once its bytes are written: an export whose
     * code writes what another thread's entry into the host reads, and never
     * waits, runs unbroken (the kernel's atomicCode).
     *
     * @param {Record<string, any>} table @param {any[]} exports
     * @param {(exported: string) => number | null} addressOf
     */
    const unbroken = (table, exports, addressOf)=>{
        for (const entry of exports)
        {
            if (table[entry.name]?.unbroken && 'code' in entry)
            {
                host.atomicCode(Number(addressOf(entry.name)), entry.code.length);
            }
        }
    };

    /**
     * Where the exports lie that are code of their own and are asked for by an address: all of
     * a 64-bit module's, whose frame an unwinder reads off them (`routine-frames.js`), and any
     * with stretches whose faults are its own.
     *
     * @param {any[]} exports @param {(exported: string) => number | null} addressOf
     * @returns {import('../layers/win32/kernel32/routine-faults.js').Routine[]}
     */
    const routinesOf = (exports, addressOf)=>exports.filter(entry=>'code' in entry
        && (long || entry.code.faults)).map(entry=>{
        const from = Number(addressOf(entry.name));
        return { from, to: from + entry.code.length, faults: entry.code.faults };
    });

    /**
     * Runs `make` with its routines taken from a place's pages and the stubs
     * it registers from the place's slots.
     *
     * @template T
     * @param {string} region @param {import('./library-layout.js').LibraryPlace} own
     * @param {() => T} make
     * @returns {{ made: T, taken: { pages: number, stubs: number } }}
     */
    const inPlace = (region, own, make)=>{
        const { engine, trapsWithin } = host;
        const taken = { pages: 0, stubs: 0 };
        const stubbed = !trapsWithin ? make : ()=>trapsWithin(...own.stubs, count=>{
            const made = make();
            taken.stubs = count();
            return made;
        });
        const [from, to] = own.pages.map(page=>(engine?.from ?? 0) + page * PAGE);
        const made = !engine ? stubbed() : engine.within(from, to, bytes=>{
            const placed = stubbed();
            taken.pages = Math.ceil(bytes() / PAGE);
            return placed;
        }, region);
        return { made, taken };
    };

    /**
     * Runs `make` in a place several libraries share, by its name: what is
     * made once for whichever of them comes first lies there in every process.
     *
     * @template T @param {string} region @param {() => T} make @returns {T}
     */
    const sharedPart = (region, make)=>{
        const { made, taken } = inPlace(region, places.of(region), make);
        places.took?.(region, { ...taken, granules: 0 });
        return made;
    };

    /**
     * Where the module goes: its own place in the window, whatever else the
     * process loads - or, for the Steam client's own file where the embedder
     * fetched Valve's, where the file says it belongs. Windows loads a DLL at
     * its preferred base when that is free (decision A259), and a DRM wrapper
     * compares the module's headers with the file's.
     *
     * @param {string} name @param {number} base @param {number} size
     * @param {Uint8Array | undefined} installed
     */
    const placeOf = (name, base, size, installed)=>{
        const wanted = installed ? imagePlacementOf(installed) : null;
        if (!wanted)
        {
            return { base, size };
        }
        const span = Math.max(size, wanted.span);
        const place = host.placeLibrary({ relocatable: false, imageBase: wanted.base,
            sizeOfImage: span }, { next: places.granules * GRANULE + host.start, ...librarySpace });
        if ('base' in place)
        {
            return { base: place.base, size: span };
        }
        host.reportDivergence('image', `${name} is placed away from the image base `
            + `0x${wanted.base.toString(16)} its file names, which is not free`);
        return { base, size };
    };

    /**
     * A table of ours as a module of the process: its span held at once, and
     * nothing of it made until something first loads it or asks for an address
     * in it. Its base, its routines and its stubs have places of their own
     * (`library-layout.js`), so they are the same in every process.
     *
     * @param {string} name @param {() => Record<string, any>} tableOf
     * @param {string} [region]  Its region's name, for one beside a library of the same name.
     */
    const build = (name, tableOf, region = name)=>{
        const own = places.of(region);
        const installed = host.clientFiles?.[name];
        const { base, size } = placeOf(name, host.start + own.granules[0] * GRANULE,
            (own.granules[1] - own.granules[0]) * GRANULE, installed);
        /** @type {import('../layers/win32/kernel32/routine-faults.js').Routine[]} */
        const routines = [];
        const madeWhole = ()=>{
            const table = tableOf();
            const { made: exports, taken } = inPlace(region, own, ()=>
                exportsOf(name, table, qualified=>leftOutAt64.push(qualified)));
            places.made?.(region, table, exports);
            return { exports, entryPoint: entryPointOf(exports),
                headers: installed ? installedHeaders(installed, base) ?? undefined : undefined,
                written: (/** @type {any} */ module)=>{
                    unbroken(table, exports, module.ownAddressOf);
                    routines.push(...routinesOf(exports, module.ownAddressOf));
                    places.took?.(region, { ...taken, granules: Math.ceil(module.size / GRANULE) });
                } };
        };
        const listed = installed ? null : host.listed?.(region) ?? null;
        const byList = ()=>{
            const { made: exports } = inPlace(region, own, ()=>
                listedExports(name, exportsIn(/** @type {string} */ (listed)), tableOf));
            return { exports, entryPoint: entryPointOf(exports) };
        };
        const held = loader.hold({ name, base, size, long, region,
            exportsAt: listed === null ? madeWhole : byList });
        return recordOf(name, base, size, held, routines);
    };

    /**
     * A module's record, as the process's table keeps it.
     *
     * @param {string} name @param {number} base @param {number} size
     * @param {{ place: () => any }} held
     * @param {import('../layers/win32/kernel32/routine-faults.js').Routine[]} routines  as placed
     */
    const recordOf = (name, base, size, held, routines)=>{
        /** What the loader made of it. @type {any} */
        let module = null;
        /** @type {Map<number, string> | null} */
        let names = null;
        const placed = ()=>{
            module ??= held.place();
            return module;
        };
        // An export's address is its trampoline inside the module, and that is
        // what both the import table and GetProcAddress hand out -- so a program
        // comparing the two finds them equal, as it does on Windows. Its name,
        // for a report, is made when one asks.
        bridge.labelSpan(base, size, (/** @type {number} */ address)=>{
            if (!module)
            {
                return null;
            }
            names ??= new Map(module.entries().map((
                /** @type {[string, number]} */ [exported, at])=>[at, `${name}!${exported}`]));
            return names.get(address) ?? null;
        });
        const record = {
            routines,
            name,
            base,
            /** What its image takes; until it is made, the span held for it. */
            get size(){
                return module?.size ?? size;
            },
            // An address handed out is one the guest may run or read: the
            // module's bytes are there from the moment any is.
            /** @param {string} exported @returns {number | null} */
            addressOf: exported=>placed().addressOf(exported) ?? null,
            /** Whether a function came with a later Windows than this. @param {string} exported */
            isLater: exported=>host.offers?.(name, exported) === false,
            /** Where a function is, one this Windows does not export too: for our own libraries. */
            ownAddressOf: (/** @type {string} */ exported)=>placed().ownAddressOf(exported) ?? null,
            /** What it exports by name (`tools/checks/check-export-releases.mjs`). */
            exportNames: ()=>placed().entries().flatMap(
                (/** @type {[string, number]} */ [exported])=>
                    (placed().addressOf(exported) === null ? [] : [exported])),
            /** @param {number} ordinal @returns {number | null} */
            addressOfOrdinal: ordinal=>placed().addressOfOrdinal(ordinal) ?? null,
            /** Its DllMain, known once it is made: before that nobody runs it. */
            get entryPoint(){
                return module?.entryPoint ?? 0;
            },
            // Not until a program asks for it: a synthesised module exists
            // from the first instruction, but its entry point is a promise
            // to whoever loads it, and runs on that caller's thread.
            attached: false,
            loaded: false,
            // Whether its bytes are in guest memory yet: what is counted as
            // the program's and what a report calls pending.
            get placed(){
                return module !== null;
            },
            /** Has its code brought, null where it is here (`placed` needs it). */
            bring: ()=>(module === null ? host.bring?.(name) ?? null : null),
            /** Makes it and writes its bytes where its span is held; once. */
            place: ()=>void placed(),
            /** @returns {number | Promise<number>} */
            release: ()=>host.release(record),
        };
        return record;
    };

    return {
        build,
        sharedPart,
        /** Where the libraries' places end: the first address nothing claims after them. */
        end: ()=>host.start + places.granules * GRANULE,
        leftOutAt64,
    };
}

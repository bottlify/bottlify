/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bindDelayImports } from './internal/delayload.js';
import { bindImports, buildImage, mapImage } from './internal/image.js';
import { describeModule, synthesiseModule } from './internal/synth.js';
import { jumpBytes, parseHexBytes, planHook, planSiteHook } from './internal/hooks.js';
import { foldName } from '../../system/text.js';

/**
 * The slice of the `memory` api a bind needs: typed guest access plus the
 * region map, the same surface `layers/memory/module.js` hands every other
 * layer.
 *
 * @typedef {Object} LoaderMemory
 * @property {(address: number, length: number) => Uint8Array} window  the bytes in place
 * @property {(to: number, from: number, length: number) => void} copyBytes
 * @property {(address: number, bytes: Uint8Array) => void} writeBytes
 * @property {(address: number) => number} readU32
 * @property {(address: number, value: number) => void} writeU32
 * @property {(address: number) => { name: string, access: string } | undefined} find
 * @property {(name: string, access: string) => void} protect
 * @property {Record<string, string>} Access
 */

/**
 * Where an import lands: the address a DLL's export binds to, or null for one
 * nothing claims.
 *
 * @typedef {(dll: string, name: string | null, ordinal: number | null) => number | null}
 *     ImportResolver
 */

/**
 * Binds one `site` sidecar entry: validates the three byte pins, allocates a
 * trampoline for the displaced instructions, and patches the site with a jump
 * into the registered stub. Kept apart from `bindHooks`' own loop because a
 * site entry needs guest-code surgery a slot entry never does -- a
 * trampoline, a code-page write -- and folding both shapes into one body was
 * harder to read than naming the difference.
 *
 * @param {import('./internal/hooks.js').SiteHookEntry} entry
 * @param {import('./internal/hooks.js').LoadedImage} image
 * @param {LoaderMemory} memory
 * @param {(options: { name: string, site: true, trampoline: number, resume: number,
 *     stackAdjust: number, handler: Function }) => number} register
 * @param {(entry: import('./internal/hooks.js').SiteHookEntry) => Function | null} resolveHandler
 * @param {((size: number) => number) | undefined} allocate
 * @param {string[]} bound
 * @param {string[]} refused
 */
function bindSiteHook(entry, image, memory, register, resolveHandler, allocate, bound, refused){
    const siteLength = parseHexBytes(entry.site.bytes).length;
    const resumeLength = parseHexBytes(entry.resume.bytes).length;
    const functionLength = parseHexBytes(entry.function.bytes).length;
    /** @type {{ siteBytes: Uint8Array, resumeBytes: Uint8Array, functionBytes: Uint8Array }} */
    let reads;
    try
    {
        reads = {
            siteBytes: memory.window((image.base + Number(entry.site.rva)) >>> 0, siteLength),
            resumeBytes: memory.window(
                (image.base + Number(entry.resume.rva)) >>> 0, resumeLength),
            functionBytes: memory.window(
                (image.base + Number(entry.function.rva)) >>> 0, functionLength),
        };
    }
    catch (e){
        // An unmapped or unreadable RVA -- a typo'd sidecar -- refuses the
        // entry by name instead of failing the whole `buildApp`, the same
        // discipline every other check in this function already keeps.
        refused.push(`${entry.kernel}: ${e instanceof Error ? e.message : String(e)}`);
        return;
    }
    const plan = planSiteHook(entry, image, reads);
    if (!plan.ok)
    {
        refused.push(plan.reason);
        return;
    }
    const handler = resolveHandler(entry);
    if (!handler)
    {
        refused.push(`${entry.kernel}: no kernel provides it`);
        return;
    }
    if (!allocate)
    {
        refused.push(`${entry.kernel}: no allocator provided for a site hook`);
        return;
    }

    const trampoline = allocate(plan.displacedLength + 5);
    memory.copyBytes(trampoline, plan.siteAddress, plan.displacedLength);
    memory.writeBytes(trampoline + plan.displacedLength,
        jumpBytes(trampoline + plan.displacedLength, plan.siteAddress + plan.displacedLength));

    const address = register({
        name: entry.kernel, site: true, trampoline,
        resume: plan.resumeAddress, stackAdjust: plan.stackAdjust, handler,
    });
    // The same discipline as a slot's write: nothing but a real stub address
    // goes into guest code.
    if (!Number.isInteger(address) || address === 0)
    {
        refused.push(`${entry.kernel}: no stub address was registered`);
        return;
    }

    // A code-page write: the region is executable, so this routes through the
    // engine's own physical write and invalidates whatever was compiled
    // from the bytes underneath -- it happens once, at bind time, before the
    // program's first instruction, so nothing is compiled yet to discard. The
    // same protect/write/protect discipline `app.js`'s `debug.hook` uses, even
    // though the program image is already `rwx` and the toggle is a no-op
    // today: a region that ever stops being `rwx` must not silently start
    // refusing this write.
    const region = memory.find(plan.siteAddress);
    if (!region)
    {
        // Not reachable today: the three reads above already proved the site
        // is mapped. Guarded anyway so a future reordering fails by refusal,
        // not by reading `.access` off `undefined`.
        refused.push(`${entry.kernel}: nothing is mapped at the site`);
        return;
    }
    const before = region.access;
    memory.protect(region.name, memory.Access.READ_WRITE_EXECUTE);
    const patch = new Uint8Array(plan.displacedLength).fill(0x90);
    patch.set(jumpBytes(plan.siteAddress, address));
    memory.writeBytes(plan.siteAddress, patch);
    memory.protect(region.name, before);

    bound.push(entry.kernel);
}

/**
 * loader — turning an executable file into something the guest can run.
 *
 * The file provides the headers and section data. The loader places and
 * binds the image directly in its guest region, then returns the parsed
 * metadata so the process can release the file.
 *
 * Import resolution is a parameter rather than a dependency: what an import
 * binds to belongs to whoever assembles the process, and wiring it as a `requires`
 * edge would point the loader at win32, inverting the graph.
 */

/** What this layer publishes as numbers (`log.metrics`): the PE images it has loaded. */
export const LOADER_COUNTERS = ['images'];

// An immediately placed module needs no per-module placement closures.
const ready = { placed: ()=>true, place: ()=>{} };

/**
 * Drop the builder before invoking it. Besides making nested calls no-ops,
 * this releases its export descriptions and headers when the call returns.
 *
 * @template T
 * @param {(() => T) | null} build @param {T} done
 */
function deferredPlacement(build, done){
    return {
        placed: ()=>build === null,
        place: ()=>{
            const run = build;
            build = null;
            return run ? run() : done;
        },
    };
}

/** The loader layer's module for one graph; see `defaultModules`. */
export function createLoaderModule(){
    // What this graph's loader has loaded and bound. Every graph is given module
    // objects of its own (`defaultModules`), so a child's images are not its parent's.
    /** @type {{ name?: string, base: number, entryPoint: number, unresolved: string[] }[]} */
    let loaded = [];
    /** @type {{ bound: string[], refused: string[], pending: string[] }} */
    let hookResults = { bound: [], refused: [], pending: [] };

    return {
        name: 'loader',
        version: '0.1.0',
        requires: /** @type {readonly string[]} */ (['cpu', 'memory', 'log']),

        /**
         * @param {any} config
         * @param {import('../../system/contract.js').ScopedModuleHost} host
         * @returns {Promise<any>}
         */
        async create(config, host){
            const memory = host.requireApi('memory');
            // A process's own account: what the previous instance bound is not
            // what this one has.
            hookResults = { bound: [], refused: [], pending: [] };
            // The images loaded, published as each is: a launcher's wait reads
            // it without asking this thread.
            const figures = host.requireApi('log').metrics.counters('loader', LOADER_COUNTERS);
            /** @param {{ name?: string, base: number, entryPoint: number, unresolved: string[] }} record */
            const took = record=>{
                loaded.push(record);
                figures.set(0, 0, loaded.length);
            };
            /**
             * Where `mapImage` maps an image: its region made, and the guest's own
             * memory it is laid out and bound in.
             *
             * @param {string} name @param {number} access
             * @returns {import('./internal/image.js').Place}
             */
            const placeIn = (name, access)=>(base, size, image)=>{
                const made = memory.register({ name, base, size, kind: memory.RegionKind.IMAGE,
                    access, ...image ? { image } : {} });
                return { guest: memory.port(), at: base, sourced: made?.sourced === true };
            };

            /**
             * A synthesised image written at `base`: its code read-only and
             * executable, its variables, where it has any, writable beside it.
             *
             * @param {ReturnType<typeof synthesiseModule>} module
             * @param {number} base @param {string} region
             */
            const writeModule = (module, base, region)=>{
                const codeSize = module.dataRva || module.size;
                memory.register({
                    name: region,
                    base,
                    size: codeSize,
                    kind: memory.RegionKind.IMAGE,
                    // Written once, at assembly, and executable from then on:
                    // the exports are jumps and the guest runs them.
                    access: memory.Access.READ_WRITE_EXECUTE,
                });
                memory.writeBytes(base, module.bytes.subarray(0, codeSize));
                memory.protect(region, memory.Access.READ_EXECUTE);
                if (module.dataRva !== 0)
                {
                    // The variables are written by the program and by the
                    // library's own functions alike, as a real `.data` is.
                    memory.register({
                        name: `${region} .data`,
                        base: base + module.dataRva,
                        size: module.size - module.dataRva,
                        kind: memory.RegionKind.IMAGE,
                        access: memory.Access.READ_WRITE,
                    });
                    memory.writeBytes(base + module.dataRva, module.bytes.subarray(module.dataRva));
                }
            };

            return {
                /**
                 * Maps an executable and binds its imports.
                 *
                 * @param {Uint8Array | import('./internal/pe.js').FileBytes} file
                 * @param {Object} options
                 * @param {ImportResolver} options.resolveImport
                 * @param {number} [options.base]
                 * @param {ImportResolver}
                 *     [options.missing]  Where a call to an import nothing claims should land.
                 * @param {string} [options.name]  Region name, for diagnostics.
                 * @param {32 | 64} [options.bits]  The process's machine; an image
                 *     of the other is refused (`parsePe`). i386 when not given.
                 * @param {import('../../system/laid-image.js').BodiesPlace} [options.lies]
                 *     Where its file lies in the run's cache: its frames read from there as
                 *     they are touched, where the memory can.
                 * @returns {{ base: number, entryPoint: number, unresolved: string[],
                 *     headers: import('./internal/pe.js').PeImage,
                 *     unbound: { rva: number, value: number }[] }}
                 *     `unbound`: each import's IAT slot as the file left it, for the
                 *     caller that wants them once; the loader keeps no copy
                 */
                load(file, { resolveImport, base, missing, name = 'image', bits = 32, lies }){
                    // Phase 1 maps the image as one span with the widest access its
                    // sections ask for. Per-section permissions arrive when the
                    // loader stops being the only thing writing here.
                    const image = buildImage(file, { resolveImport, base, missing, bits, lies,
                        place: placeIn(name, memory.Access.READ_WRITE_EXECUTE) });
                    // Both tables. A delay-load slot left as the linker wrote it is
                    // resolved by the program's own helper, which walks an export
                    // directory by hand and refuses an address it does not believe;
                    // what the program then sees is not a missing function but its
                    // own data failing to open.
                    image.unresolved.push(...bindDelayImports(image, resolveImport, missing));

                    const record = {
                        base: image.base,
                        entryPoint: image.entryPoint,
                        unresolved: image.unresolved,
                    };
                    took(record);
                    return { ...record, unbound: image.unbound, headers: image.image };
                },

                /**
                 * Maps an image without binding a single import.
                 *
                 * The pair to `bind` below, and separate from it for one reason: a
                 * set of libraries that import each other cannot be bound one at a
                 * time, because binding the first needs the second's exports. Every
                 * image is mapped, so every base is settled and every export
                 * directory is readable, and only then is anything bound.
                 *
                 * @param {Uint8Array} file
                 * @param {Object} options
                 * @param {number} [options.base]
                 * @param {string} [options.name]
                 * @param {32 | 64} [options.bits]  The process's machine, as `load`'s.
                 * @param {import('../../system/laid-image.js').BodiesPlace} [options.lies]
                 *     As `load`'s.
                 * @returns {any} the mapped image, to be handed back to `bind`
                 */
                map(file, { base, name = 'image', bits = 32, lies }){
                    const image = mapImage(file, base, { bits, lies,
                        place: placeIn(name, memory.Access.READ_WRITE_EXECUTE) });

                    const record = { base: image.base, entryPoint: image.entryPoint,
                        unresolved: [], name };
                    took(record);
                    return { image, record, name };
                },

                /**
                 * Writes resolved addresses into a mapped image's IAT, where it lies.
                 *
                 * @param {any} mapped  What `map` returned.
                 * @param {ImportResolver} resolveImport
                 * @param {ImportResolver}
                 *     [missing]  Where a call to an import nothing claims should land.
                 * @param {import('./internal/pe.js').ImportedDll[]} [imports]
                 * @returns {string[]} what nothing claimed
                 */
                bind(mapped, resolveImport, missing, imports){
                    const unresolved = bindImports(mapped.image, resolveImport, missing, imports);
                    mapped.record.unresolved = unresolved;
                    return unresolved;
                },

                /**
                 * The same, for the delay-load directory.
                 *
                 * Separate from `bind` because most images have no delay-load
                 * directory at all, and because the two answer to the same resolver
                 * only by choice -- binding both up front is what makes a
                 * delay-loaded name work here, since the program's own helper would
                 * refuse an address outside the named library's image bounds.
                 *
                 * @param {any} mapped  What `map` returned.
                 * @param {ImportResolver} resolveImport
                 * @param {ImportResolver}
                 *     [missing]  Where a call to an import nothing claims should land.
                 * @returns {string[]} what nothing claimed
                 */
                bindDelayed(mapped, resolveImport, missing){
                    const unresolved = bindDelayImports(mapped.image, resolveImport, missing);
                    // Appended, not replaced: an image binds both directories, and
                    // the record is the only place either is reported.
                    mapped.record.unresolved = [...mapped.record.unresolved, ...unresolved];
                    return unresolved;
                },

                /**
                 * Puts a system module into guest memory: a real PE image with a
                 * real export directory whose exports jump to host stubs.
                 *
                 * Binding an import table covers only the calls a program makes
                 * through its own IAT. A program that resolves a name at runtime,
                 * walks an export directory itself, or copies the first bytes of an
                 * exported function needs the module to be there -- and all three
                 * are ordinary behaviour rather than exotic cases.
                 *
                 * @param {Object} options
                 * @param {string} options.name    As an import descriptor names it.
                 * @param {number} options.base
                 * @param {import('./internal/synth.js').SynthExport[]} options.exports
                 * @param {string} [options.entryPoint]  The export that is its DllMain.
                 * @param {boolean} [options.long]  For an x86-64 process.
                 * @param {string} [options.region]  Its region's name, where a
                 *        second library of the same name is synthesised beside it.
                 * @param {Uint8Array} [options.headers]  The real library's own headers
                 *        (`installedHeaders`), laid over the synthesised ones.
                 * @param {boolean} [options.later]  Its span held and its bytes
                 *        written only at `place()`.
                 * @returns {{ base: number, size: number, entryPoint: number,
                 *   addressOf: (name: string) => number | null,
                 *   ordinalOf: (name: string) => number | null,
                 *   addressOfOrdinal: (ordinal: number) => number | null,
                 *   entries: () => [string, number][],
                 *   placed: () => boolean, place: () => void }}
                 */
                synthesise(options){
                    const { name, base, exports, entryPoint, long, headers } = options;
                    const later = options.later ?? false;
                    const region = options.region ?? name;
                    const spec = { name, base, exports, entryPoint, long };
                    const plan = later ? describeModule(spec) : null;
                    const built = ()=>{
                        const module = plan ? plan.build() : synthesiseModule(spec);
                        // The real library's own headers, where its file is
                        // installed (`installedHeaders`): within the headers' page.
                        if (headers)
                        {
                            module.bytes.set(headers, 0);
                        }
                        return module;
                    };
                    /** @param {ReturnType<typeof synthesiseModule>} module */
                    const write = module=>writeModule(module, base, region);
                    const pending = later ? `${region} (not placed)` : null;
                    let module;
                    if (pending && plan)
                    {
                        module = plan;
                        if (headers && headers.length > module.size)
                        {
                            throw new RangeError('headers exceed the module size');
                        }
                        memory.register({ name: pending, base, size: module.size,
                            kind: memory.RegionKind.RESERVED, access: memory.Access.NONE });
                    }
                    else
                    {
                        module = built();
                        write(module);
                    }

                    const entryAddress = module.entryPointRva === 0
                        ? 0 : base + module.entryPointRva;
                    const record = { base, entryPoint: entryAddress, unresolved: [], name };
                    took(record);
                    const placement = pending ? deferredPlacement(()=>{
                        memory.unregister(pending);
                        write(built());
                    }, undefined) : ready;
                    return {
                        base,
                        size: module.size,
                        entryPoint: entryAddress,
                        addressOf: module.addressOf,
                        ordinalOf: module.ordinalOf,
                        addressOfOrdinal: module.addressOfOrdinal,
                        entries: module.entries,
                        placed: placement.placed,
                        place: placement.place,
                    };
                },

                /**
                 * Holds a system module's span for a module laid out before -
                 * by an earlier process of the machine - whose exports are made
                 * only when it is placed: nothing is built until then. place()
                 * makes them (`exportsAt`), synthesises the image at `base` and
                 * writes it, and refuses one that does not come out the size laid
                 * out: the addresses every process was handed would be wrong.
                 *
                 * @param {{ name: string, base: number, size: number, entryPoint: number,
                 *     long?: boolean, region?: string,
                 *     exportsAt: () => { exports: import('./internal/synth.js').SynthExport[],
                 *         entryPoint?: string, headers?: Uint8Array } }} options
                 * @returns {{ placed: () => boolean,
                 *     place: () => ReturnType<typeof synthesiseModule> | null }}
                 */
                hold({ name, base, size, entryPoint, long, region = name, exportsAt }){
                    const pending = `${region} (not placed)`;
                    memory.register({ name: pending, base, size,
                        kind: memory.RegionKind.RESERVED, access: memory.Access.NONE });
                    took({ base, entryPoint, unresolved: [], name });
                    return deferredPlacement(()=>{
                        const made = exportsAt();
                        const module = synthesiseModule({ name, base, exports: made.exports,
                            entryPoint: made.entryPoint, long });
                        if (module.size !== size)
                        {
                            throw new Error(`loader: ${name} came out ${module.size} bytes,`
                                + ` laid out as ${size}`);
                        }
                        if (made.headers)
                        {
                            module.bytes.set(made.headers, 0);
                        }
                        memory.unregister(pending);
                        writeModule(module, base, region);
                        return module;
                    }, null);
                },

                list: ()=>[...loaded],

                /**
                 * Binds a bundle's sidecar hooks against an image already placed
                 * here -- called once per image the sidecar names as each is
                 * placed, so a library the program loads at run time gets its
                 * entries the moment it is mapped and before its code runs. The
                 * engine names nothing about a title in this function:
                 * `spec` carries the image name, the RVAs and the kernel name from
                 * the sidecar, `image` is what was actually loaded, and what a
                 * kernel does is entirely `register`'s caller's business -- this
                 * only validates the sidecar against reality, writes the slot,
                 * and reports which entries it could not trust.
                 *
                 * @param {{ hooks: (import('./internal/hooks.js').HookEntry
                 *     | import('./internal/hooks.js').SiteHookEntry)[] }} spec
                 * @param {import('./internal/hooks.js').LoadedImage} image
                 * @param {(options: { name: string, argBytes?: number, sig?: string, target:
                 *     number,
                 *     handler: Function } | { name: string, site: true, trampoline: number,
                 *     resume: number, stackAdjust: number, handler: Function }) => number} register
                 *     Bound to the bridge by whoever assembles the process; this
                 *     layer has no bridge of its own to call. Answers the stub's
                 *     guest address, as `bridge.hook`/`bridge.siteHook` do -- or 0
                 *     for none.
                 * @param {(entry: import('./internal/hooks.js').HookEntry
                 *     | import('./internal/hooks.js').SiteHookEntry) => Function | null} resolveHandler
                 *     What a hook actually does, keyed off the sidecar's own
                 *     entry -- typically a lookup into the bundle's `hooks.mjs`.
                 * @param {(size: number) => number} [allocate]
                 *     Guest heap room for a site hook's trampoline. Only a `site`
                 *     entry needs it; a spec of slot entries alone never calls it,
                 *     so a caller with nothing but slot hooks may omit it.
                 * @returns {{ bound: string[], refused: string[], pending: string[] }}
                 *     What this call bound and refused, and the entries still
                 *     waiting for their image across every call so far.
                 */
                bindHooks(spec, image, register, resolveHandler, allocate){
                    /** @type {string[]} */
                    const bound = [];
                    /** @type {string[]} */
                    const refused = [];
                    /** @type {string[]} */
                    const pending = [];
                    for (const entry of spec.hooks ?? [])
                    {
                        if (foldName(entry.image) !== foldName(image.name))
                        {
                            // Another image's entry: bound when that image is
                            // placed (a library the program loads at run time),
                            // pending until then -- neither bound nor refused.
                            pending.push(entry.kernel);
                            continue;
                        }
                        if (entry.site)
                        {
                            bindSiteHook(entry, image, /** @type {LoaderMemory} */ (memory),
                                register, resolveHandler, allocate, bound, refused);
                            continue;
                        }
                        const slotAddress = (image.base + Number(entry.slot.rva)) >>> 0;
                        let slotValue;
                        try
                        {
                            slotValue = memory.readU32(slotAddress);
                        }
                        catch (e){
                            refused.push(
                                `${entry.kernel}: ${e instanceof Error ? e.message : String(e)}`);
                            continue;
                        }
                        const plan = planHook(entry, image, slotValue);
                        if (!plan.ok)
                        {
                            refused.push(plan.reason);
                            continue;
                        }
                        const handler = resolveHandler(entry);
                        if (!handler)
                        {
                            refused.push(`${entry.kernel}: no kernel provides it`);
                            continue;
                        }
                        const address = register({
                            name: entry.kernel, argBytes: plan.argBytes,
                            target: plan.targetAddress, handler,
                        });
                        // The slot write is the one thing here a guest cannot
                        // recover from: a word that is not a stub's address sends
                        // every caller of the function into it. Nothing but a
                        // real address goes in.
                        if (!Number.isInteger(address) || address === 0)
                        {
                            refused.push(`${entry.kernel}: no stub address was registered`);
                            continue;
                        }
                        memory.writeU32(plan.slotAddress, address);
                        bound.push(entry.kernel);
                    }
                    // Accumulated across images: the program image first, then
                    // each library as it is loaded. A kernel is pending until the
                    // image it names is placed, and stops being so once bound.
                    const boundSoFar = [...hookResults.bound, ...bound];
                    hookResults = {
                        bound: boundSoFar,
                        refused: [...hookResults.refused, ...refused],
                        pending: pending.filter(name=>!boundSoFar.includes(name)),
                    };
                    return { bound, refused, pending: hookResults.pending };
                },
            };
        },

        /** @returns {import('../../system/contract.js').ModuleDiagnostics} */
        diagnostics(){
            return {
                name: 'loader',
                version: '0.1.0',
                status: 'ready',
                metrics: {
                    images: loaded.length,
                    // Where each image lies, as [name, base]: what reads a block
                    // profile back to its code (tools/translator/cork-calls.mjs).
                    bases: loaded.map(record=>[record.name ?? '', record.base]),
                    // An import nothing implements is not fatal at load time, so the
                    // list is the only place it surfaces before the guest calls it.
                    unresolved: loaded.flatMap(image=>image.unresolved),
                    hooksBound: hookResults.bound,
                    hooksRefused: hookResults.refused,
                    hooksPending: hookResults.pending,
                },
            };
        },

        async dispose(){
            loaded = [];
            hookResults = { bound: [], refused: [], pending: [] };
        },
    };
}

/** One graph's worth, for the boundary check and for a test that builds this layer alone. */
export const loaderModule = createLoaderModule();

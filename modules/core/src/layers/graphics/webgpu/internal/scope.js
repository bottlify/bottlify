/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An owner's recordings, counted for it alone: what it lets go of waits for the
 * recording it has open, and another owner's present says nothing of that one. A cut
 * is one of the scope around it too, whose end waits for every cut within.
 */
export class Cuts {
    /** @param {Cuts | null} outer */
    constructor(outer){
        this.outer = outer;
        /** How many were cut, and up to which all are submitted. */
        this.presents = 0;
        this.submits = 0;
        /** The cuts not submitted yet, each with its number in the scope around.
         * @type {Map<number, number>} */
        this.waiting = new Map();
        /** The last two submitted cuts that ended a frame shown. Any cut counts as one while
         * the owner has shown none. */
        this.before = -1;
        this.last = -1;
        this.shows = false;
    }

    /** @returns {number} the cut's number */
    mark(){
        this.waiting.set(this.presents, this.outer?.mark() ?? 0);
        return this.presents++;
    }

    /**
     * Cuts may be submitted out of their order, by devices that each replay their own:
     * counted up to the lowest still waiting.
     * @param {number} cut @param {boolean} shown  whether its frame was presented
     */
    submitted(cut, shown){
        const outer = this.waiting.get(cut);
        if (outer === undefined)
        {
            return;
        }
        this.waiting.delete(cut);
        this.outer?.submitted(outer, shown);
        this.shows ||= shown;
        if (shown || !this.shows)
        {
            this.before = Math.max(this.before, Math.min(this.last, cut));
            this.last = Math.max(this.last, cut);
        }
        let lowest = this.presents;
        for (const waiting of this.waiting.keys())
        {
            lowest = Math.min(lowest, waiting);
        }
        this.submits = Math.max(this.submits, lowest);
    }
}

/**
 * A view of the backend for one owner of GPU memory that ends before the
 * backend does - a Direct3D device the program lets go of, a process of the
 * run: what the owner made through it and did not give back itself is given
 * back when it ends.
 *
 * The backend outlives every device; a renderer gives
 * back a texture or a buffer as the program releases it, at the present that
 * finds it bound nowhere. A device let go of has no present after it, so
 * what it still held - its back buffers and depth, textures released in its
 * last frame, its rings - stayed on the GPU for the rest of the run, one
 * device's worth per device a program made and dropped (a benchmark makes
 * one a test).
 *
 * @param {any} backend  another owner's view as well: what is made through this one is
 *     then both's, and goes with whichever ends first
 * @returns {any}  the backend's calls, and `giveBack()`
 */
export function scopeOf(backend){
    /**
     * Held weakly: a texture its owner forgot goes when it is collected, as it
     * would with no scope over it, and not at the owner's end.
     *
     * @type {Set<WeakRef<any>>}
     */
    const textures = new Set();
    /** @type {WeakMap<object, WeakRef<any>>} */
    const refs = new WeakMap();
    const collected = new FinalizationRegistry((/** @type {WeakRef<any>} */ ref)=>
        textures.delete(ref));
    /** @type {Set<any>} */
    const buffers = new Set();
    /** @type {any[]} */
    const caches = [];
    /** @param {any} texture */
    const keep = texture=>{
        const ref = new WeakRef(texture);
        textures.add(ref);
        refs.set(texture, ref);
        collected.register(texture, ref, ref);
    };
    /** @param {any} texture */
    const forget = texture=>{
        const ref = refs.get(texture);
        if (ref !== undefined)
        {
            textures.delete(ref);
            refs.delete(texture);
            collected.unregister(ref);
        }
    };
    const scope = Object.create(backend);
    scope.frames = new Cuts(backend.frames ?? null);
    /** @param {any} [owner]  the innermost scope that cuts */
    scope.markPresent = (owner = scope)=>backend.markPresent(owner);
    /** @param {any} [options] @param {any} [owner] */
    scope.beginFrame = (options, owner = scope)=>backend.beginFrame(options, owner);
    /** @param {any} [owner] */
    scope.diagnostics = (owner = scope)=>backend.diagnostics(owner);
    /** @param {any} descriptor */
    scope.createTexture = descriptor=>{
        const made = backend.createTexture(descriptor);
        keep(made);
        return made;
    };
    /** @param {any} texture */
    scope.destroyTexture = texture=>{
        forget(texture);
        backend.destroyTexture(texture);
    };
    /** @param {any} descriptor */
    scope.createSurface = descriptor=>{
        const made = backend.createSurface(descriptor);
        keep(made.texture);
        return made;
    };
    /** @param {any} surface */
    scope.destroySurface = surface=>scope.destroyTexture(surface.texture);
    /** @param {any} surface @param {any} [owner]  the innermost scope it was let go of in */
    scope.releaseSurface = (surface, owner = scope)=>{
        forget(surface.texture);
        backend.releaseSurface(surface, owner);
    };
    /** @param {any} descriptor @param {any} [owner] */
    scope.createDynamicBuffer = (descriptor, owner = scope)=>{
        const made = backend.createDynamicBuffer(descriptor, owner);
        buffers.add(made);
        return made;
    };
    /** @param {any} buffer @param {any} [owner] */
    scope.releaseDynamicBuffer = (buffer, owner = scope)=>{
        buffers.delete(buffer);
        backend.releaseDynamicBuffer(buffer, owner);
    };
    /** @param {any} kind @param {any} [how] @param {any} [owner]  whose frames ask of it */
    scope.createCache = (kind, how, owner = scope)=>{
        const made = backend.createCache(kind, how, owner);
        caches.push(made);
        return made;
    };
    /** @param {any} buffer */
    scope.destroyDynamicBuffer = buffer=>{
        buffers.delete(buffer);
        backend.destroyDynamicBuffer(buffer);
    };
    /**
     * The owner records nothing more: what it still holds goes back, and what
     * it let go of before, once the frames it recorded are submitted.
     */
    scope.giveBack = ()=>{
        for (const ref of [...textures])
        {
            const texture = ref.deref();
            if (texture !== undefined)
            {
                scope.releaseSurface({ texture });
            }
        }
        for (const buffer of [...buffers])
        {
            scope.releaseDynamicBuffer(buffer);
        }
        caches.splice(0).forEach(cache=>backend.dropCache(cache));
        backend.ownerEnded(scope);
    };
    /** How many of each the owner holds now. */
    scope.held = ()=>({ textures: textures.size, buffers: buffers.size });
    return scope;
}

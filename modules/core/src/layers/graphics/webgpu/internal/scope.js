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
        /** The bytes let go of or renamed so far, each held until what may read it is
         * submitted. */
        this.aside = 0;
        /** The recordings not submitted yet, and beside each its number in the scope around,
         * -1 while it is open. A few at a time: a map's table was made again every few frames.
         * @type {number[]} */
        this.waiting = [];
        /** @type {number[]} */
        this.outers = [];
        /** The last two submitted cuts that ended a frame shown. Any cut counts as one while
         * the owner has shown none. */
        this.before = -1;
        this.last = -1;
        this.shows = false;
    }

    /**
     * A recording begun beside others, by an owner that records on several threads: it has
     * its number from here on, so what is let go of while it is open waits for it whichever
     * is cut first. An owner with one recording at a time only marks its cuts.
     *
     * @returns {number} the number its cut will have
     */
    open(){
        if (this.waiting.includes(this.presents))
        {
            this.presents++;
        }
        this.wait(this.presents, -1);
        return this.presents;
    }

    /** Notes a recording's number in the scope around. @param {number} cut @param {number} outer */
    wait(cut, outer){
        const at = this.waiting.indexOf(cut);
        if (at < 0)
        {
            this.waiting.push(cut);
            this.outers.push(outer);
            return;
        }
        this.outers[at] = outer;
    }

    /** Waits for the recording at `at` no more, the last one put in its place. @param {number} at */
    drop(at){
        const cut = /** @type {number} */ (this.waiting.pop());
        const outer = /** @type {number} */ (this.outers.pop());
        if (at < this.waiting.length)
        {
            this.waiting[at] = cut;
            this.outers[at] = outer;
        }
    }

    /** @param {number} [cut]  the recording cut, if it was opened @returns {number} */
    mark(cut = this.open()){
        this.wait(cut, this.outer?.mark() ?? 0);
        this.presents++;
        return cut;
    }

    /** The cuts made and not submitted. @returns {number[]} */
    get cuts(){
        return this.waiting.filter((_, at)=>this.outers[at] >= 0);
    }

    /** The recordings open are never cut: their owner ends. */
    abandon(){
        for (let at = this.waiting.length - 1; at >= 0; at--)
        {
            if (this.outers[at] < 0)
            {
                this.drop(at);
            }
        }
        this.count();
    }

    /**
     * Cuts may be submitted out of their order, by devices that each replay their own:
     * counted up to the lowest still waiting.
     * @param {number} cut @param {boolean} shown  whether its frame was presented
     */
    submitted(cut, shown){
        const at = this.waiting.indexOf(cut);
        if (at < 0)
        {
            return;
        }
        const outer = this.outers[at];
        this.drop(at);
        this.outer?.submitted(outer, shown);
        this.shows ||= shown;
        if (shown || !this.shows)
        {
            this.before = Math.max(this.before, Math.min(this.last, cut));
            this.last = Math.max(this.last, cut);
        }
        this.count();
    }

    /** Counts up to the lowest still waiting. */
    count(){
        let lowest = this.presents;
        for (let at = 0; at < this.waiting.length; at++)
        {
            lowest = Math.min(lowest, this.waiting[at]);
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
    /** @param {any} [owner]  the innermost scope that cuts @param {number} [cut] */
    scope.markPresent = (owner = scope, cut = undefined)=>backend.markPresent(owner, cut);
    scope.openRecording = (owner = scope)=>backend.openRecording(owner);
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
    /** @param {any} buffer */
    scope.releaseDynamicBuffer = buffer=>{
        buffers.delete(buffer);
        backend.releaseDynamicBuffer(buffer);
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

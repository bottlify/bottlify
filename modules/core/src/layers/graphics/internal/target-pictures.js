/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the program's memory of a render target holds: the GPU's picture of it, until something
 * is drawn, cleared or copied into it there. While it does, a lock, a device context or a copy
 * out of it reads nothing back and nobody waits for the GPU. What a program writes under a lock
 * goes up as it lies, so memory and GPU agree after it too. A recording device and the one it is
 * played on keep the same account from the same calls, so neither reads back what the other
 * does not wait for.
 */

/** @typedef {{ at: number, coming: Promise<void> | null, asked: boolean }} Picture */

export class TargetPictures {
    /** How many times each surface may have been written on the GPU. @type {WeakMap<object, number>} */
    #drawn = new WeakMap();
    /** @type {WeakMap<object, Picture>} */
    #pictures = new WeakMap();

    /** The surface may be written on the GPU. @param {object | null | undefined} surface */
    drew(surface){
        if (surface)
        {
            this.#drawn.set(surface, (this.#drawn.get(surface) ?? 0) + 1);
        }
    }

    /**
     * Has the surface's memory hold what the GPU does.
     *
     * @param {object} surface
     * @param {() => Promise<void> | null | undefined} read  reads it back, where this device
     *     draws; not called where the memory holds it
     * @returns {Promise<void> | null}  its coming, null where it is there. One that does not
     *     come is none: the memory holds what it did before
     */
    bring(surface, read){
        const at = this.#drawn.get(surface) ?? 0;
        const held = this.#pictures.get(surface);
        if (held?.at === at)
        {
            held.asked = false;
            return held.coming;
        }
        /** @type {Picture} */
        const picture = { at, coming: null, asked: true };
        this.#pictures.set(surface, picture);
        picture.coming = read()?.then(()=>{
            picture.coming = null;
        }, (/** @type {unknown} */ e)=>{
            if (this.#pictures.get(surface) === picture)
            {
                this.#pictures.delete(surface);
            }
            throw e;
        }) ?? null;
        return picture.coming;
    }

    /** Whether the last `bring` of the surface had it read back. @param {object} surface */
    asked(surface){
        return this.#pictures.get(surface)?.asked === true;
    }

    /** Its picture did not come: the next `bring` asks again. @param {object} surface */
    lost(surface){
        this.#pictures.delete(surface);
    }
}

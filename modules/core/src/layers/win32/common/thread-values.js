/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Host metadata with no guest resources to release. A scheduler supplies
 * thread objects. Hosts identifying callers only by id retire those ids
 * explicitly. Calls outside a thread have their own process-wide slot.
 *
 * @template T
 */
export class ThreadValues {
    /** @param {(listener: (thread: any) => void) => void} [onThreadEnd] */
    constructor(onThreadEnd){
        /** @type {WeakMap<object, T>} */
        this.objects = new WeakMap();
        /** @type {Map<unknown, T> | undefined} */
        this.ids = undefined;
        /** @type {T | undefined} */
        this.between = undefined;
        onThreadEnd?.(thread=>{
            if (thread && typeof thread === 'object')
            {
                this.objects.delete(thread);
                this.ids?.delete(thread.id);
            }
            else
            {
                this.ids?.delete(thread);
            }
        });
    }

    /** @param {unknown} thread */
    get(thread){
        return thread == null ? this.between : typeof thread === 'object'
            ? this.objects.get(thread) : this.ids?.get(thread);
    }

    /** @param {unknown} thread @param {T | undefined} value */
    set(thread, value){
        if (thread == null)
        {
            this.between = value;
        }
        else if (typeof thread === 'object')
        {
            if (value === undefined)
            {
                this.objects.delete(thread);
            }
            else
            {
                this.objects.set(thread, value);
            }
        }
        else if (value === undefined)
        {
            this.ids?.delete(thread);
        }
        else
        {
            (this.ids ??= new Map()).set(thread, value);
        }
    }
}

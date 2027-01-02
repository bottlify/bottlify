/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * renamed-buffers - a buffer written after a kept draw reads it goes on in another one.
 *
 * The draws kept read the old buffer, the ones after it the new. What the write leaves alone is
 * copied ahead of every pass of the submit, so no pass is cut for it. The old one is given out
 * again once the submit has gone.
 */

/** Bytes copied for it in one submit, bytes of old buffers kept to be given out again, and for
 * how many submits nobody asks for one. */
const COPIED_A_SUBMIT = 16 << 20;
const KEPT = 32 << 20;
const ASKED_WITHIN = 60;

export class RenamedBuffers {
    /** @param {any} device @param {Record<string, number>} stats
     * @param {import('./kept-commands.mjs').KeptCommands} before  Run ahead of the submit's passes. */
    constructor(device, stats, before){
        this.device = device;
        this.stats = Object.assign(stats, { renamed: 0, renamedPast: 0 });
        this.before = before;
        /** Read by the submit being kept. @type {any[]} */
        this.old = [];
        /** @type {any[]} */
        this.spent = [];
        // How many each list holds: a list cut short gives its room back, and takes it again.
        this.oldCount = this.spentCount = this.freeCount = 0;
        /** Free, the longest so first, and at which submit each was freed. @type {any[]} */
        this.free = [];
        /** @type {number[]} */
        this.freedAt = [];
        this.submits = 0;
        this.freeBytes = 0;
        this.copied = 0;
    }

    /**
     * Another buffer holding what this one does below the one place and above the other: what is
     * between them the caller writes, now or before it is read; null past what a submit may copy.
     *
     * @param {any} buffer @param {number} below @param {number} above
     */
    rename(buffer, below, above){
        const { size, usage } = buffer;
        const rest = below + size - above;
        if (this.copied + rest > COPIED_A_SUBMIT)
        {
            this.stats.renamedPast++;
            return null;
        }
        const next = this.taken(size, usage) ?? this.device.createBuffer({ size, usage });
        if (below > 0)
        {
            this.before.copyBufferToBuffer(buffer, 0, next, 0, below);
        }
        if (above < size)
        {
            this.before.copyBufferToBuffer(buffer, above, next, above, size - above);
        }
        this.copied += rest;
        this.stats.renamed++;
        this.old[this.oldCount++] = buffer;
        return next;
    }

    /** @param {number} size @param {number} usage */
    taken(size, usage){
        // The last freed: the ones past what is in use then grow old.
        let at = this.freeCount - 1;
        while (at >= 0 && (this.free[at].size !== size || this.free[at].usage !== usage))
        {
            at--;
        }
        if (at < 0)
        {
            return null;
        }
        return this.out(at);
    }

    /** The free one at a place, and those after it a place sooner. @param {number} at */
    out(at){
        const { free, freedAt } = this;
        const buffer = free[at];
        const last = --this.freeCount;
        for (let k = at; k < last; k++)
        {
            free[k] = free[k + 1];
            freedAt[k] = freedAt[k + 1];
        }
        free[last] = null;
        this.freeBytes -= buffer.size;
        return buffer;
    }

    /** A buffer the program let go of while kept draws read it. @param {any} buffer */
    retire(buffer){
        this.old[this.oldCount++] = buffer;
    }

    /** One no kept draw reads, free at once. @param {any} buffer */
    release(buffer){
        this.free[this.freeCount] = buffer;
        this.freedAt[this.freeCount++] = this.submits;
        this.freeBytes += buffer.size;
    }

    /** One of a single use, by a kept copy. @param {any} buffer */
    spend(buffer){
        this.spent[this.spentCount++] = buffer;
    }

    submitted(){
        while (this.spentCount > 0)
        {
            this.spent[--this.spentCount].destroy();
            this.spent[this.spentCount] = null;
        }
        this.submits++;
        for (let k = 0; k < this.oldCount; k++)
        {
            this.release(this.old[k]);
            this.old[k] = null;
        }
        this.oldCount = this.copied = 0;
        while (this.freeBytes > KEPT
            || (this.freeCount > 0 && this.freedAt[0] < this.submits - ASKED_WITHIN))
        {
            this.out(0).destroy();
        }
    }

    dispose(){
        this.submitted();
        while (this.freeCount > 0)
        {
            this.out(this.freeCount - 1).destroy();
        }
    }
}

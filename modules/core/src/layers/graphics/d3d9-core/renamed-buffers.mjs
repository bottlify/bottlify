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
        this.old.push(buffer);
        return next;
    }

    /** @param {number} size @param {number} usage */
    taken(size, usage){
        // The last freed: the ones past what is in use then grow old.
        let at = this.free.length - 1;
        while (at >= 0 && (this.free[at].size !== size || this.free[at].usage !== usage))
        {
            at--;
        }
        if (at < 0)
        {
            return null;
        }
        this.freeBytes -= size;
        this.freedAt.splice(at, 1);
        return this.free.splice(at, 1)[0];
    }

    /** A buffer the program let go of while kept draws read it. @param {any} buffer */
    retire(buffer){
        this.old.push(buffer);
    }

    /** One no kept draw reads, free at once. @param {any} buffer */
    release(buffer){
        this.free.push(buffer);
        this.freedAt.push(this.submits);
        this.freeBytes += buffer.size;
    }

    /** One of a single use, by a kept copy. @param {any} buffer */
    spend(buffer){
        this.spent.push(buffer);
    }

    submitted(){
        while (this.spent.length > 0)
        {
            this.spent.pop().destroy();
        }
        this.submits++;
        for (let k = 0; k < this.old.length; k++)
        {
            this.release(this.old[k]);
        }
        this.old.length = this.copied = 0;
        while (this.freeBytes > KEPT || this.freedAt[0] < this.submits - ASKED_WITHIN)
        {
            const buffer = this.free.shift();
            this.freedAt.shift();
            this.freeBytes -= buffer.size;
            buffer.destroy();
        }
    }

    dispose(){
        this.submitted();
        for (const buffer of this.free)
        {
            buffer.destroy();
        }
        this.free.length = this.freedAt.length = this.freeBytes = 0;
    }
}

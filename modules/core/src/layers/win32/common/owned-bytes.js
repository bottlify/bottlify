/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ByteRange, roomDenied } from '../../../system/byte-range.js';

/** Grow in the run according to bytes received, never a stream's declared limit. */
export class OwnedBytes extends ByteRange {
    /** @param {Uint8Array} [prefix] @param {import('../../../system/byte-range.js').ByteRun} [run] */
    constructor(prefix, run){
        super(run);
        if (prefix)
        {
            this.store(prefix);
        }
    }

    /** @param {number} wanted @param {number} needed */
    reserveFor(wanted, needed){
        try
        {
            this.reserve(wanted);
        }
        catch (e){
            if (wanted <= needed || !roomDenied(e))
            {
                throw e;
            }
            this.reserve(needed);
        }
    }

    /**
     * @param {import('./guest.js').Guest} guest @param {number} address
     * @param {number} count @param {number} limit  upper bound for this read
     * @param {boolean} [last]  no more bytes expected
     */
    append(guest, address, count, limit, last = false){
        if (!count)
        {
            return;
        }
        const end = this.used + count;
        if (end > this.bytes.length)
        {
            const wanted = last ? end : Math.min(limit, Math.max(64, end, this.used * 2));
            this.reserveFor(wanted, end);
        }
        guest.snapshot(address, count, this.bytes.subarray(this.used, end));
        this.used = end;
    }
}

/**
 * A fixed block shared by handles in one process. Fill it once before
 * publishing the first handle. Each duplicate retains the same bytes.
 * Any nonempty allocation needs the process byte run. A failed reservation never falls back.
 */
export class SharedBlock extends ByteRange {
    /** @param {import('../../../system/byte-range.js').ByteRun | undefined} run
     * @param {number} size */
    constructor(run, size){
        super(run);
        this.reserve(size);
        this.used = size;
        this.references = 1;
    }

    retain(){
        if (!this.references)
        {
            throw new Error('Cannot retain a released block');
        }
        this.references++;
        return this;
    }

    release(){
        if (this.references && --this.references === 0)
        {
            this.dispose();
        }
    }

    /** Process exit takes back even those blocks whose handles were never closed. */
    dispose(){
        this.references = 0;
        this.bytes.fill(0);
        super.dispose();
    }
}

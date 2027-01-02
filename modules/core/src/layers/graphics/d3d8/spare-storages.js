/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What this thread's dynamic buffers have beside their first storages (`device-buffer.js`), for a
 * report: how many, the bytes of all, of those beyond three, and the most of each at once.
 */
export const spareStorages = {
    count: 0,
    bytes: 0,
    more: 0,
    most: 0,
    mostMore: 0,
    /** @param {number} by @param {number} bytes @param {number} more */
    took(by, bytes, more){
        this.count += by;
        this.bytes += bytes;
        this.more += more;
        this.most = Math.max(this.most, this.bytes);
        this.mostMore = Math.max(this.mostMore, this.more);
    },
};

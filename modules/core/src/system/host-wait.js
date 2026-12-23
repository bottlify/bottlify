/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * @typedef {{ count: number, since: number, label: string,
 *     release: () => void, next: Waiter | null }} Waiter
 */

/**
 * One guest thread waiting for permission to return a known answer.
 * A thread stopped here cannot issue a second call. The event source
 * links that thread into its queue until it lets the thread go.
 */
export class HostWait {
    /** @param {() => void} release */
    constructor(release){
        this.release = release;
    }

    /** @type {Waiter | null} */
    next = null;
    count = 0;
    since = 0;
    label = '';

    name = '';
    restingStack = 0;
    hostReturn = 0;
    at = 0;
    zeroExtends = false;
    value = 0;
    active = false;
    suspended = false;
    released = false;
    /** @type {(() => void) | null} */
    beforeResume = null;
    /** @type {((value: number) => void) | null} */
    onDone = null;
    /** @type {(() => void) | null} */
    onThrow = null;
}

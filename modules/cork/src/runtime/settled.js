/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether a program still reaches new code, or stays with what it has: what a load leaves idle is
 * let go of after it, as whatever is built anew while it runs only comes beside what it is built
 * of.
 */

/** The share of all its regions that may still come: a level goes on meeting code for minutes,
 * a region or two a second, where its load met hundreds. */
const GROWN = 1 / 16;

/** How many ages of idle code (`coldMs`) it is to stay so: Doom 3's load runs in one loop for 13 s
 * of work before its level opens and meets a third of its code. */
const AGES = 2;

export class Settled
{
    /** How much had come at its last growth, and when that was. */
    made = 0;
    since = 0;

    /**
     * Asked again and again, as it tells by what came since it was asked last.
     *
     * @param {number} now  the program's own work, in milliseconds
     * @param {number} made  the regions made for the first time so far
     * @param {number} age  `coldMs`
     */
    at(now, made, age){
        if (made - this.made > made * GROWN)
        {
            this.made = made;
            this.since = now;
        }
        return now - this.since >= age * AGES;
    }
}

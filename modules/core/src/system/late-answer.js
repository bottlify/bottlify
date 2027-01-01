/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An answer known already and given once something has happened: a promise to whoever takes one,
 * and to who meets it itself (`meet`) a record kept and filled again, as a wait that comes with
 * every frame would otherwise make several promises and functions each time.
 */
export class LateAnswer extends Promise {
    static get [Symbol.species](){
        return Promise;
    }

    constructor(){
        super(nothing);
        /** @type {any} */
        this.value = undefined;
        /** @type {((value: any) => void) | null} */
        this.met = null;
        /** Told of an error of the step ahead. @type {((error: any) => void) | null} */
        this.refused = null;
        /** What is done just before it is met. @type {((value: any) => void) | null} */
        this.step = null;
        /** Those who took it for a promise. @type {((value: any) => void)[] | null} */
        this.taken = null;
        this.given = false;
    }

    /** Begins again, `value` to be given. @param {any} value @returns {this} */
    begin(value){
        this.value = value;
        this.met = this.refused = this.step = this.taken = null;
        this.given = false;
        return this;
    }

    /** Has `step` called with the answer just before it is met: one alone.
     * @param {(value: any) => void} step @returns {this} */
    ahead(step){
        if (this.given)
        {
            step(this.value);
            return this;
        }
        if (this.step !== null)
        {
            throw new Error('one step is taken ahead of a late answer');
        }
        this.step = step;
        return this;
    }

    /** Calls `met` with the answer as it is given, at once where it is, or `refused` with the
     * error of the step ahead. One may meet it.
     * @param {(value: any) => void} met @param {(error: any) => void} [refused] */
    meet(met, refused){
        if (this.given)
        {
            met(this.value);
            return;
        }
        if (this.met !== null)
        {
            throw new Error('a late answer is met by one');
        }
        this.met = met;
        this.refused = refused ?? null;
    }

    /**
     * Gives it. Whether it may begin again: not where nobody has met it yet, who would meet the
     * next one's.
     */
    give(){
        const { met, refused, step, taken, value } = this;
        this.given = true;
        try
        {
            step?.(value);
        }
        catch (e){
            if (refused === null)
            {
                throw e;
            }
            refused(e);
            return false;
        }
        met?.(value);
        const holders = taken?.length ?? 0;
        for (let at = 0; at < holders; at++)
        {
            /** @type {any} */ (taken)[at](value);
        }
        return met !== null && taken === null;
    }

    /**
     * @param {((value: any) => any) | null} [done] @param {((error: any) => any) | null} [failed]
     * @returns {Promise<any>}
     */
    then(done, failed){
        return new Promise(resolve=>{
            this.given ? resolve(this.value) : (this.taken ??= []).push(resolve);
        }).then(done, failed);
    }
}

function nothing(){}

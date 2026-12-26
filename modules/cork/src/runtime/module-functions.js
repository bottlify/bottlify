/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Regions' functions read off their batch's module: what a relink puts them into another from.
 * A region's functions lie together, its copies' after its own, and name each other alone
 * (`cut-module.test.js`).
 */

import { functionReferences } from '../wasm/calls.js';
import { Bytes, CODE, EXPORTS, FUNCTION, FUNCTIONS, HINTS, IMPORTS, importedAt, sectionsOf }
    from './module-bytes.js';

/** A column as long as `length` at least, what is in it lost.
 * @param {Int32Array<ArrayBuffer>} column @param {number} length */
const longer = (column, length)=>(column.length >= length ? column : new Int32Array(2 * length));

/** The functions a function names, as `functionReferences` answers them, filled
 * from its start. @type {number[]} */
const named = [];
/** A function's hints, filled from its start (`hintsOf`). @type {number[]} */
const hinted = [];

/** Whether `text`, its length first, lies at `at`.
 * @param {Uint8Array} wasm @param {number} at @param {string} text */
function saysAt(wasm, at, text){
    if (wasm[at] !== text.length)
    {
        return false;
    }
    let k = 0;
    while (k < text.length && wasm[at + 1 + k] === text.charCodeAt(k))
    {
        k++;
    }
    return k === text.length;
}

/**
 * A batch's module opened to take its regions' functions from: where each lies, in columns
 * the next module opened takes over, as a relink takes thousands of functions.
 */
export class ModuleFunctions {
    constructor(){
        /** @type {Uint8Array} */
        this.wasm = new Uint8Array(0);
        this.imported = 0;
        /** Where the names of the functions it imports lie. @type {number[]} */
        this.fields = [];
        /** Where each of them is in the module the functions go to. @type {number[]} */
        this.to = [];
        this.count = 0;
        /** By function: its type, where its code starts with its length, and its hints; -1. */
        this.types = new Int32Array(0);
        this.codes = new Int32Array(0);
        this.hints = new Int32Array(0);
        /** By the number in its name, a region's first function and past its last; -1. */
        this.firsts = new Int32Array(0);
        this.ends = new Int32Array(0);
        this.regions = 0;
        /** A function renumbered for the module it goes to, which copies it. */
        this.scratch = new Uint8Array(0);
        /** What a function's code is read by, and its hints. */
        this.code = new Bytes(this.wasm);
        this.marks = new Bytes(this.wasm);
    }

    /** @param {Uint8Array} wasm  read until the next is opened
     * @returns {boolean}  whether it is a module of functions */
    open(wasm){
        this.wasm = wasm;
        this.count = this.regions = this.imported = this.fields.length = 0;
        const sections = sectionsOf(wasm);
        for (const { id, from } of sections)
        {
            const bytes = new Bytes(wasm, from);
            if (id === IMPORTS)
            {
                importedAt(wasm, from, this.fields);
                this.imported = this.fields.length;
            }
            else if (id === FUNCTIONS)
            {
                this.count = bytes.number();
                this.types = longer(this.types, this.count);
                this.codes = longer(this.codes, this.count);
                this.hints = longer(this.hints, this.count).fill(-1);
                for (let i = 0; i < this.count; i++)
                {
                    this.types[i] = bytes.number();
                }
            }
            else if (id === EXPORTS)
            {
                this.readExports(bytes);
            }
            else if (id === CODE)
            {
                for (let i = 0, count = bytes.number(); i < count; i++)
                {
                    this.codes[i] = bytes.at;
                    bytes.skip();
                }
            }
            else if (id === 0 && bytes.text() === HINTS)
            {
                for (let left = bytes.number(); left > 0; left--)
                {
                    this.hints[bytes.number() - this.imported] = bytes.at;
                    for (let count = bytes.number(); count > 0; count--)
                    {
                        bytes.number();
                        bytes.skip();
                    }
                }
            }
        }
        return this.count > 0;
    }

    /** The regions among the exports, `r<number>`, in the order of their functions.
     * @param {Bytes} bytes */
    readExports(bytes){
        const { wasm } = this;
        const count = bytes.number();
        let before = -1;
        for (let i = 0; i < count; i++)
        {
            const length = bytes.number();
            let region = wasm[bytes.at] === 0x72 && length > 1 ? 0 : -1;
            for (let k = 1; k < length && region >= 0; k++)
            {
                const digit = wasm[bytes.at + k] - 0x30;
                region = digit >= 0 && digit <= 9 ? 10 * region + digit : -1;
            }
            bytes.at += length;
            const kind = wasm[bytes.at++];
            const index = bytes.number();
            if (region < 0 || kind !== FUNCTION)
            {
                continue;
            }
            if (region >= this.firsts.length)
            {
                const [firsts, ends] = [this.firsts, this.ends];
                this.firsts = longer(NOTHING, region + 1);
                this.ends = longer(NOTHING, region + 1);
                this.firsts.set(firsts);
                this.ends.set(ends);
            }
            for (; this.regions <= region; this.regions++)
            {
                this.firsts[this.regions] = -1;
            }
            this.firsts[region] = index;
            this.ends[region] = this.imported + this.count;
            if (before >= 0)
            {
                this.ends[before] = index;
            }
            before = region;
        }
    }

    /**
     * Puts region `region`'s functions into `m` after its others, whole, the functions they name
     * written as `m` counts them: an import, of which a module holds only those it calls, by its
     * name, a function every module has first (the transfer) by its place after them.
     *
     * @param {import('./emit-jobs.js').BatchModule['m']} m @param {number} region
     * @returns {number}  the region's own function in `m`, its copies' the one after; -1 for no
     *     such region, or one with an instruction whose length is not known
     */
    put(m, region){
        const first = region < this.regions ? this.firsts[region] : -1;
        if (first < 0)
        {
            return -1;
        }
        const { wasm, imported } = this;
        const end = this.ends[region];
        const own = m.importedFunctions + m.functions.length;
        this.to.length = 0;
        for (let i = 0; i < this.fields.length; i++)
        {
            const field = this.fields[i];
            let index = m.functionFields.length - 1;
            while (index >= 0 && !saysAt(wasm, field, m.functionFields[index]))
            {
                index--;
            }
            if (index < 0)
            {
                return -1;
            }
            this.to.push(index);
        }
        // Asked of both before either is put, so a refusal leaves the module as it was.
        let bytes = 0, marks = 0, calls = 0;
        for (let index = first; index < end; index++)
        {
            const count = this.referencesOf(index - imported);
            if (count < 0)
            {
                return -1;
            }
            // A renumbered call may be longer, four bytes at most.
            bytes += new Bytes(wasm, this.codes[index - imported]).number() + 4 * count;
            marks += this.hintsOf(index - imported);
            calls += count;
        }
        if (m.holds?.(end - first, bytes, marks, calls) === false)
        {
            return -1;
        }
        for (let index = first; index < end; index++)
        {
            const at = index - imported;
            const hints = this.hintsOf(at);
            const count = this.referencesOf(at);
            const code = this.code.over(wasm, this.codes[at]);
            const length = code.number();
            for (let k = 2; k < 3 * count; k += 3)
            {
                const called = named[k];
                named[k] = called < imported ? this.to[called]
                    : called >= first && called < end ? called - first + own
                        : called - imported + m.importedFunctions;
            }
            const whole = this.renumbered(code.at, length, count, hints);
            m.whole(this.types[at], whole, hinted, hints, named, count);
        }
        return own;
    }

    /** Fills `named` with a function's references, from its code's start.
     * @param {number} at @returns {number}  how many; -1 where one cannot be told */
    referencesOf(at){
        const code = this.code.over(this.wasm, this.codes[at]);
        const length = code.number();
        const from = code.at;
        for (let runs = code.number(); runs > 0; runs--)
        {
            code.number();
            code.at++;
        }
        return functionReferences(this.wasm, named, code.at, from + length);
    }

    /** Fills `hinted` with a function's hints, counted from its locals on.
     * @param {number} at @returns {number}  how many */
    hintsOf(at){
        if (this.hints[at] < 0)
        {
            return 0;
        }
        const bytes = this.marks.over(this.wasm, this.hints[at]);
        const count = bytes.number();
        for (let i = 0; i < count; i++)
        {
            hinted[i] = bytes.number();
            bytes.skip();
        }
        return count;
    }

    /**
     * A function with the indices it names written as `named` has them, and `hinted` moved.
     * @param {number} from @param {number} length @param {number} count  of `named`
     * @param {number} hints  how many
     */
    renumbered(from, length, count, hints){
        const { wasm } = this;
        if (this.scratch.length < length + 4 * count)
        {
            this.scratch = new Uint8Array(2 * (length + 4 * count));
        }
        const { scratch } = this;
        let read = from;
        let out = 0;
        let grown = 0;
        let hint = 0;
        for (let k = 0; k < count; k++)
        {
            const at = named[3 * k], width = named[3 * k + 1];
            for (; read < at; read++)
            {
                scratch[out++] = wasm[read];
            }
            for (; hint < hints && hinted[hint] <= at - from; hint++)
            {
                hinted[hint] += grown;
            }
            const before = out;
            // Read above: where it is written now takes its place, for the module (`whole`).
            named[k] = out;
            let rest = named[3 * k + 2];
            for (; rest >= 128; rest >>>= 7)
            {
                scratch[out++] = rest & 127 | 128;
            }
            scratch[out++] = rest;
            grown += out - before - width;
            read = at + width;
        }
        for (; read < from + length; read++)
        {
            scratch[out++] = wasm[read];
        }
        for (; hint < hints; hint++)
        {
            hinted[hint] += grown;
        }
        return scratch.subarray(0, out);
    }
}

const NOTHING = new Int32Array(0);

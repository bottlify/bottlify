/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A batch module's bytes read section by section, no engine asked: what a cut (`cut-module.js`)
 * and a relink from stored modules (`module-functions.js`) find a region's functions by.
 */

/** The sections read here, by id. */
export const [TYPES, IMPORTS, FUNCTIONS, EXPORTS, ELEMENTS, CODE] = [1, 2, 3, 7, 9, 10];
/** An import's or an export's kind. */
export const FUNCTION = 0;
/** The custom section of the branch hints. */
export const HINTS = 'metadata.code.branch_hint';

/** Reads a module's numbers and names in turn. */
export class Bytes {
    /** @param {Uint8Array} bytes @param {number} [at] */
    constructor(bytes, at = 0){
        this.bytes = bytes;
        this.at = at;
    }

    /** The same reader over other bytes. @param {Uint8Array} bytes @param {number} at */
    over(bytes, at){
        this.bytes = bytes;
        this.at = at;
        return this;
    }

    number(){
        let value = 0;
        for (let scale = 1; ; scale *= 128)
        {
            const byte = this.bytes[this.at++];
            if (byte === undefined)
            {
                throw new RangeError('cork: a module that ends early');
            }
            value += (byte & 127) * scale;
            if (byte < 128)
            {
                return value;
            }
        }
    }

    text(){
        const length = this.number();
        this.at += length;
        return String.fromCharCode(...this.bytes.subarray(this.at - length, this.at));
    }

    /** Past a span whose length is said first. */
    skip(){
        const length = this.number();
        this.at += length;
    }
}

/** A module's sections, each where its contents lie. @param {Uint8Array} wasm
 * @returns {{ id: number, start: number, from: number, end: number }[]} */
export function sectionsOf(wasm){
    const sections = [];
    const bytes = new Bytes(wasm, 8);
    while (bytes.at < wasm.length)
    {
        const start = bytes.at;
        const id = wasm[bytes.at++];
        const size = bytes.number();
        sections.push({ id, start, from: bytes.at, end: bytes.at + size });
        bytes.at += size;
    }
    return sections;
}

/** @param {string} name */
export const isRegion = name=>/^r\d+$/.test(name);

/**
 * @param {Uint8Array} wasm @param {number} at  where the section's contents begin
 * @returns {{ name: string, kind: number, index: number, start: number, end: number }[]}
 */
export function exportsAt(wasm, at){
    const bytes = new Bytes(wasm, at);
    return Array.from({ length: bytes.number() }, ()=>{
        const start = bytes.at;
        const name = bytes.text();
        const kind = wasm[bytes.at++];
        return { name, kind, index: bytes.number(), start, end: bytes.at };
    });
}

/** How many functions a module imports. @param {Uint8Array} wasm @param {number} at
 * @param {number[]} [fields]  where their names lie, each its length first, go after what is
 *     in it */
export function importedAt(wasm, at, fields){
    const bytes = new Bytes(wasm, at);
    const limits = ()=>{
        const flags = bytes.number();
        bytes.number();
        if ((flags & 1) !== 0)
        {
            bytes.number();
        }
    };
    let functions = 0;
    for (let count = bytes.number(); count > 0; count--)
    {
        bytes.skip();
        const field = bytes.at;
        bytes.skip();
        const kind = wasm[bytes.at++];
        if (kind === FUNCTION)
        {
            fields?.push(field);
            bytes.number();
            functions++;
        }
        else if (kind === 1)
        {
            bytes.at++;
            limits();
        }
        else if (kind === 2)
        {
            limits();
        }
        else
        {
            bytes.at += 2;
        }
    }
    return functions;
}

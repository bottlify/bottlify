/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a `throw` of a library's own class hands the runtime, as exports of the
 * library's image: the class's type descriptor, how a catch takes it as itself
 * and as each of its bases, and the throw's own record. The records are the same
 * at both widths, but for what a 64-bit image names by its offset from the
 * image's base (`image`, `loader/internal/synth.js`) and a 32-bit one by address.
 *
 * A class is named as the compiler decorates it: `length_error@std`.
 */

/** @param {string} name */
export const typeOf = name=>`??_R0?AV${name}@@@8`;
/** @param {string} name */
const catchableOf = name=>`_CT${typeOf(name)}`;
/** The export a throw of the class names. @param {string} name */
export const throwInfoOf = name=>`_TI${typeOf(name)}`;

/** @param {number} count @param {Record<number, number>} [values] */
const words = (count, values = {})=>()=>{
    const bytes = new Uint8Array(count * 4);
    const view = new DataView(bytes.buffer);
    for (const [at, value] of Object.entries(values))
    {
        view.setUint32(Number(at) * 4, value >>> 0, true);
    }
    return bytes;
};

/**
 * The class's type descriptor - type_info's vtable (left null), a spare
 * pointer, the name - and its catchable type: by value, at offset 0 with no
 * virtual base (pdisp -1), of `size` bytes, copied by the export `copier`.
 *
 * @param {number} pointer  A pointer's bytes. @param {string} name
 * @param {{ size: number, copier: string }} object
 */
export function typeData(pointer, name, { size, copier }){
    const image = pointer === 8;
    const decorated = `.?AV${name}@@`;
    return {
        [typeOf(name)]: { data: ()=>{
            const bytes = new Uint8Array(2 * pointer + decorated.length + 1);
            bytes.set([...decorated].map(character=>character.charCodeAt(0)), 2 * pointer);
            return bytes;
        } },
        [catchableOf(name)]: { data: words(7, { 3: -1, 5: size }), pointers: [
            { at: 4, to: typeOf(name), image }, { at: 24, to: copier, image }] },
    };
}

/**
 * The record of a throw of `chain`'s first class, the rest its bases, nearest
 * first, each with its `typeData`; the catch that ends it runs `destructor`.
 *
 * @param {number} pointer @param {string[]} chain @param {string} destructor
 */
export function throwData(pointer, chain, destructor){
    const image = pointer === 8;
    const array = `_CTA${chain.length}${typeOf(chain[0])}`;
    return {
        [array]: { data: words(1 + chain.length, { 0: chain.length }),
            pointers: chain.map((name, index)=>
                ({ at: 4 + index * 4, to: catchableOf(name), image })) },
        [throwInfoOf(chain[0])]: { data: words(4), pointers: [
            { at: 4, to: destructor, image }, { at: 12, to: array, image }] },
    };
}

/**
 * What `typeid` and `dynamic_cast` read of a class, itself and its bases all at offset 0 and none
 * virtual: named as the records above name each other. The type descriptors, and the bases' own
 * records, are the library's to have.
 *
 * @param {number} pointer @param {string[]} chain  the class, then its bases, nearest first
 * @param {{ vtable: string, slots: string[] }} [object]  Where its vtable is exported, the
 *     locator before its first slot, and what the slots hold.
 */
export function classData(pointer, chain, object){
    const image = pointer === 8;
    const [name] = chain;
    /** @param {string} of */
    const baseOf = of=>`??_R1A@?0A@EA@${of}@@8`;
    const locator = `??_R4${name}@@6B@`;
    /** @type {{ at: number, to: string, image?: boolean }[]} */
    const named = [{ at: 12, to: typeOf(name), image }, { at: 16, to: `??_R3${name}@@8`, image }];
    if (image)
    {
        named.push({ at: 20, to: locator, image });
    }
    /** @type {Record<string, { data: () => Uint8Array, entry?: number,
     *     pointers: { at: number, to: string, image?: boolean }[] }>} */
    const made = {
        // As a base of itself and of whatever derives from it, its own bases counted.
        [baseOf(name)]: { data: words(6, { 1: chain.length - 1, 3: -1 }),
            pointers: [{ at: 0, to: typeOf(name), image }] },
        [`??_R2${name}@@8`]: { data: words(chain.length),
            // cold: as the library is made
            pointers: chain.map((base, index)=>({ at: index * 4, to: baseOf(base), image })) },
        [`??_R3${name}@@8`]: { data: words(4, { 2: chain.length }),
            pointers: [{ at: 12, to: `??_R2${name}@@8`, image }] },
        // An x64 locator says by its signature that it holds offsets, and ends with its own.
        [locator]: { data: image ? words(6, { 0: 1 }) : words(5), pointers: named },
    };
    if (object)
    {
        const slots = [locator].concat(object.slots);
        made[object.vtable] = { data: ()=>new Uint8Array(slots.length * pointer), entry: pointer,
            // cold: as the library is made
            pointers: slots.map((to, index)=>({ at: index * pointer, to })) };
    }
    return made;
}

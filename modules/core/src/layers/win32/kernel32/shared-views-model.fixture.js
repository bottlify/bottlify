/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What `shared-views.js` promises, a byte at a time and with nothing saved: a section's bytes, and
 * for each view all it held when last looked at. The seeded gate plays the same turns on both.
 */

/** @typedef {{ process: number, bytes: Uint8Array, address: number, offset: number,
 *     length: number, seen: Uint8Array | null, version: number, section: any }} ModelView */

export function modelViews(){
    /** @type {Map<object, { bytes: Uint8Array, version: number, views: ModelView[] }>} */
    const sections = new Map();
    /** @param {ModelView} view */
    const held = view=>view.bytes.subarray(view.address, view.address + view.length);
    /** What the program wrote in a view since the last look goes to its section.
     * @param {ModelView} view */
    const take = view=>{
        const { section, seen } = view;
        const current = view.version === section.version;
        let changed = false;
        held(view).forEach((byte, at)=>{
            const before = seen ? seen[at] : section.bytes[view.offset + at];
            if (byte !== before)
            {
                section.bytes[view.offset + at] = byte;
                changed = true;
            }
        });
        view.seen = held(view).slice();
        section.version += changed ? 1 : 0;
        view.version = current ? section.version : view.version;
    };
    /** @param {ModelView} view */
    const show = view=>{
        const { section } = view;
        held(view).set(section.bytes.subarray(view.offset, view.offset + view.length));
        view.seen = held(view).slice();
        view.version = section.version;
    };
    /** @param {(section: { bytes: Uint8Array, version: number, views: ModelView[] }) => void} each */
    const several = each=>[...sections.values()].filter(one=>one.views.length > 1).forEach(each);
    return {
        /** @param {object} mapping @param {number} size
         * @param {{ process: number, bytes: Uint8Array, address: number, offset: number,
         *     length: number }} at
         * @returns {ModelView} */
        attach(mapping, size, at){
            const section = sections.get(mapping)
                ?? { bytes: new Uint8Array(size), version: 0, views: [] };
            sections.set(mapping, section);
            section.views.forEach(take);
            const view = { ...at, seen: null, version: -1, section };
            section.views.push(view);
            show(view);
            return view;
        },
        /** @param {ModelView} view */
        detach(view){
            const { section } = view;
            take(view);
            section.views.splice(section.views.indexOf(view), 1);
            const [other] = section.views;
            if (section.views.length === 1)
            {
                if (other.version !== section.version)
                {
                    take(other);
                    show(other);
                }
                // A lone view is the section: whatever it holds is what the section does.
                other.seen = null;
            }
        },
        /** @param {number} process */
        enter(process){
            several(({ views })=>{
                views.filter(view=>view.process !== process).forEach(take);
                views.filter(view=>view.process === process
                    && view.version !== view.section.version).forEach(show);
            });
        },
        /** @param {number} process */
        leave(process){
            several(({ views })=>views.filter(view=>view.process === process).forEach(take));
        },
    };
}

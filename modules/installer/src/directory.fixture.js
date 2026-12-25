/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The origin's file system as far as a bottle saved into it goes: directories
 * by name, files whose writable streams write at a position, seek and close.
 */
export function fakeDirectory(){
    /** @type {Map<string, any>} */
    const entries = new Map();
    return {
        entries,
        async getDirectoryHandle(/** @type {string} */ name, { create = false } = {}){
            if (!entries.has(name) && create)
            {
                entries.set(name, fakeDirectory());
            }
            return entries.get(name);
        },
        async getFileHandle(/** @type {string} */ name, { create = false } = {}){
            if (!entries.has(name) && create)
            {
                let bytes = new Uint8Array(0);
                entries.set(name, {
                    bytes: ()=>bytes,
                    async createWritable(){
                        let next = new Uint8Array(0);
                        let at = 0;
                        /** @param {Uint8Array} data @param {number} position */
                        const put = (data, position)=>{
                            if (position + data.length > next.length)
                            {
                                const grown = new Uint8Array(position + data.length);
                                grown.set(next);
                                next = grown;
                            }
                            next.set(data, position);
                            at = position + data.length;
                        };
                        return {
                            async write(/** @type {any} */ chunk){
                                if (chunk instanceof Uint8Array)
                                {
                                    put(chunk, at);
                                }
                                else if (chunk.type === 'seek')
                                {
                                    at = chunk.position;
                                }
                                else
                                {
                                    put(chunk.data, chunk.position ?? at);
                                }
                            },
                            async close(){
                                bytes = next;
                            },
                        };
                    },
                });
            }
            return entries.get(name);
        },
    };
}

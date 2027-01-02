/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a descriptor of the runtime stands on that is no file of the volume's: `_pipe`'s pipes and
 * the null device.
 *
 * Each stands where a file's node stands, so the descriptors on it are read and written by the
 * same code as a file's: the volume the runtime reads through is wrapped, and such a node answers
 * for itself.
 */

/** The bytes a pipe drops once read past, so a long-lived one does not grow. */
const KEEP = 4096;
const NOTHING = new Uint8Array(0);

/** A node that is no file: nothing of it is read, and all written is taken. */
export class OwnNode {
    /** @param {number} offset @param {number} length @returns {Uint8Array} */
    read(offset, length){
        void [offset, length]; // cold: what has bytes answers them itself
        return NOTHING;
    }

    /** How many of the bytes were taken. @param {Uint8Array} bytes @returns {number} */
    write(bytes){
        return bytes.length;
    }

    /** One more descriptor holds it. */
    retain(){}

    close(){}
}

/** The null device: what is written to it goes nowhere, and a read is the end at once. */
export class NullDevice extends OwnNode {}

/** The null device as an open file, for a handle of kernel32's on it. cold: once a handle. */
export const nullFile = ()=>({ node: new NullDevice(), path: '', position: 0, read: true,
    write: true });

/**
 * A pipe: the bytes not yet dropped, and where the first of them is. Each end keeps its position
 * as a file descriptor does. The reading end's is the count of bytes taken, so a read at it takes
 * what was written after them, and the byte text mode looks at past a CR - which the runtime keeps
 * aside for a pipe - is looked at without being taken. The writing end adds to the end.
 *
 * A read of an empty pipe answers nothing at once rather than waiting for a writer: the pipe has
 * no second thread of the process to wait on.
 */
export class Pipe extends OwnNode {
    /** The offset of `bytes[0]` in everything ever written. */
    base = 0;

    bytes = NOTHING;

    /** The ends open, each descriptor's hold counted. */
    holds = 2;

    /** The bytes written and not taken by a read at `position`. @param {number} position */
    available(position){
        return Math.max(0, this.base + this.bytes.length - position);
    }

    /** @param {number} offset @param {number} length */
    read(offset, length){
        const start = Math.max(0, offset - this.base);
        const taken = this.bytes.slice(start, start + length);
        if (start > KEEP)
        {
            this.bytes = this.bytes.slice(start);
            this.base += start;
        }
        return taken;
    }

    /** @param {Uint8Array} bytes */
    write(bytes){
        const grown = new Uint8Array(this.bytes.length + bytes.length);
        grown.set(this.bytes);
        grown.set(bytes, this.bytes.length);
        this.bytes = grown;
        return bytes.length;
    }

    retain(){
        this.holds++;
    }

    close(){
        this.holds = Math.max(0, this.holds - 1);
        if (this.holds === 0)
        {
            this.bytes = NOTHING;
        }
    }
}

/**
 * A pipe of kernel32's under a descriptor made of its handle: its bytes come as they are written,
 * and a read of what is not there yet waits. What was taken of it and not read stays here.
 */
export class HandlePipe extends Pipe {
    /** Whether its writers are gone, or it was refused. */
    isOver = false;

    /** @param {PipeTransfers} transfers */
    constructor(transfers){
        super();
        this.transfers = transfers;
    }

    /**
     * From `least` bytes, which it waits for, to `length`: fewer only at the end.
     *
     * @param {number} offset @param {number} length @param {number} [least]
     * @returns {any}  the bytes, or a promise of them
     */
    read(offset, length, least = 1){
        if (this.isOver || length === 0 || this.available(offset) >= Math.min(least, length))
        {
            return super.read(offset, length);
        }
        const answer = this.transfers.read(length);
        return answer instanceof Promise ? this.later(answer, offset, length, least)
            : this.came(answer, offset, length, least);
    }

    /** @param {Promise<PipeAnswer>} answer @param {number} offset @param {number} length
     * @param {number} least */
    later(answer, offset, length, least){
        // cold: a wait for the writer.
        return answer.then(one=>this.came(one, offset, length, least));
    }

    /** @param {PipeAnswer} answer @param {number} offset @param {number} length
     * @param {number} least @returns {any} */
    came(answer, offset, length, least){
        const bytes = answer.bytes ?? NOTHING;
        // An error, or a message of no bytes, which the runtime takes for the end too.
        this.isOver = bytes.length === 0;
        super.write(bytes);
        return this.read(offset, length, least);
    }

    /** @param {Uint8Array} bytes */
    write(bytes){
        const answer = this.transfers.write(bytes);
        // One on its way to another worker's pipe is taken.
        return answer instanceof Promise || answer.status === 0 ? bytes.length : 0;
    }
}

/** @typedef {Object} PipeTransfers
 * @property {(length: number) => PipeAnswer | Promise<PipeAnswer>} read
 * @property {(bytes: Uint8Array) => PipeAnswer | Promise<PipeAnswer>} write */
/** @typedef {{ status: number, bytes?: Uint8Array }} PipeAnswer */

/** @param {Uint8Array} taken @param {(bytes: Uint8Array, at: number) => void} put */
const given = (taken, put)=>{
    put(taken, 0);
    return taken.length;
};
/** @param {Promise<Uint8Array>} taken @param {(bytes: Uint8Array, at: number) => void} put */
const givenLater = (taken, put)=>
    // cold: a wait for a pipe's writer.
    taken.then(bytes=>given(bytes, put));

/**
 * The volume with such nodes in it: one is read, written, held and closed by itself, everything
 * else is the volume's.
 *
 * @template {{ read: Function, readInto: Function, write: Function, close: Function,
 *     retain?: Function, sizeOf?: Function, changeKind?: Function,
 *     hasWritableView?: Function }} T
 * @param {T} files
 * @returns {T}
 */
export function withOwnNodes(files){
    const own = {
        /** @param {any} node @param {number} offset @param {number} length */
        read: (node, offset, length)=>(node instanceof OwnNode ? node.read(offset, length)
            : files.read(node, offset, length)),

        /**
         * @param {any} node @param {number} offset @param {number} length
         * @param {(bytes: Uint8Array, at: number) => void} put
         * @returns {number | Promise<number>}
         */
        readInto(node, offset, length, put){
            if (!(node instanceof OwnNode))
            {
                return files.readInto(node, offset, length, put);
            }
            const taken = node.read(offset, length);
            return taken instanceof Promise ? givenLater(taken, put) : given(taken, put);
        },

        /** @param {any} node @param {number} offset @param {Uint8Array} bytes
         * @param {boolean} [lent]  as the volume's */
        write: (node, offset, bytes, lent)=>(node instanceof OwnNode ? node.write(bytes)
            : files.write(node, offset, bytes, lent)),

        /** None has a size: a pipe has no end but its writers', and a device none.
         * @param {any} node @returns {number | undefined} */
        sizeOf: node=>(node instanceof OwnNode ? undefined : files.sizeOf?.(node)),

        /** Nobody changes one but by these calls, so no word tells of it: below zero.
         * @param {any} node @returns {number} */
        changeKind: node=>(node instanceof OwnNode ? -1 : files.changeKind?.(node) ?? -1),

        /** @param {any} node */
        hasWritableView: node=>!(node instanceof OwnNode)
            && (files.hasWritableView?.(node) ?? false),

        /** @param {any} node */
        retain: node=>(node instanceof OwnNode ? node.retain() : files.retain?.(node)),

        /** @param {any} node */
        close(node){
            if (!(node instanceof OwnNode))
            {
                return files.close(node);
            }
            node.close();
            return true;
        },
    };
    // The volume's other calls are its own, bound to it, whatever kind of
    // object it is.
    return /** @type {T} */ (new Proxy(files, {
        get(target, key){
            if (Object.hasOwn(own, key))
            {
                return own[/** @type {keyof typeof own} */ (key)];
            }
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    }));
}

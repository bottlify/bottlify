/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Recorded calls as bytes: one record a batch, written as the calls are made
 * where the played side reads them -- a root's ring (`ring.js`) -- so that a
 * frame of thousands of calls crosses as a few records rather than as
 * thousands of objects to clone.
 *
 * A value is a tag and what it holds: a number as a 32-bit integer or a
 * double, a string by its number in a table both ends build -- its text
 * where it is first sent -- bytes aligned to eight so the reader views them
 * where they lie, an array or a structure member by member, and one of the
 * device's objects by its number. A structure is a shape, its keys, which
 * both ends number as it is first sent from a place (`Site`), and its values.
 *
 * A call is its object's number, its method, its arguments, and after them
 * what making it gave: the guest addresses its allocations got, what the
 * caller's services answered, where the program's memory it reads lies (never
 * its bytes), and whether -- and as which -- the caller waits for its answer.
 */

import { sizedList } from '../internal/sized-list.js';
import { textOf } from '@bottlify/cellar/advanced';
import { GuestSpan, RunMarks, putBytes } from '../internal/guest-span.js';
import { wholeAddress } from '../../../system/address.js';

/**
 * What a record is. A FENCE, its number after it, is answered once the played side
 * has played every record before it (`fence`): what a call it could not lend waits on.
 */
export const OP = { CALL: 1, GET: 2, SET: 3, LENT: 5, FENCE: 6, RUN: 7 };
/**
 * A run of a program's ring: after its byte words alone, at a multiple of eight bytes. Its length
 * in bytes with its kind (`OP.RUN`), the object it is of, the ring's first byte and its reader's
 * words as words of the run's memory, where the run begins and ends in the ring, whether it is read
 * through once played, and how many there are of what follows: the numbers of the objects its
 * records name, each one more and 0 for none; two words a run before it that nobody was told of,
 * from and to; two a mark (`RunMarks`); five a lend; two an allocation.
 */
export const RUN_WORD = Object.freeze({ BYTES: 0, OBJECT: 1, RING: 2, READER: 3, FROM: 4, TO: 5,
    THROUGH: 6, OBJECTS: 7, BEFORE: 8, MARKS: 9, LENDS: 10, ALLOCS: 11, HEAD: 12 });
/**
 * Where the run handed on lies: its ring's first byte and its reader's words in the run's memory,
 * from where to where in the ring, and the runs before it nobody was told of yet, from and to, the
 * first `waiting` numbers of `unread`: written over, as a list emptied gives its room back.
 *
 * @typedef {{ ring: number, reader: number, from: number, to: number, unread: number[],
 *     waiting: number }} RunPlace
 */
/** What an error calls each of them. @type {Record<number, string>} */
const OP_NAMES = Object.fromEntries(Object.entries(OP).map(([name, op])=>[op, name]));

/** A string's number when it is sent for the first time, its text following. */
const NEW_STRING = 0xffffffff;
/** A string sent where it stands, its text following, and not numbered. */
const INLINE_STRING = 0xfffffffe;

const TAG = {
    UNDEFINED: 0, NULL: 1, FALSE: 2, TRUE: 3, INT: 4, DOUBLE: 5, STRING: 6, ARRAY: 7,
    OBJECT: 8, BYTES: 9, REF: 10, SERVICE: 11, NEW_SHAPE: 12, SHAPE: 13, FLAT: 14,
    MAP: 15, SET: 16, LIST: 18, REFS: 19, PLACE: 20,
};

/**
 * The same argument, member or array element often has the same keys.
 * Its shape number saves sending them again. A flat shape also fixes the
 * nested layout, so its numbers can go as doubles without tags.
 *
 * @typedef {{ keys: string[] | null, id: number, members: (Site | undefined)[],
 *     element?: Site, flat: boolean, leaves: number }} Site
 */

/** @returns {Site} */
export function createSite(){
    return { keys: null, id: -1, members: [], flat: false, leaves: 0 };
}

/** @param {Site} site @param {number} index */
const memberSite = (site, index)=>(site.members[index] ??= createSite());

/** The kinds of typed array, by number. */
const ARRAYS = [Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array,
    Float32Array, Float64Array, Uint8ClampedArray];
/** @type {Map<Function, number>} */
const KINDS = new Map(ARRAYS.map((type, kind)=>[type.prototype.constructor, kind]));
// The allocation watch may wrap a global constructor before or after
// this module loads. It never changes an instance's prototype.
const BYTE_KIND = ARRAYS.indexOf(Uint8Array);

/**
 * What a call record holds after its arguments, one bit each. LENT: the
 * program's memory the call reads, as where it lies -- address, length and
 * the fence sequence the played side publishes once the call has read it
 * (`fence.js`) -- rather than its bytes. REFUSED holds nothing: the program was
 * refused what the call makes.
 */
export const SECTION = { ALLOCS: 1, REPLIES: 2, REFUSED: 4, MARKS: 8, LENT: 16 };

/** How the caller waits for a call: not at all, for its answer, or when the played side holds it. */
export const WAIT = { NONE: 0, ANSWER: 1, PACED: 2 };

/**
 * What a value of the device's is on the wire: its number, `SERVICE_REF` for
 * a service of the caller's, or undefined for anything else -- which is sent
 * member by member, unless a member is a function: then it is an object of
 * another device's, and goes as null, or as a service when it is an argument
 * itself, which `value` says.
 *
 * @typedef {(object: object) => number | undefined} RefOf
 */
export const SERVICE_REF = -1;

const encoder = new TextEncoder();

/**
 * A record writer with reservations backed by the ring or a deferred reply.
 * @typedef {Object} WriterSink
 * @property {Uint8Array} bytes  the ring's bytes, which every reservation is an offset of
 * @property {Pick<import('@bottlify/cellar').Ring['record'],
 *     'hold' | 'length' | 'granted' | 'maxField' | 'wrote' | 'abandon'>} record
 * @property {(least: number) => number} room  where `least` bytes or more lie at its end
 * @property {(run: Uint8Array) => void} run  all of `run` at the record's end, across parts
 */

/**
 * An object whose methods are its class's, which a walk of its own members does not meet: every
 * class of a device's objects counts its references, as COM's do. @param {any} value
 */
export const isCounted = value=>typeof value.addRef === 'function';

/**
 * The longest text of an argument that is numbered, and how many texts a table holds at which no
 * more of them are: a number is kept on both sides for good, and a program's shaders, each a
 * text of its own, were all kept so. A call's name always is, being asked for by its number.
 */
const TEXT_NUMBERED = 64;
const TEXTS_MOST = 4096;

/**
 * The writer fills each reservation in place. A new reservation may move the record
 * or publish the part just written, so only the current reservation can be revised.
 *
 * @param {WriterSink} sink
 * @param {Object} [options]
 * @param {number} [options.strings]  how many strings are numbered, their text sent once;
 *     past that each goes where it stands, as a failure says something new every time
 */
export function createWriter(sink, { strings: most = Infinity } = {}){
    const { record } = sink;
    let { bytes } = sink;
    let view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    /**
     * The room the last reservation gave, `from` to `end` in `bytes`, written up to `at`;
     * `done`, the record's bytes before `from`. `begun` once the record holds anything.
     */
    let from = 0;
    let at = 0;
    let end = 0;
    let done = 0;
    let begun = false;
    /** @type {Map<string, number>} */
    const strings = new Map();
    let shapes = 0;
    /** What the record being written teaches its reader, unlearnt where it is given up: the
     * strings and shapes numbered before it, and the places it gave a shape. @type {Site[]} */
    const taught = [];
    let stringsBefore = 0;
    let shapesBefore = 0;

    /** Where the batch's end is, counted from its start. */
    const length = ()=>done + at - from;
    /** @param {number} more */
    const grow = more=>{
        if (!begun)
        {
            record.hold();
            begun = true;
        }
        else if (at > from)
        {
            record.wrote(at - from);
        }
        done = record.length();
        // Nothing held while the room is asked for: a wait that throws leaves no room behind.
        from = at = end = 0;
        from = at = sink.room(more);
        if (sink.bytes !== bytes)
        {
            bytes = sink.bytes;
            view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        }
        end = from + record.granted();
    };
    /** @param {number} more */
    const room = more=>{
        if (at + more > end)
        {
            grow(more);
        }
    };
    /** What is written told to the record, no room held: the next write asks for some. */
    const settle = ()=>{
        if (at > from)
        {
            record.wrote(at - from);
        }
        done = record.length();
        from = at = end = 0;
    };
    /** @param {number} value */
    const emit8 = value=>{
        room(1);
        bytes[at++] = value;
    };
    /** @param {number} value */
    const emit32 = value=>{
        room(4);
        view.setUint32(at, value >>> 0, true);
        at += 4;
    };
    /**
     * @param {string} text
     * @returns {number} its number, which may be written for it from here on
     */
    const emitString = text=>{
        const id = strings.get(text);
        if (id !== undefined)
        {
            emit32(id);
            return id;
        }
        const numbered = strings.size < most;
        if (numbered)
        {
            strings.set(text, strings.size);
        }
        emitText(text, numbered ? NEW_STRING : INLINE_STRING);
        return numbered ? strings.size - 1 : -1;
    };
    /** @param {string} text @param {number} how */
    const emitText = (text, how)=>{
        const encoded = encoder.encode(text);
        emit32(how);
        emit32(encoded.length);
        carry(encoded, 0, encoded.length);
    };
    /** A text handed over, numbered only while it is short and few are. @param {string} text */
    const emitArgument = text=>{
        if (text.length <= TEXT_NUMBERED && (strings.size < TEXTS_MOST || strings.has(text)))
        {
            emitString(text);
            return;
        }
        emitText(text, INLINE_STRING);
    };
    /** The least bytes of the program's a call hands over that go as their place, and who is told
     * of each to lend it (`placing`). */
    let placedFrom = Infinity;
    /** @type {(address: number, length: number) => boolean} */
    let placed = ()=>false;
    /** @param {ArrayBufferView | GuestSpan} array */
    const typed = array=>{
        const kind = array instanceof GuestSpan ? BYTE_KIND : KINDS.get(array.constructor) ?? -1;
        if (kind < 0)
        {
            throw new TypeError('remote: a call passed bytes of a kind the wire does not carry');
        }
        const byteLength = array instanceof GuestSpan ? array.length : array.byteLength;
        if (!Number.isInteger(byteLength) || byteLength < 0 || byteLength > 0xffffffff)
        {
            throw new RangeError('remote: typed argument length does not fit the wire');
        }
        if (array instanceof GuestSpan && byteLength >= placedFrom
            && placed(array.address, byteLength))
        {
            room(13);
            bytes[at++] = TAG.PLACE;
            view.setFloat64(at, array.address, true);
            view.setUint32(at + 8, byteLength, true);
            at += 12;
            return;
        }
        room(16);
        bytes[at++] = TAG.BYTES;
        bytes[at++] = kind;
        view.setUint32(at, byteLength, true);
        at += 4;
        // Aligned in the batch, which its reader views whole: in place, or gathered from parts.
        at += -length() & 7;
        if (array instanceof GuestSpan)
        {
            carry(array, 0, byteLength);
            return;
        }
        // Bytes go as they are; another kind is seen as its bytes.
        const run = array instanceof Uint8Array ? array
            : new Uint8Array(array.buffer, array.byteOffset, byteLength);
        if (at + byteLength <= end)
        {
            carry(run, 0, byteLength);
            return;
        }
        settle();
        sink.run(run);
        done = record.length();
    };

    /**
     * Whether a list is of objects the other side has by number and of nulls alone, as a run's
     * is, its numbers then in `numbers`: one more than each, and none for a null.
     *
     * @param {readonly any[]} items @param {RefOf} refOf
     */
    const numbered = (items, refOf)=>{
        if (items.length > numbers.length)
        {
            numbers = new Uint32Array(items.length * 2);
        }
        for (let index = 0; index < items.length; index++)
        {
            const item = items[index];
            const ref = item === null ? -1 : typeof item === 'object' ? refOf(item) : undefined;
            if (ref === undefined || (ref === SERVICE_REF && item !== null))
            {
                return false;
            }
            numbers[index] = ref + 1;
        }
        return true;
    };
    let numbers = new Uint32Array(64);

    /**
     * `size` bytes of a source from `start` into the batch, a part at a time: each part's room
     * is reserved before guest memory is read, since waiting for room can run other work and
     * must not hold a Cellar read open.
     *
     * @param {import('../internal/guest-span.js').ByteSource} source @param {number} start
     * @param {number} size
     */
    const carry = (source, start, size)=>{
        for (let offset = start; offset < start + size;)
        {
            room(1);
            const part = Math.min(end - at, start + size - offset);
            putBytes(bytes, at, source, offset, part);
            at += part;
            offset += part;
        }
    };

    /**
     * @param {any} item @param {RefOf} refOf @param {number} [depth]
     * @param {Site} [site]  where in a call the value is, for a structure's shape
     * @returns {boolean} whether an argument was a service, sent as one
     */
    const value = (item, refOf, depth = 0, site = undefined)=>{
        switch (typeof item)
        {
            case 'number':
                if ((item | 0) === item && !Object.is(item, -0))
                {
                    room(5);
                    bytes[at++] = TAG.INT;
                    view.setInt32(at, item, true);
                    at += 4;
                }
                else
                {
                    room(9);
                    bytes[at++] = TAG.DOUBLE;
                    view.setFloat64(at, item, true);
                    at += 8;
                }
                return false;
            case 'boolean':
                emit8(item ? TAG.TRUE : TAG.FALSE);
                return false;
            case 'undefined':
            case 'symbol':
                // A symbol is the caller's own mark -- what an out-structure
                // held before the call -- and means nothing to a device.
                emit8(TAG.UNDEFINED);
                return false;
            case 'string':
                emit8(TAG.STRING);
                emitArgument(item);
                return false;
            case 'object':
                break;
            default:
                throw new TypeError(
                    `remote: a call passed a ${typeof item}, which cannot be replayed`);
        }
        if (item === null || depth > 16)
        {
            emit8(TAG.NULL);
            return false;
        }
        if (ArrayBuffer.isView(item) || item instanceof GuestSpan)
        {
            typed(item);
            return false;
        }
        const ref = refOf(item);
        if (ref !== undefined)
        {
            if (ref === SERVICE_REF)
            {
                emit8(TAG.SERVICE);
            }
            else
            {
                room(5);
                bytes[at++] = TAG.REF;
                view.setUint32(at, ref, true);
                at += 4;
            }
            return false;
        }
        if (item instanceof Map || item instanceof Set)
        {
            emit8(item instanceof Map ? TAG.MAP : TAG.SET);
            emit32(item.size);
            for (const entry of item)
            {
                if (item instanceof Map)
                {
                    value(entry[0], refOf, depth + 1);
                    value(entry[1], refOf, depth + 1);
                }
                else
                {
                    value(entry, refOf, depth + 1);
                }
            }
            return false;
        }
        if (Array.isArray(item))
        {
            emit8(TAG.ARRAY);
            emit32(item.length);
            const element = site ? (site.element ??= createSite()) : undefined;
            for (let index = 0; index < item.length; index++)
            {
                value(item[index], refOf, depth + 1, element);
            }
            return false;
        }
        if (site?.keys && site.flat)
        {
            room(5 + site.leaves * 8);
            const start = at;
            bytes[at++] = TAG.FLAT;
            view.setUint32(at, site.id, true);
            at += 4;
            if (flat(item, site))
            {
                return false;
            }
            at = start;
        }
        if (isCounted(item))
        {
            emit8(depth === 0 ? TAG.SERVICE : TAG.NULL);
            return depth === 0;
        }
        // A late key change or a method can change the tag after the first part
        // has already gone. Check both before writing any member.
        let previous = site?.keys;
        let count = 0;
        for (const key in item)
        {
            if (typeof item[key] === 'function')
            {
                emit8(depth === 0 ? TAG.SERVICE : TAG.NULL);
                return depth === 0;
            }
            if (previous && key !== previous[count])
            {
                previous = null;
            }
            count++;
        }
        const knownShapes = shapes;
        room(5);
        if (site && previous?.length === count)
        {
            bytes[at++] = TAG.SHAPE;
            view.setUint32(at, site.id, true);
            at += 4;
            for (let index = 0; index < count; index++)
            {
                value(item[previous[index]], refOf, depth + 1, memberSite(site, index));
            }
            // SHAPE tags each member. FLAT relies on the original child shapes,
            // so a changed child needs a fresh definition before the next FLAT.
            if (site.flat && shapes !== knownShapes)
            {
                site.keys = null;
            }
            return false;
        }
        bytes[at++] = site ? TAG.NEW_SHAPE : TAG.OBJECT;
        view.setUint32(at, count, true);
        at += 4;
        /** @type {string[]} */
        const keys = [];
        if (site)
        {
            site.members = [];
        }
        for (const key in item)
        {
            emitString(key);
            value(item[key], refOf, depth + 1, site ? memberSite(site, keys.length) : undefined);
            keys.push(key);
        }
        if (site)
        {
            // Flat when every member is a number or a flat structure of its
            // own: what the reader works out from the same values' tags.
            let leaves = 0;
            let flatAll = true;
            for (let index = 0; index < keys.length && flatAll; index++)
            {
                const member = item[keys[index]];
                const child = site.members[index];
                if (typeof member === 'number')
                {
                    leaves++;
                }
                else if (member !== null && typeof member === 'object' && child?.keys && child.flat
                    && child.id >= knownShapes)
                {
                    leaves += child.leaves;
                }
                else
                {
                    flatAll = false;
                }
            }
            // A flat write can fail partway through and must fit one reservation.
            site.flat = flatAll && 5 + leaves * 8 <= record.maxField;
            site.leaves = leaves;
            site.keys = keys;
            site.id = shapes++;
            taught.push(site);
        }
        return false;
    };

    /**
     * A structure's values as doubles, depth first, in its place's shape;
     * false when it is not that shape, or a value is not a number.
     *
     * @param {any} item @param {Site} site
     * @returns {boolean}
     */
    const flat = (item, site)=>{
        const keys = /** @type {string[]} */ (site.keys);
        let index = 0;
        for (const key in item)
        {
            if (index >= keys.length || key !== keys[index])
            {
                return false;
            }
            const member = item[key];
            if (typeof member === 'number')
            {
                if (site.members[index]?.keys)
                {
                    return false;
                }
                view.setFloat64(at, member, true);
                at += 8;
            }
            else
            {
                const child = site.members[index];
                if (member === null || typeof member !== 'object' || !child?.keys
                    || !flat(member, child))
                {
                    return false;
                }
            }
            index++;
        }
        return index === keys.length;
    };

    const writer = {
        u8: emit8,
        u32: emit32,
        /** @param {number} number */
        f64(number){
            room(8);
            view.setFloat64(at, number, true);
            at += 8;
        },
        /**
         * A guest address, whole as two dwords: a 64-bit process's memory,
         * shared memory in a space too, lies past 4 GiB.
         *
         * @param {number} address
         */
        address(address){
            writer.whole(wholeAddress(address));
        },
        /**
         * The address at `index` of a list: read here, as one handed to this call past 1 GiB
         * is an object made for it.
         *
         * @param {import('../internal/number-list.js').NumberList} list @param {number} index
         */
        addressAt(list, index){
            const address = wholeAddress(list.numbers[index]);
            emit32(address % 2 ** 32);
            emit32(Math.floor(address / 2 ** 32));
        },
        /**
         * A safe integer as two dwords: a lend's number reaches 2^49.
         *
         * @param {number} integer
         */
        whole(integer){
            // Both here: a dword past 2^30 handed to another function is an object of V8's.
            room(8);
            view.setUint32(at, integer % 2 ** 32, true);
            view.setUint32(at + 4, Math.floor(integer / 2 ** 32), true);
            at += 8;
        },
        /**
         * A read-back reply: the guest destination followed by the bytes.
         * The record length gives the byte count, even across ring parts.
         * @param {number} address @param {Uint8Array} data
         */
        writeBack(address, data){
            writer.address(address);
            if (data.length)
            {
                settle();
                sink.run(data);
                done = record.length();
            }
        },
        value,
        /**
         * A run's list of the objects its records name (`runCommands`), which the played
         * method reads for the call alone: read into the reading's own list, good until
         * the call is played as its arguments are, where an array is read into a new one.
         *
         * @param {readonly any[]} items @param {RefOf} refOf
         */
        list(items, refOf){
            if (numbered(items, refOf))
            {
                emit8(TAG.REFS);
                emit32(items.length);
                for (let index = 0; index < items.length; index++)
                {
                    emit32(numbers[index]);
                }
                return;
            }
            emit8(TAG.LIST);
            emit32(items.length);
            for (let index = 0; index < items.length; index++)
            {
                value(items[index], refOf, 1);
            }
        },
        string: emitString,
        /**
         * A call record's head: its object, its method by a number `string`
         * gave, and how many arguments follow.
         *
         * @param {number} target @param {number} name @param {number} count
         */
        call(target, name, count){
            room(10);
            bytes[at] = OP.CALL;
            view.setUint32(at + 1, target, true);
            view.setUint32(at + 5, name, true);
            bytes[at + 9] = count;
            at += 10;
        },
        /**
         * Bytes of the program's, `least` of them or more, go as where they lie, `told` of each:
         * the call lends them. By value they go through the ring, and the reader has to find room
         * for the whole record in one piece.
         *
         * @param {number} least @param {(address: number, length: number) => boolean} told  answers
         *     whether it may
         */
        placing(least, told){
            placedFrom = least;
            placed = told;
        },
        /** The marks of a run sent as its bytes (`SECTION.MARKS`), read where they lie.
         * @param {RunMarks} marks */
        marks({ words, at: first, count }){
            room(12 + count * 8);
            at += -length() & 7;
            view.setUint32(at, count, true);
            view.setUint32(at + 4, 0, true);
            at += 8;
            for (let k = first; k < first + count * 2; k++)
            {
                emit32(words[k]);
            }
        },
        /**
         * The objects a run names by their numbers, for the record of it (`ran`): taken before it
         * is played, which may let go of them.
         *
         * @param {readonly any[]} items @param {RefOf} refOf
         */
        names(items, refOf){
            if (items.length > numbers.length)
            {
                numbers = new Uint32Array(items.length * 2);
            }
            for (let index = 0; index < items.length; index++)
            {
                const item = items[index];
                const ref = item === null ? undefined : refOf(item);
                numbers[index] = ref === undefined || ref === SERVICE_REF ? 0 : ref + 1;
            }
        },
        /**
         * The record of a run just played where it lies (`RUN_WORD`), its objects those `names` was
         * given. Its lends and its allocations are as a call's.
         *
         * @param {number} target @param {RunPlace} run
         * @param {boolean} through @param {number} objects  how many
         * @param {RunMarks | null} marks
         * @param {import('../internal/number-list.js').NumberList} lent
         * @param {import('../internal/number-list.js').NumberList} allocs
         */
        ran(target, run, through, objects, marks, lent, allocs){
            const marked = marks === null ? 0 : marks.count;
            const lends = lent.length / 3;
            const before = through ? run.waiting : 0;
            // Of whole eights, as its kind is in the bits below.
            const size = (RUN_WORD.HEAD + objects + before + marked * 2 + lends * 5
                + allocs.length * 2 + 1 & ~1) * 4;
            room(8 + size);
            bytes[at++] = OP.RUN;
            at += -length() & 7;
            const over = at + size;
            view.setUint32(at, size | OP.RUN, true);
            view.setUint32(at + RUN_WORD.OBJECT * 4, target, true);
            view.setUint32(at + RUN_WORD.RING * 4, run.ring / 4, true);
            view.setUint32(at + RUN_WORD.READER * 4, run.reader / 4, true);
            view.setUint32(at + RUN_WORD.FROM * 4, run.from, true);
            view.setUint32(at + RUN_WORD.TO * 4, run.to, true);
            view.setUint32(at + RUN_WORD.THROUGH * 4, through ? 1 : 0, true);
            view.setUint32(at + RUN_WORD.OBJECTS * 4, objects, true);
            view.setUint32(at + RUN_WORD.BEFORE * 4, before / 2, true);
            view.setUint32(at + RUN_WORD.MARKS * 4, marked, true);
            view.setUint32(at + RUN_WORD.LENDS * 4, lends, true);
            view.setUint32(at + RUN_WORD.ALLOCS * 4, allocs.length, true);
            at += RUN_WORD.HEAD * 4;
            for (let k = 0; k < objects; k++, at += 4)
            {
                view.setUint32(at, numbers[k], true);
            }
            for (let k = 0; k < before; k++, at += 4)
            {
                view.setUint32(at, run.unread[k], true);
            }
            for (let k = 0; k < marked * 2; k++, at += 4)
            {
                const { words, at: first } = /** @type {RunMarks} */ (marks);
                view.setUint32(at, words[first + k], true);
            }
            for (let k = 0; k < lent.length; k += 3, at += 20)
            {
                setWhole(view, at, wholeAddress(lent.numbers[k]));
                view.setUint32(at + 8, lent.numbers[k + 1], true);
                setWhole(view, at + 12, lent.numbers[k + 2]);
            }
            for (let k = 0; k < allocs.length; k++, at += 8)
            {
                setWhole(view, at, wholeAddress(allocs.numbers[k]));
            }
            at = over;
        },
        /** Whether anything has been written since the last `finish`. */
        empty: ()=>!begun || length() === 0,
        /** How many bytes are written. */
        size: length,
        /**
         * The batch written told whole to the record, which is left begun for its sender to
         * end (`ring.js`): its length. The next write begins another, once this one is `sent`
         * or given up (`drop`).
         *
         * @returns {number}
         */
        finish(){
            const written = length();
            settle();
            begun = false;
            done = 0;
            return written;
        },
        /** The record is out, its reader will know what it taught. */
        sent(){
            taught.length = 0;
            stringsBefore = strings.size;
            shapesBefore = shapes;
        },
        /**
         * The batch given up: where its sender abandoned the record, or found the ring closed.
         * A record begun and empty is abandoned here, as nothing of it went.
         */
        drop(){
            if (begun)
            {
                record.abandon();
            }
            begun = false;
            from = at = end = done = 0;
            // The reader never saw it, so it knows no string or shape numbered in it.
            if (strings.size > stringsBefore)
            {
                [...strings.keys()].slice(stringsBefore).forEach(text=>strings.delete(text));
            }
            for (let k = 0; k < taught.length; k++)
            {
                taught[k].keys = null;
            }
            taught.length = 0;
            shapes = shapesBefore;
        },
    };
    return writer;
}

/**
 * @typedef {Object} ReadCall
 * @property {number} op
 * @property {number} t
 * @property {string} [m]          the method, or the property got or set
 * @property {any[]} [a]           its arguments
 * @property {any} [v]             the value set
 * @property {any[]} [replies]
 * @property {DataView} [batch]  borrowed only inside the reader's callback
 * @property {number} allocAt  byte of the first allocation address, zero without a section
 * @property {number} allocCount  number of recorded allocation answers
 * @property {boolean} refused  whether the program was refused what it makes
 * @property {number} lentAt  byte of the first lend in that batch
 * @property {number} lentCount  how many successive lends to read
 * @property {number} [wait]       one of `WAIT`
 * @property {number} runAt  byte of a run's head (`RUN_WORD`)
 * @property {number} [serial]     a waited call's number, which its answer comes back under;
 *     a FENCE's number
 */

/** An address, a byte count and a slot or fence sequence. */
const LEND_BYTES = 8 + 4 + 8;

/** @param {DataView} view @param {number} at @param {number} integer */
const setWhole = (view, at, integer)=>{
    view.setUint32(at, integer % 2 ** 32, true);
    view.setUint32(at + 4, Math.floor(integer / 2 ** 32), true);
};
/** @param {DataView} view @param {number} at */
const wholeAt = (view, at)=>view.getUint32(at, true) + view.getUint32(at + 4, true) * 2 ** 32;

/**
 * The device asks for each address while the recorded call is still on the ring.
 * @param {ReadCall} call @param {number} index
 */
export function allocationAt(call, index){
    if (!call.batch || index < 0 || index >= call.allocCount)
    {
        throw new RangeError('remote: allocation outside its batch');
    }
    return wholeAt(call.batch, call.allocAt + index * 8);
}

/**
 * Borrow a read-back until the synchronous guest write finishes.
 * @param {ArrayBufferLike} buffer @param {number} start @param {number} length
 * @param {(address: number, bytes: Uint8Array) => void} write
 */
export function readWriteBack(buffer, start, length, write){
    if (length < 8)
    {
        throw new RangeError('remote: short read-back record');
    }
    const address = wholeAddress(wholeAt(new DataView(buffer, start, 8), 0));
    write(address, new Uint8Array(buffer, start + 8, length - 8));
}

/**
 * Read straight from the wire before the player calls the device. Only
 * numbers reach the consumer, so even a deferred read keeps no ring view.
 * @param {ReadCall} call
 * @param {(slot: number, address: number, length: number) => void} take
 */
export function eachLend(call, take){
    const view = call.batch;
    if (!view)
    {
        if (call.lentCount)
        {
            throw new Error('remote: lends read outside their batch');
        }
        return;
    }
    const end = call.lentAt + call.lentCount * LEND_BYTES;
    for (let at = call.lentAt; at < end; at += LEND_BYTES)
    {
        take(wholeAt(view, at + 12), wholeAt(view, at), view.getUint32(at + 8, true));
    }
}

/** What a reader looks at between batches. */
const NO_BATCH = new ArrayBuffer(0);
const NO_WORDS = new Uint32Array(0);

/**
 * The reading end: its string table outlives every batch.
 *
 * Reading is the largest part of what a batch costs the played side's
 * thread, and what it costs is objects and calls, not bytes. So the batch
 * and the place in it are the reader's own, set by `read` rather than held
 * by functions made again for every batch; every call is one object of one
 * layout, all its fields there from the start, rather than one that grows a
 * field at a time into a layout of its own for each kind of record; and an
 * integer argument, most of them, is read where the arguments are.
 *
 * A batch may lie in shared memory -- a ring's record, read in place -- at
 * an offset of its buffer (`read`'s `start`, a multiple of eight as the
 * writer's room is): its bytes are viewed there, its text copied out first,
 * as a browser decodes no view of shared memory.
 *
 * @param {Object} options
 * @param {(number: number) => any} options.ref      a device object by its number
 * @param {() => any} options.service                 what stands in for a caller's service
 * @param {string} [options.run]  A synchronous method taking records and objects.
 *     For byte records it accepts the batch bytes and two trailing bounds.
 * @param {boolean} [options.owned]  bytes are copied out of the batch rather than
 *     viewed where they lie: for values kept past the reading, as answers are
 * @param {import('../../../system/port.js').Port} [options.guest]  the program's memory, where
 *     bytes sent as their place are read (`Writer.placing`)
 */
export function createReader({ ref, service, owned = false, run, guest }){
    /** @type {string[]} */
    const strings = [];
    /**
     * Each shape: its keys, and for a flat one each member's child shape, or
     * -1 for a number.
     *
     * @type {{ keys: string[], kinds: number[] | null }[]}
     */
    const shapes = [];
    /** The batch being read and where in it: `read`'s, the one before put back after it. */
    /** @type {ArrayBufferLike} */
    let buffer = NO_BATCH;
    /** @type {DataView} */
    let view = new DataView(NO_BATCH);
    /** @type {Uint8Array} */
    let bytes = new Uint8Array(NO_BATCH);
    /** @type {Uint32Array} */
    let words = new Uint32Array(NO_BATCH);
    /** Where in `buffer` the reading is, where the batch begins and where it ends. */
    let at = 0;
    let base = 0;
    let end = 0;
    /**
     * `buffer` read whole, a batch a range of it: batch after batch lies in one memory, and
     * views of each were made at every batch.
     *
     * @param {ArrayBufferLike} batch @param {number} start @param {number} size
     */
    const over = (batch, start, size)=>{
        if (batch !== buffer || view.byteLength !== batch.byteLength)
        {
            buffer = batch;
            view = new DataView(batch);
            bytes = new Uint8Array(batch);
            // A memory of 4 GiB has a length that a shift takes for 0.
            words = new Uint32Array(batch, 0, Math.floor(batch.byteLength / 4));
        }
        at = start;
        base = start;
        end = start + size;
        if (end > view.byteLength)
        {
            throw new RangeError('remote: a batch past the end of its memory');
        }
    };
    /**
     * The batch read before put back; the memory of the last one read stays, for the next.
     *
     * @param {ArrayBufferLike} outer @param {number} outerAt @param {number} outerBase
     * @param {number} outerEnd
     */
    const backTo = (outer, outerAt, outerBase, outerEnd)=>{
        if (depth > 0 && outer !== buffer)
        {
            over(outer, outerBase, outerEnd - outerBase);
        }
        at = outerAt;
        base = outerBase;
        end = outerEnd;
    };
    /** Throws where the batch holds fewer than `length` bytes more. @param {number} length */
    const need = length=>{
        if (length > end - at)
        {
            const call = depth > 0 ? depths[depth - 1].call : null;
            throw new RangeError('remote: a record goes past the end of its batch: '
                + (call === null ? 'a value' : `record ${records} at byte ${began - base}, ${
                    OP_NAMES[call.op] ?? `of kind ${call.op}`} ${String(call.m)} of object ${
                    call.t}, after ${String(before)}`)
                + `; ${length} bytes read at ${at - base} of ${end - base}`);
        }
    };
    /** `from` moved up to a multiple of eight from where the batch begins. @param {number} from */
    const aligned = from=>base + ((from - base + 7) & ~7);

    const emit32 = ()=>{
        need(4);
        const value = view.getUint32(at, true);
        at += 4;
        return value;
    };
    /** @param {number} length */
    const textAt = length=>{
        need(length);
        const text = textOf(bytes.subarray(at, at + length));
        at += length;
        return text;
    };
    const nextText = ()=>{
        const id = emit32();
        if (id === INLINE_STRING)
        {
            return textAt(emit32());
        }
        if (id !== NEW_STRING)
        {
            return strings[id];
        }
        const text = textAt(emit32());
        strings.push(text);
        return text;
    };
    /** @param {any[]} [bounds]  The command reader takes its range in bytes. */
    const typed = bounds=>{
        need(5);
        const kind = bytes[at];
        const length = view.getUint32(at + 1, true);
        at = aligned(at + 5);
        need(length);
        if (bounds)
        {
            bounds[2] = at;
            at += length;
            bounds[3] = at;
            return bytes;
        }
        const type = ARRAYS[kind];
        const array = new type(/** @type {ArrayBuffer} */ (buffer), at,
            length / type.BYTES_PER_ELEMENT);
        at += length;
        return owned ? array.slice() : array;
    };
    /**
     * @param {{ keys: string[], kinds: number[] | null }} shape
     * @returns {Record<string, any>}
     */
    const flat = shape=>{
        const kinds = /** @type {number[]} */ (shape.kinds);
        const keys = shape.keys;
        /** @type {Record<string, any>} */
        const out = {};
        for (let index = 0; index < kinds.length; index++)
        {
            if (kinds[index] < 0)
            {
                need(8);
                out[keys[index]] = view.getFloat64(at, true);
                at += 8;
            }
            else
            {
                out[keys[index]] = flat(shapes[kinds[index]]);
            }
        }
        return out;
    };
    /** @returns {any} */
    const value = ()=>{
        need(1);
        const tag = bytes[at++];
        switch (tag)
        {
            case TAG.INT:
            {
                need(4);
                const read = view.getInt32(at, true);
                at += 4;
                return read;
            }
            case TAG.DOUBLE:
            {
                need(8);
                const read = view.getFloat64(at, true);
                at += 8;
                return read;
            }
            case TAG.UNDEFINED: return undefined;
            case TAG.NULL: return null;
            case TAG.FALSE: return false;
            case TAG.TRUE: return true;
            case TAG.STRING: return nextText();
            case TAG.MAP:
            case TAG.SET:
            {
                const size = emit32();
                if (tag === TAG.SET)
                {
                    const out = new Set();
                    for (let index = 0; index < size; index++)
                    {
                        out.add(value());
                    }
                    return out;
                }
                const out = new Map();
                for (let index = 0; index < size; index++)
                {
                    const key = value();
                    out.set(key, value());
                }
                return out;
            }
            case TAG.BYTES: return typed();
            case TAG.PLACE:
            {
                need(12);
                const address = view.getFloat64(at, true);
                const length = view.getUint32(at + 8, true);
                at += 12;
                return new GuestSpan(/** @type {import('../../../system/port.js').Port} */ (guest),
                    address, length);
            }
            case TAG.REF: return ref(emit32());
            case TAG.SERVICE: return service();
            case TAG.FLAT: return flat(shapes[emit32()]);
            case TAG.REFS:
            {
                const length = emit32();
                need(length * 4);
                const out = owned ? new Array(length)
                    : sizedList(depths[depth - 1].runs, length);
                for (let index = 0; index < length; index++)
                {
                    const number = view.getUint32(at, true);
                    at += 4;
                    out[index] = number === 0 ? null : ref(number - 1);
                }
                return out;
            }
            case TAG.LIST:
            {
                const length = emit32();
                // An answer's reader owns what it reads: its list is its own.
                const out = owned ? new Array(length)
                    : sizedList(depths[depth - 1].runs, length);
                for (let index = 0; index < length; index++)
                {
                    out[index] = value();
                }
                return out;
            }
            case TAG.ARRAY:
            {
                const length = emit32();
                const out = new Array(length);
                for (let index = 0; index < length; index++)
                {
                    out[index] = value();
                }
                return out;
            }
            case TAG.OBJECT:
            case TAG.NEW_SHAPE:
            {
                const count = emit32();
                const known = shapes.length;
                /** @type {Record<string, any>} */
                const out = {};
                /** @type {string[]} */
                const keys = [];
                /** @type {number[] | null} */
                let kinds = [];
                for (let index = 0; index < count; index++)
                {
                    const key = nextText();
                    keys.push(key);
                    const kind = bytes[at];
                    out[key] = value();
                    if (kind === TAG.INT || kind === TAG.DOUBLE)
                    {
                        kinds?.push(-1);
                    }
                    else if (kind === TAG.NEW_SHAPE && shapes.length > known
                        && shapes[shapes.length - 1].kinds)
                    {
                        kinds?.push(shapes.length - 1);
                    }
                    else
                    {
                        kinds = null;
                    }
                }
                if (tag === TAG.NEW_SHAPE)
                {
                    shapes.push({ keys, kinds });
                }
                return out;
            }
            case TAG.SHAPE:
            {
                const { keys } = shapes[emit32()];
                /** @type {Record<string, any>} */
                const out = {};
                for (let index = 0; index < keys.length; index++)
                {
                    out[keys[index]] = value();
                }
                return out;
            }
            default:
                throw new Error(`remote: a value of tag ${tag} on the wire`);
        }
    };
    /** @returns {ReadCall} */
    const freshCall = ()=>({ op: 0, t: 0, m: undefined, a: undefined, v: undefined,
        replies: undefined, batch: undefined, allocAt: 0, allocCount: 0, refused: false,
        lentAt: 0, lentCount: 0, wait: undefined, serial: undefined, runAt: 0 });
    /**
     * The call each depth of reading reads into, and its argument lists by count: a reading
     * within a played call (a nested `read`) has its own, so the outer call's stay as read.
     * `answers`: the lists of what a call's services answered, likewise.
     * `runs`: the lists of what a ring run's records name (`sizedList`).
     * @type {{ call: ReadCall, lists: any[][], answers: any[][], runs: any[][],
     *     marks: RunMarks }[]}
     */
    const depths = [];
    let depth = 0;
    /** For what is said of a record that does not end: where it began, how many the batch gave
     * with it and the method before it. */
    let began = 0;
    let records = 0;
    let before = /** @type {string | undefined} */ (undefined);
    /** A run's record (`RUN_WORD`): a call of `run` whose bytes are not said, but where they lie
     * (`ring-reads.js`), and its head. @param {ReadCall} call */
    const ranOf = call=>{
        at = aligned(at);
        need(RUN_WORD.HEAD * 4);
        const head = at >>> 2;
        const size = words[head] & ~7;
        const objects = words[head + RUN_WORD.OBJECTS];
        const marked = words[head + RUN_WORD.MARKS];
        const first = at + RUN_WORD.HEAD * 4 + objects * 4;
        const marksAt = first + words[head + RUN_WORD.BEFORE] * 8;
        call.lentCount = words[head + RUN_WORD.LENDS];
        call.allocCount = words[head + RUN_WORD.ALLOCS];
        call.lentAt = marksAt + marked * 8;
        call.allocAt = call.lentAt + call.lentCount * LEND_BYTES;
        if ((call.allocAt + call.allocCount * 8 - at + 7 & ~7) !== size)
        {
            throw new RangeError('remote: a run extends past its record');
        }
        need(size);
        call.t = words[head + RUN_WORD.OBJECT];
        call.m = run;
        call.runAt = at;
        call.wait = WAIT.NONE;
        const reading = depths[depth - 1];
        const args = call.a = reading.lists[4] ??= new Array(4);
        args[1] = undefined;
        if (marked > 0)
        {
            const { marks } = reading;
            marks.words = words;
            marks.at = marksAt >>> 2;
            marks.count = marked;
            args[1] = marks;
        }
        else if (objects > 0)
        {
            const out = args[1] = sizedList(reading.runs, objects);
            for (let index = 0; index < objects; index++)
            {
                const number = words[head + RUN_WORD.HEAD + index];
                out[index] = number === 0 ? null : ref(number - 1);
            }
        }
        at += size;
    };
    /** Locate the lends in the current record. @param {ReadCall} call */
    const readLends = call=>{
        const count = emit32();
        const length = count * LEND_BYTES;
        if (length > end - at)
        {
            throw new RangeError('remote: lends extend past their batch');
        }
        call.lentAt = at;
        call.lentCount = count;
        at += length;
    };
    /**
     * The next record, read into `call`, every field set again: one call a
     * batch rather than one a record, which with an object a lend was a
     * measured share of the played side's garbage.
     *
     * @param {ReadCall} call @returns {ReadCall}
     */
    const record = call=>{
        began = at;
        records++;
        before = call.m;
        const op = bytes[at++];
        call.op = op;
        call.t = 0;
        call.m = undefined;
        call.a = undefined;
        call.v = undefined;
        call.replies = undefined;
        call.batch = view;
        call.allocAt = 0;
        call.allocCount = 0;
        call.refused = false;
        call.lentAt = 0;
        call.lentCount = 0;
        call.wait = undefined;
        call.serial = undefined;
        call.runAt = 0;
        if (op === OP.LENT)
        {
            readLends(call);
            return call;
        }
        if (op === OP.FENCE)
        {
            call.serial = emit32();
            return call;
        }
        if (op === OP.RUN)
        {
            ranOf(call);
            return call;
        }
        need(8);
        call.t = view.getUint32(at, true);
        const name = view.getUint32(at + 4, true);
        if (name === NEW_STRING || name === INLINE_STRING)
        {
            at += 4;
            call.m = nextText();
        }
        else
        {
            at += 8;
            call.m = strings[name];
        }
        if (op === OP.SET)
        {
            call.v = value();
            return call;
        }
        if (op !== OP.CALL)
        {
            return call;
        }
        need(1);
        const count = bytes[at++];
        const lists = depths[depth - 1].lists;
        const range = run !== undefined && call.m === run && count === 2 && !owned
            && at + 2 <= end && bytes[at] === TAG.BYTES && bytes[at + 1] === BYTE_KIND;
        const size = range ? 4 : count;
        const args = call.a = lists[size] ??= new Array(size);
        if (range)
        {
            at++;
            args[0] = typed(args);
        }
        for (let index = range ? 1 : 0; index < count; index++)
        {
            if (bytes[at] === TAG.INT)
            {
                need(5);
                args[index] = view.getInt32(at + 1, true);
                at += 5;
            }
            else
            {
                args[index] = value();
            }
        }
        need(1);
        const sections = bytes[at++];
        call.refused = (sections & SECTION.REFUSED) !== 0;
        if (sections & SECTION.ALLOCS)
        {
            call.allocCount = emit32();
            need(call.allocCount * 8);
            call.allocAt = at;
            at += call.allocCount * 8;
        }
        if (sections & SECTION.REPLIES)
        {
            const answers = emit32();
            const kept = depths[depth - 1].answers;
            const replies = call.replies = kept[answers] ??= new Array(answers);
            for (let index = 0; index < answers; index++)
            {
                replies[index] = value();
            }
        }
        if (sections & SECTION.LENT)
        {
            readLends(call);
        }
        if (sections & SECTION.MARKS)
        {
            at = aligned(at);
            need(8);
            const marks = args[1] = depths[depth - 1].marks;
            marks.count = view.getUint32(at, true);
            at += 8;
            need(marks.count * 8);
            // The batch begins at a multiple of eight, so its words are read where they lie.
            marks.words = words;
            marks.at = at >>> 2;
            at += marks.count * 8;
        }
        need(1);
        const wait = call.wait = bytes[at++];
        if (range && wait !== WAIT.NONE)
        {
            throw new TypeError('remote: a command run cannot keep its batch for an answer');
        }
        if (wait === WAIT.ANSWER)
        {
            call.serial = emit32();
        }
        return call;
    };
    return {
        /**
         * Every record of a batch, in order, each read into the one call of
         * this reading: a call is good until `each` returns, and what a
         * waited call needs after (its serial) is taken from it there. What a
         * record holds of the batch's bytes is a view of them, good until the
         * reading returns: the bytes are then written over by a batch to
         * come, so what is kept of them past `each` is copied. So is its list of
         * arguments, read into again by the next call of its count.
         *
         * @param {ArrayBufferLike} batch
         * @param {(call: ReadCall) => boolean | void} each  false stops the reading
         * @param {number} [size]  how much of the buffer the batch is, all of it by default
         * @param {number} [start]  where in the buffer it begins, a multiple of eight
         */
        read(batch, each, size = undefined, start = 0){
            // The batch a call of which is being played, when this one is read inside it.
            const outer = buffer;
            const outerAt = at;
            const outerBase = base;
            const outerEnd = end;
            const reading = depths[depth] ??= { call: freshCall(), lists: [], answers: [], runs: [],
                marks: new RunMarks() };
            const call = reading.call;
            depth++;
            try
            {
                over(batch, start, size ?? batch.byteLength - start);
                records = 0;
                let more = at < end;
                while (more)
                {
                    more = each(record(call)) !== false && at < end;
                }
            }
            finally
            {
                depth--;
                backTo(outer, outerAt, outerBase, outerEnd);
                call.batch = undefined;
                call.replies = undefined;
                call.a = undefined;
                reading.marks.words = NO_WORDS;
            }
        },
        /**
         * The one value `size` bytes at `start` of the buffer hold, as a
         * writer's `value` wrote it.
         *
         * @param {ArrayBufferLike} batch @param {number} size @param {number} [start]
         * @returns {any}
         */
        value(batch, size, start = 0){
            const outer = buffer;
            const outerAt = at;
            const outerBase = base;
            const outerEnd = end;
            try
            {
                over(batch, start, size);
                return value();
            }
            finally
            {
                backTo(outer, outerAt, outerBase, outerEnd);
            }
        },
    };
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A device's texture uploads between frames, and how many of their bytes may be under way.
 *
 * A browser keeps an upload's bytes until the GPU has done the submit they go with, and a load
 * shows no frame to submit. So uploads are submitted by the piece, and whoever feeds the device
 * waits (`room`) while more than the bound is under way. The levels of a load share staging
 * buffers and one encoder. A copy is encoded once the buffer it reads is unmapped: Safari
 * refused the whole submit otherwise. What a submit refused carried is made again.
 */

import { lossOf } from '../loss.js';
import { wordsOf } from '../../internal/buffer-words.js';
import { UploadBatch, liesOver, saidOf } from './upload-batch.js';

/** The bytes under way past which the next batch waits. */
export const UPLOADS_AT_MOST = 24 << 20;

/** The share of the bound that is submitted together: the GPU has work while the next is made. */
const PIECES = 3;

/** The bytes of the first staging buffer since a submit, and of the largest several share: each is
 * twice the one before, so a lone small upload does not zero a megabyte. */
const FIRST_BYTES = 64 << 10;
const MOST_BYTES = 1 << 20;
/** A copy's rows lie at multiples of this, and so each upload's first byte does. */
const ROW_ALIGNMENT = 256;
/** The blocks of an upload's largest piece of texels, 256 KB (`opengl/gpu.js`), at four to one. */
const BLOCKS_BYTES = 64 << 10;
/**
 * An upload of this many bytes at the most lies with others in a buffer of `SHARED_BYTES`, written
 * by the queue before the submit and taken again after it. A mapped one is a buffer an upload in a
 * frame, dearer than the copy the queue makes up to some 16 KB; past that the copy is.
 */
export const SMALL_BYTES = 8 << 10;
const SHARED_BYTES = 64 << 10;
/** @type {Uint8Array} */
const NO_BYTES = new Uint8Array(0);
/** @type {Uint32Array} */
const NO_WORDS = new Uint32Array(0);
/** How many of those wait for later submits: a load's are not all kept. */
const SHARED_KEPT = 16;
const LABEL = Object.freeze({ label: 'uploads' });
/** The bit of `GPUTextureUsage`. */
const STORAGE_BINDING = 0x08;

/**
 * @typedef {Object} UploadsOptions
 * @property {any} device
 * @property {import('./device-answers.js').Asks} [ends]  each end asked for, counted
 * @property {any} queue  one without `onSubmittedWorkDone` goes by the piece, and nothing waits
 * @property {number} [atMost]
 * @property {number} [usage]  the staging buffers'
 * @property {import('../../../cache/scratch.js').Scratch} [room]  small uploads'; none, all mapped
 * @property {number} [blocksUsage]
 */

/**
 * @param {UploadsOptions & { onLetGo?: () => void, onOver?: (texture: any) => void,
 *     encodeBlocks?: (encoder: any, buffer: any, offset: number, blocks: any, columns: number,
 *         rows: number) => void }} options  `onLetGo`: the buffers written since the last submit
 *     go; `onOver`: a copy is to be made again over a texture; `encodeBlocks`: encodes the pass
 *     `pass` was told of
 */
export function createUploads({ device, queue, ends, atMost = UPLOADS_AT_MOST, usage = 0,
    room, blocksUsage = 0, onLetGo = ()=>{}, encodeBlocks = ()=>{}, onOver = ()=>{} })
{
    const piece = Math.max(1, Math.floor(atMost / PIECES));
    const scoped = typeof device.pushErrorScope === 'function';
    /** Batches the device has answered, to be filled again. @type {UploadBatch[]} */
    const spare = [];
    /** Those submitted and not answered yet, in their order. @type {UploadBatch[]} */
    const asked = [];
    /** The one being filled: between frames, or by the frame being encoded. */
    /** @type {any[]} */
    const sharable = [];
    const newBatch = ()=>new UploadBatch((batch, refused)=>answered(batch, refused), buffer=>{
        disposed || sharable.length === SHARED_KEPT ? buffer.destroy() : sharable.push(buffer);
    });
    let open = newBatch();
    /** The bytes taken of the last shared buffer, and how many of them were written to it. */
    let filled = 0;
    let sent = 0;
    let serial = 0;
    let disposed = false;
    /** The textures written by other means than a copy here while an answer is awaited, by the
     * last submit before that. @type {Map<any, number>} */
    const written = new Map();
    /** The last submit before a compute pass, which may write any texture bound as storage. */
    let computed = 0;
    /** One of them is of texels a write straight to the queue may come over (`direct`). */
    let overtaken = false;
    let used = 0;
    let next = FIRST_BYTES;
    /** Where an upload's bytes go, filled again by the next. */
    const place = { buffer: /** @type {any} */ (null), offset: 0,
        bytes: NO_BYTES, words: NO_WORDS };
    /** Filled again by the next upload: an old view would hold the memory it was made of. */
    const letGoOfPlace = ()=>{
        place.bytes = NO_BYTES;
        place.words = NO_WORDS;
    };
    /** Bytes handed over since the last submit, and those submitted and not done. */
    let loose = 0;
    let flying = 0;
    const figures = { mostLoose: 0, mostFlying: 0, submits: 0, waits: 0, refused: 0, remade: 0,
        lost: 0 };
    /** Whoever waits for room, and what tells them. @type {Promise<void> | null} */
    let waiting = null;
    /** @type {(() => void) | null} */
    let tell = null;
    let counts = typeof queue?.onSubmittedWorkDone === 'function';
    const roomy = ()=>{
        if (flying <= atMost && tell)
        {
            const told = tell;
            waiting = tell = null;
            told();
        }
    };
    // A lost device may never say it finished, and nothing is to wait for it.
    const leave = lossOf(device).watch(()=>{
        counts = false;
        flying = 0;
        roomy();
    });

    /** What was loose is on the queue: counted until it is done, where it is worth a promise. */
    const counted = ()=>{
        const bytes = loose;
        loose = 0;
        if (!counts || bytes < piece)
        {
            return;
        }
        flying += bytes;
        figures.mostFlying = Math.max(figures.mostFlying, flying);
        const done = landing(bytes);
        ends?.asked();
        queue.onSubmittedWorkDone().then(done, done);
    };
    /** Apart from `counted`, which made a scope for every frame. @param {number} bytes */
    const landing = bytes=>()=>{
        ends?.answered();
        flying = Math.max(0, flying - bytes);
        roomy();
    };

    const seal = ()=>open.seal();
    /** The small uploads go to their buffer: before the submit of what copies from it. */
    const sendSmall = ()=>{
        if (filled > sent)
        {
            queue.writeBuffer(open.shared[open.shared.length - 1], sent,
                /** @type {any} */ (room).bytes(SHARED_BYTES), sent, filled - sent);
            sent = filled;
        }
    };
    /** Before the submit of what was uploaded: the small ones are written, and whether it is
     * refused is asked, where there is any. */
    const ask = ()=>{
        sendSmall();
        if (scoped && !open.empty)
        {
            device.pushErrorScope('validation');
        }
    };
    /** After a submit: every copy made before it was in it. */
    const submitted = ()=>{
        if (!open.empty)
        {
            settle();
        }
        counted();
    };
    /** The batch submitted waits for its answer, and another is filled. */
    const settle = ()=>{
        const batch = open;
        batch.serial = ++serial;
        onLetGo();
        used = filled = sent = 0;
        next = FIRST_BYTES;
        if (!scoped)
        {
            batch.letGo();
            return;
        }
        asked.push(batch);
        open = spare.pop() ?? newBatch();
        device.popErrorScope().then(batch.took, batch.unanswered);
    };
    /** @param {UploadBatch} batch @param {any} refused  the error, null where it was taken */
    const answered = (batch, refused)=>{
        if (disposed)
        {
            return;
        }
        asked.splice(asked.indexOf(batch), 1);
        if (refused)
        {
            remake(batch, refused);
        }
        batch.letGo();
        spare.push(batch);
        if (asked.length === 0)
        {
            written.clear();
        }
    };
    /** Said as the device says what nobody asked after, to whoever listens to it.
     * @param {string} message */
    const say = message=>{
        device.dispatchEvent?.(Object.assign(new Event('uncapturederror'),
            { error: { message } }));
    };
    /**
     * The copies of a submit refused made again, each in a submit of its own, so that only a bad
     * one is lost. They go to the queue later than they were made: not over what was written since.
     *
     * @param {UploadBatch} batch @param {any} refused
     */
    const remake = (batch, refused)=>{
        figures.refused++;
        say(refused.message);
        for (let k = 0; k < batch.kept; k++)
        {
            const pass = batch.list[k].columns > 0 ? batch.list[k++] : null;
            const copy = batch.list[k];
            const over = laterThan(batch, copy);
            if (over === 'all')
            {
                continue;
            }
            if (over === 'some')
            {
                figures.lost++;
                say(`${saidOf(copy)}, was in a submit refused, and is not made again: what is there`
                    + ' was written since');
                continue;
            }
            onOver(copy.destination.texture);
            const said = saidOf(copy);
            device.pushErrorScope('validation');
            const encoder = device.createCommandEncoder(LABEL);
            pass && encode(encoder, pass);
            encode(encoder, copy);
            queue.submit([encoder.finish()]);
            onLetGo();
            figures.remade++;
            device.popErrorScope().then((/** @type {any} */ error)=>{
                if (error)
                {
                    figures.lost++;
                    figures.remade--;
                    say(`${said}, was refused: ${error.message}`);
                }
            }, ()=>{});
        }
    };
    /**
     * What was written over a copy's place since its submit: all of it, or some that cannot be
     * told from the rest. A later submit is answered later, so its copies are still at hand.
     *
     * @param {UploadBatch} batch @param {import('./upload-batch.js').Kept} copy
     * @returns {'all' | 'some' | null}
     */
    const laterThan = (batch, copy)=>{
        const { texture } = copy.destination;
        let over = (written.get(texture) ?? 0) >= batch.serial
            || (computed >= batch.serial && (texture.usage & STORAGE_BINDING) !== 0)
            ? /** @type {'all' | 'some' | null} */ ('some') : null;
        for (const later of [...asked.filter(one=>one.serial > batch.serial), open])
        {
            for (const one of later.list.slice(0, later.kept))
            {
                const how = liesOver(one, copy);
                if (how === 'all')
                {
                    return how;
                }
                over ??= how;
            }
        }
        return over;
    };
    /** @param {any} encoder @param {import('./upload-batch.js').Kept} one */
    const encode = (encoder, { source, destination, size, blocks, columns, rows })=>{
        columns > 0 ? encodeBlocks(encoder, source.buffer, source.offset, blocks, columns, rows)
            : encoder.copyBufferToTexture(source, destination, size);
    };
    /** What was uploaded between frames, submitted alone. */
    const send = ()=>{
        overtaken = false;
        seal();
        ask();
        const encoder = device.createCommandEncoder(LABEL);
        for (let k = 0; k < open.kept; k++)
        {
            encode(encoder, open.list[k]);
        }
        queue.submit([encoder.finish()]);
        figures.submits++;
        submitted();
    };

    /** @param {number} bytes @param {boolean} alone */
    const mappedPlace = (bytes, alone)=>{
        let last = open.stagings.at(-1);
        if (alone || !last?.mapped || used + bytes > last.bytes.length)
        {
            const size = Math.ceil((alone ? bytes : Math.max(bytes, next)) / 4) * 4;
            next = alone ? next : Math.min(next * 2, MOST_BYTES);
            const buffer = device.createBuffer({ label: 'staging:uploads', size, usage,
                mappedAtCreation: true });
            const range = buffer.getMappedRange();
            last = { buffer, bytes: new Uint8Array(range), words: new Uint32Array(range),
                mapped: true };
            open.stagings.push(last);
            used = 0;
        }
        place.buffer = last.buffer;
        place.bytes = last.bytes;
        place.words = last.words;
        place.offset = used;
        used += Math.ceil(bytes / ROW_ALIGNMENT) * ROW_ALIGNMENT;
        return place;
    };
    /** @param {number} bytes  `SMALL_BYTES` at the most */
    const smallPlace = bytes=>{
        const taken = Math.ceil(bytes / ROW_ALIGNMENT) * ROW_ALIGNMENT;
        if (open.shared.length === 0 || filled + taken > SHARED_BYTES)
        {
            sendSmall();
            open.shared.push(sharable.pop() ?? device.createBuffer({ label: 'staging:shared',
                size: SHARED_BYTES, usage }));
            filled = sent = 0;
        }
        const lies = /** @type {import('../../../cache/scratch.js').Scratch} */ (room);
        lies.renewed = letGoOfPlace;
        place.buffer = open.shared[open.shared.length - 1];
        place.bytes = lies.bytes(SHARED_BYTES);
        place.words = wordsOf(place.bytes.buffer);
        place.offset = filled;
        // What an earlier one left between its rows is no part of this one.
        place.bytes.fill(0, filled, filled + taken);
        filled += taken;
        return place;
    };

    return {
        /**
         * Room for `bytes` of an upload, zero: the caller writes them, and
         * makes the copy before it asks again.
         *
         * @param {number} bytes
         * @param {boolean} [alone]  in a buffer of its own: in a frame, where the copy is encoded
         *     at once and so the buffer unmapped (`seal`)
         */
        staging(bytes, alone = false){
            return room !== undefined && bytes <= SMALL_BYTES ? smallPlace(bytes)
                : mappedPlace(bytes, alone);
        },
        /**
         * A copy made between frames, encoded at their submit, or one encoded in a frame.
         *
         * @param {any} source @param {any} destination @param {any} size
         * @param {boolean} direct  such texels may also be written straight to the queue
         * @param {boolean} [framed]
         */
        copy(source, destination, size, direct, framed = false){
            const one = open.keep();
            open.framed = framed;
            one.columns = 0;
            one.source.buffer = source.buffer;
            one.source.offset = source.offset;
            one.source.bytesPerRow = source.bytesPerRow;
            one.source.rowsPerImage = source.rowsPerImage;
            one.destination.texture = destination.texture;
            one.destination.mipLevel = destination.mipLevel;
            one.destination.origin.x = destination.origin.x;
            one.destination.origin.y = destination.origin.y;
            one.destination.origin.z = destination.origin.z;
            one.size.width = size.width;
            one.size.height = size.height;
            one.size.depthOrArrayLayers = size.depthOrArrayLayers;
            overtaken ||= direct && !framed;
        },
        /**
         * A buffer of the GPU's for `bytes` of blocks, one for all uploads till the next submit:
         * each is copied out of it before the next is written.
         *
         * @param {number} bytes
         */
        blocks(bytes){
            const last = open.encoded.at(-1);
            if (last !== undefined && last.size >= bytes)
            {
                return last;
            }
            const buffer = device.createBuffer({ label: 'staging:blocks',
                size: Math.max(bytes, BLOCKS_BYTES), usage: blocksUsage });
            open.encoded.push(buffer);
            return buffer;
        },
        /**
         * The pass that makes blocks of texels staged between frames, before the copy of them.
         *
         * @param {any} buffer @param {number} offset  where the texels' head lies
         * @param {any} blocks @param {number} columns @param {number} rows
         */
        pass(buffer, offset, blocks, columns, rows){
            const one = open.keep();
            one.source.buffer = buffer;
            one.source.offset = offset;
            one.blocks = blocks;
            one.columns = columns;
            one.rows = rows;
        },
        /** Before a write straight to the queue: what was copied before it goes before it. */
        ahead(){
            if (overtaken)
            {
                send();
            }
        },
        /**
         * The copies made between frames, submitted: before a frame, whose draws read them, and
         * before a texture is destroyed, as a submit that names it then is refused whole.
         */
        flush(){
            if (open.kept > 0 && !open.framed)
            {
                send();
            }
        },
        /** Before a copy is encoded into a frame, and before and after a frame's submit. */
        seal,
        ask,
        submitted,
        /** A texture written by other means than a copy here, or destroyed. @param {any} texture */
        wrote(texture){
            if (asked.length > 0)
            {
                written.set(texture, serial);
            }
        },
        /** A compute pass, which may write what it is bound as storage. */
        ran(){
            computed = serial;
        },

        /**
         * `bytes` went to the queue or into a staging buffer. Between frames a piece of them is
         * submitted alone; in a frame they go with its submit, in their place among its draws.
         *
         * @param {number} bytes @param {boolean} inFrame
         */
        handed(bytes, inFrame){
            loose += bytes;
            figures.mostLoose = Math.max(figures.mostLoose, loose);
            if (inFrame || loose < piece)
            {
                return;
            }
            send();
        },

        /** Null where another batch may be played now, or what settles once it may. */
        room(){
            if (flying <= atMost)
            {
                return null;
            }
            if (!waiting)
            {
                figures.waits++;
                waiting = new Promise(resolve=>{
                    tell = ()=>resolve(undefined);
                });
            }
            return waiting;
        },

        /** Copies made and not submitted. */
        waitingCopies: ()=>(open.framed ? 0 : open.kept),
        /** Bytes: the most handed over with no submit between, the most submitted and not done;
         * the submits made for uploads alone, and how often a batch waited; the submits refused,
         * the copies made again after one, and those lost. */
        figures: ()=>({ ...figures }),

        /** What no frame will take goes, and whoever waits goes on. */
        dispose(){
            leave();
            disposed = true;
            for (const batch of [...asked.splice(0), open])
            {
                batch.letGo();
            }
            sharable.splice(0).forEach(buffer=>buffer.destroy());
            room?.release();
            written.clear();
            counts = false;
            flying = 0;
            roomy();
        },
    };
}

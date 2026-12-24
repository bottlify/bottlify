/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Sound played out of guest memory: a wave device's queued blocks, and the
 * clips PlaySound and MCI's waveaudio device play. A mixer's track holds 64 KB
 * at a time, so what does not fit yet stays where it lies and is given as the
 * track drains, on each tick (`feed`).
 */

import { guestFields, verifyGuestRange, writeMade } from '../../../system/port.js';
import { withGuestBytes } from '../common/guest.js';
import { expandG711, WAVE_FORMAT_ALAW } from './wave.js';

/**
 * Bytes in guest memory on their way to a track: `fed` of `length` given.
 *
 * @typedef {{ at: number, length: number, fed: number }} Piece
 */

/**
 * @typedef {Object} Clip
 * @property {any} track      the mixer's track, null where nothing listens
 * @property {Piece} piece
 * @property {boolean} loop
 * @property {number} align @property {number} perMs  bytes a frame takes, a millisecond plays
 * @property {number} since   the guest's clock as it started
 * @property {ReturnType<typeof createCursor>} cursor
 * @property {(completed: boolean) => void} over  told once: it played to its end, or was stopped
 */

/** How long a device takes nothing of what it was given before it counts as not there. */
const ABSENT_MS = 500;

/**
 * How far a sound has played, in bytes: what the device has taken of it, however late, while
 * it takes any; once it has taken nothing for `ABSENT_MS` - a page's sound before the first
 * click, or gone for good - on by the clock. One that takes again is waited for again, and
 * the count never goes back.
 *
 * @param {number} began  the guest's clock as the sound started
 */
export function createCursor(began){
    let [taken, movedAt, from, reached] = [0, began, 0, 0];
    /** @param {number} now */
    const absent = now=>now - movedAt >= ABSENT_MS;
    return {
        absent,
        /**
         * @param {number} now @param {number} count  what the device has taken
         * @param {number} perMs  bytes a millisecond plays
         */
        at(now, count, perMs){
            if (count > taken)
            {
                [taken, movedAt, from] = [count, now, Math.max(reached, count)];
            }
            reached = Math.max(reached, absent(now) ? from + (now - movedAt) * perMs : taken);
            return reached;
        },
    };
}

/** @param {import('./wave.js').WaveFormat} format  bytes a sample frame takes */
export const frameBytes = format=>format.channels * format.bitsPerSample / 8;

/**
 * @param {{ guest: import('../common/guest.js').Guest, now: () => number,
 *     output?: () => any, gain: () => number }} host
 */
export function createPlayer({ guest, now, output, gain }){
    /**
     * `length` bytes the track has room for. The caller's whole range is checked
     * before any is taken; a G.711 byte becomes a 16-bit sample.
     *
     * @param {any} track @param {number} at @param {number} length
     * @param {number} companded  WAVE_FORMAT_ALAW, WAVE_FORMAT_MULAW or 0
     */
    const give = (track, at, length, companded)=>{
        if (companded || !track.writeMade)
        {
            givePieces(track, at, length, companded);
            return;
        }
        verifyGuestRange(guest, at, length);
        track.writeMade(length, guest.snapshot, at);
    };

    /**
     * `give` of G.711, each byte to 16 bits, or to a track that takes only bytes handed to it:
     * apart, since what either keeps is made on entry, and most sound needs neither.
     *
     * @param {any} track @param {number} at @param {number} length @param {number} companded
     */
    const givePieces = (track, at, length, companded)=>{
        if (!companded)
        {
            withGuestBytes(guest, at, length, bytes=>track.write(bytes));
            return;
        }
        const samples = guestFields(guest, at, length);
        const alaw = companded === WAVE_FORMAT_ALAW;
        /** @param {number} from @param {number} bytes @param {Uint8Array} out @param {number} into */
        const expand = (from, bytes, out, into)=>{
            // A piece may begin or end inside a sample, at the ring's seam.
            for (let i = 0; i < bytes; i++)
            {
                const value = expandG711(samples.getUint8((from + i) >> 1), alaw);
                out[into + i] = ((from + i) & 1) === 0 ? value : value >> 8;
            }
        };
        if (track.writeMade)
        {
            track.writeMade(length * 2, expand);
            return;
        }
        // External sinks may expose only the original synchronous push API.
        writeMade((_, part)=>track.write(part), 0, length * 2,
            (part, offset)=>expand(offset, part.length, part, 0), 2);
    };

    /**
     * As much of a piece as the track has room for, in whole sample frames.
     *
     * @param {any} track @param {Piece} piece @param {number} align
     * @param {number} [companded]
     * @returns {boolean} whether all of it is given
     */
    const feed = (track, piece, align, companded = 0)=>{
        const left = piece.length - piece.fed;
        const room = (track.room?.() ?? Infinity) / (companded ? 2 : 1);
        const take = left <= room ? left : Math.floor(room / align) * align;
        if (take > 0)
        {
            give(track, piece.at + piece.fed, take, companded);
            piece.fed += take;
        }
        return piece.fed === piece.length;
    };

    /** Bytes the clock says have played. @param {Clip} clip */
    const elapsed = clip=>(now() - clip.since) * clip.perMs;

    /** @type {Set<Clip>} */
    const clips = new Set();

    /**
     * Keeps a clip's track fed: once through, or lap after lap as far ahead as the
     * track holds, so the seam between two falls where the sound's own end is.
     *
     * @param {Clip} clip
     */
    const keepFed = ({ track, piece, loop, align })=>{
        if (!track || piece.length === 0 || (loop && !track.room && track.pending?.() > 0))
        {
            return;
        }
        let whole = feed(track, piece, align) && loop;
        while (whole)
        {
            piece.fed = 0;
            whole = Boolean(track.room) && feed(track, piece, align);
        }
    };

    /**
     * How many bytes of a clip that plays once were heard (`createCursor`), and never more
     * than the clock allows, which a track that keeps no count would.
     *
     * @param {Clip} clip
     */
    const position = clip=>{
        const { track, piece, cursor } = clip;
        const heard = track?.pending ? cursor.at(now(), piece.fed - track.pending() * clip.align,
            clip.perMs) : piece.length;
        return Math.max(0, Math.min(piece.length, heard, elapsed(clip)));
    };

    /** @param {Clip} clip @param {boolean} [completed] */
    const stop = (clip, completed = false)=>{
        if (clips.delete(clip))
        {
            // Of a device that comes back later, what is over by then is not heard.
            if (!clip.loop && clip.track?.pending && clip.cursor.absent(now()))
            {
                clip.track.reset?.();
            }
            clip.track?.close();
            clip.over(completed);
        }
    };

    /** @param {Clip} clip */
    const moveOn = clip=>{
        keepFed(clip);
        if (!clip.loop && position(clip) >= clip.piece.length)
        {
            stop(clip, true);
        }
    };

    return {
        feed,
        position,
        stop,

        /**
         * Starts playing a stretch of a sound, all of it at hand.
         *
         * @param {{ at: number, format: import('./wave.js').WaveFormat }} sound
         * @param {number} from @param {number} to  in bytes
         * @param {{ over: (completed: boolean) => void, loop?: boolean }} how
         * @returns {Clip}
         */
        start({ at, format }, from, to, { over, loop = false }){
            const track = output?.()?.open({ ...format, whole: true }) ?? null;
            if (track)
            {
                track.gain = gain();
            }
            const align = frameBytes(format);
            /** @type {Clip} */
            const clip = { track, piece: { at: at + from, length: to - from, fed: 0 }, loop, align,
                perMs: align * format.sampleRate / 1000, since: now(),
                cursor: createCursor(now()), over };
            try
            {
                keepFed(clip);
            }
            catch (e){
                track?.close();
                throw e;
            }
            clips.add(clip);
            return clip;
        },

        /** Feeds every clip, and ends those heard to their end. */
        tick(){
            clips.forEach(moveOn);
        },

        /** The volume changed: every clip plays at it. */
        regain(){
            for (const { track } of clips)
            {
                if (track)
                {
                    track.gain = gain();
                }
            }
        },
    };
}

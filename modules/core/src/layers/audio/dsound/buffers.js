/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a DirectSound buffer is, without any of the COM around it.
 *
 * What a program depends on is the pair of cursors. It asks where playback has
 * reached, fills the gap ahead of that, and asks again. A buffer whose cursor
 * never moves stalls it; one whose cursor jumps the whole length every time it
 * is asked spins it. So the cursor advances against the guest's clock at the
 * format's byte rate -- the same clock and the same arithmetic the wave-out
 * path already uses, because two notions of how far playback has got would
 * disagree the moment a program used both.
 *
 * The cursor is what a program watches; the bytes it moved over are what a
 * person hears, and `drainPlayed` is where they leave. Those are separate
 * enough that a buffer can be entirely correct in everything a program can
 * observe and still be silent, which is what this file used to be: every
 * cursor moved, every notification fired, and nothing was ever read out.
 *
 * Two properties of the pair are worth stating because getting either wrong
 * produces sound that is right for a while and then is not:
 *
 * - **The write cursor leads the play cursor while playing.** The span between
 *   them is what a real mixer has already committed and cannot take back, so a
 *   program writes ahead of the write cursor. Placing it behind the play cursor
 *   collapses that lead to nothing for any program that streams from it.
 * - **A locked range can be two ranges.** The buffer is circular; a request
 *   that runs off the end continues at the start. Handing back one range where
 *   two are needed silently drops the wrap, and the program writes half its
 *   audio into a pointer it was told was long enough.
 */

import { localTable } from '../../../system/slot-rows.js';

/** @typedef {Parameters<typeof localTable>[0]} SoundRun */
/** @typedef {import('@bottlify/cellar').Table} Table */

const LOCK_COLUMNS = ['offset', 'length', 'parts'];
const [OFFSET, LENGTH, PARTS] = [0, 1, 2];
const FIRST = 1;
const WRAP = 2;
const HISTORY = 24;
const TRAIL = { rows: 2 * HISTORY,
    columns: ['event', 'time', 'from', 'length', 'play', 'write'] };

/** What a look that found nothing answers: one list for all. @type {readonly any[]} */
const NOTHING = Object.freeze([]);

/** How far ahead of the play cursor the write cursor sits, in milliseconds. */
const WRITE_LEAD_MS = 30;

/** The most a device cursor is carried on by the clock past its last report. */
const DEVICE_BURST_MS = 40;

/**
 * A device cursor's own: the clock at its last report and at the last look, and the cursor as
 * last answered, which never goes back; then the report a reader follows by its own clock and
 * when that was made (`cursorLine`), none below zero.
 */
const REPORTED_AT = 0;
const LOOKED_AT = 1;
const SHOWN = 2;
const FOLLOWED = 3;
const FOLLOWED_AT = 4;

/**
 * How far behind the play cursor the write cursor sits when stopped.
 *
 * A stopped buffer is entirely writable, and a program that locks from the
 * write cursor expects to get nearly all of it. The margin is what keeps the
 * two cursors from being the same number, which a program reads as an empty
 * buffer rather than a full one.
 */
const STOPPED_MARGIN_MS = 15;

/** DSBSTATUS. */
export const DSBSTATUS_PLAYING = 0x0001;
export const DSBSTATUS_BUFFERLOST = 0x0002;
export const DSBSTATUS_LOOPING = 0x0004;

/** DSBPLAY_LOOPING, the only play flag that changes what the cursor does. */
export const DSBPLAY_LOOPING = 0x0001;

/**
 * The offset a notification names to be told when playback stops, rather than
 * when the cursor reaches a place: dsound.h's -1, read as the dword it is.
 */
export const DSBPN_OFFSETSTOP = 0xffffffff;

/** Lock flags. */
export const DSBLOCK_FROMWRITECURSOR = 0x0001;
export const DSBLOCK_ENTIREBUFFER = 0x0002;

/** Volume and pan are hundredths of a decibel, and both have documented bounds. */
export const DSBVOLUME_MIN = -10000;
export const DSBVOLUME_MAX = 0;
export const DSBPAN_LEFT = -10000;
export const DSBPAN_RIGHT = 10000;

/**
 * @typedef {{ channels: number, sampleRate: number, bitsPerSample: number }} SampleLayout
 */

/**
 * @typedef {Object} FormatFields
 * @property {number} blockAlign      Bytes one frame occupies, across channels.
 * @property {number} [tag]  Original WAVEFORMATEX tag, PCM by default.
 * @property {number} [cbSize]  Extension size as given, zero for plain PCM.
 * @property {number} [averageBytes]   nAvgBytesPerSec as the program gave it, which
 *     GetFormat hands back; DirectSound accepts one that disagrees with the rest.
 * @property {boolean} [float]  Samples are 32-bit IEEE floats.
 */
/** @typedef {SampleLayout & FormatFields} SoundFormat */

/**
 * Puts the clock into `into[at]`: answered, it is an object at every read.
 *
 * @typedef {(into: Float64Array, at: number) => void} ReadClock
 */

/**
 * @param {Partial<SoundFormat>} format
 * @returns {SoundFormat}
 */
export function normaliseFormat(format){
    const channels = Math.max(1, format.channels ?? 2);
    const bitsPerSample = format.bitsPerSample ?? 16;
    return {
        channels,
        sampleRate: Math.max(1, format.sampleRate ?? 22050),
        bitsPerSample,
        // Taken from the format rather than trusted from the caller: a
        // structure that disagrees with itself is common, and every cursor here
        // is in bytes, so the frame size is what everything else derives from.
        blockAlign: Math.max(1, channels * (bitsPerSample >> 3)),
        ...format.averageBytes === undefined ? {} : { averageBytes: format.averageBytes },
        ...format.float ? { float: true } : {},
    };
}

/**
 * One buffer.
 *
 * @param {Object} options
 * @param {SoundRun} [options.run]  Where the buffer keeps its locks.
 * @param {number} options.bytes       How long the buffer is.
 * @param {number} options.address     Where its bytes live in guest memory.
 * @param {SoundFormat} options.format
 * @param {() => number} options.now   The guest's clock, in milliseconds.
 * @param {ReadClock} [options.readClock]  The clock a device's cursor is carried on by, where it
 *                                     is another: the counter a program follows it by.
 * @param {boolean} [options.primary]  A primary buffer is the mix target and
 *                                     never holds a program's own samples.
 * @param {number} [options.capabilities]  The DSBCAPS flags it was created with.
 * @param {() => boolean} [options.kept]  Whether something besides the program's
 *                                     own references keeps it.
 * @param {() => void} [options.touched]  Told when its count of references moves.
 */
export function createSoundBuffer({
    bytes, address, format: initialFormat, now, primary = false, capabilities = 0, run,
    kept = ()=>false, touched = ()=>{}, readClock = (into, at)=>{
        into[at] = now();
    },
})
{
    // Not a constant: a program sets the format of the primary buffer to say
    // what the mix should run at, and everything below is in bytes derived from
    // it. Rebinding here is what makes the rest of this file follow.
    let format = initialFormat;
    /** Where the play cursor was when playback last started or was placed. */
    let anchorByte = 0;
    /** When that was. */
    let anchorMs = now();
    let playing = false;
    let looping = false;
    let frequency = format.sampleRate;
    let volume = DSBVOLUME_MAX;
    let pan = 0;
    let references = 1;
    /** @type {{ offset: number, event: number }[]} */
    let notifications = [];
    /** Where the play cursor stood the last time notifications were tested. */
    let lastNotified = 0;
    /** Playback stopped, by Stop or at the end, since notifications were tested. */
    let stopOwed = false;
    /**
     * A one-shot ran to its end since notifications were tested. Its cursor
     * reads zero again, as a wrapped one does, and what it passed on the way
     * is the rest of the buffer -- not the whole of it again from the start.
     */
    let ranOut = false;
    /**
     * How far the bytes have been read out for mixing: the write cursor, not
     * the play cursor. The span between the two is what a real device has
     * already fetched, and fetching it here is what keeps the ring ahead of
     * the device by that much. Read only up to the play cursor, the ring holds
     * what the last turn produced and no more, and every turn longer than one
     * device block is heard as a click.
     */
    let fedByte = 0;
    /** How far ahead of the play cursor the read stood when it last advanced. */
    let fedLead = 0;
    // A non-looping buffer that reached its end since the last drain. Its play
    // cursor reads zero again, so the wrapped span drainPlayed forms collapses
    // to nothing for a sound short enough to finish between two fills of the
    // ring -- which every menu click is. The flag makes the last drain hand
    // over the rest of the buffer linearly instead.
    let reachedEnd = false;
    // A circular lock has one start and length. Either half can come
    // back first, and another lock may then use just that half.
    /** @type {Table | null} */
    let held = null;
    /** @param {Table} table @param {number} from @param {Table} into @param {number} to */
    const copyLock = (table, from, into, to)=>{
        for (let k = 0; k < LOCK_COLUMNS.length; k++)
        {
            into.set(to, k, table.get(from, k));
        }
    };
    const roomForLock = ()=>{
        if (!held || held.used() === held.rows)
        {
            const more = localTable(run, { columns: LOCK_COLUMNS, rows: held ? held.rows * 2 : 4 });
            if (held)
            {
                for (let k = 0; k < held.rows; k++)
                {
                    copyLock(held, k, more, k);
                }
                more.use(held.rows);
                run?.give(held.memory.at ?? 0);
            }
            held = more;
        }
        return held;
    };
    /** @param {number} start @param {number} first @param {number} second */
    const overlaps = (start, first, second)=>{
        if (held)
        {
            for (let i = 0, count = held.used(); i < count; i++)
            {
                const from = held.get(i, OFFSET);
                const end = from + held.get(i, LENGTH);
                const parts = held.get(i, PARTS);
                if ((parts & FIRST) && (from < second || (start < end && from < start + first))
                    || (parts & WRAP) && (second > 0 || start < end - bytes))
                {
                    return true;
                }
            }
        }
        return false;
    };
    /**
     * The sound device's voice for this buffer, once one is attached
     * (`attachDevice`): a mirror of the buffer that the device plays on its
     * own clock. From then on the play cursor, whether it is playing and when
     * a one-shot ended are the device's, not the guest clock's; nothing is
     * read out per turn, and what the program unlocks goes to the mirror.
     * @type {{ voice: any, copy: (from: number, count: number) => void } | null}
     */
    let device = null;
    /**
     * Whether the voice waits for its device's first block (`waits`): a page whose sound the
     * browser holds, or a device just made. It reports nothing till then.
     */
    let unbegun = false;
    /**
     * Address of the committed effects output in the guest heap. Never
     * expose an effect's in-progress workspace to a device callback.
     */
    let effected = 0;
    /** The device's lap count as last seen. */
    let seenLaps = 0;
    /** The device's position as it last reported it (`devicePosition`). */
    let lastReported = -1;
    /** `REPORTED_AT` and the rest: in a variable each would be an object at every look. */
    const cursor = Float64Array.of(0, 0, 0, -1, 0);
    /**
     * Which bytes the program has written since they were last handed over.
     *
     * Everything a program can observe is right when its refill is late: the
     * cursor keeps moving and the bytes it passes are handed to the mixer as
     * usual. What a listener hears is the previous lap again, and this map is
     * the only thing that tells a lap replayed from a lap refilled.
     *
     * A measurement, not behaviour: a production bundle keeps no map, marks
     * nothing at an unlock and walks nothing at a drain -- a walk over every
     * byte played, every turn, was most of the sound pump's time.
     */
    const written = import.meta.BOTTLIFY_DIAGNOSTICS !== false ? new Uint8Array(bytes) : null;
    let staleBytes = 0;
    let staleDrains = 0;
    /**
     * When the last stale drains happened, host milliseconds (the engine
     * thread's `performance.now`), so a repeat can be laid beside whatever
     * held the thread at the time.
     * @type {number[]}
     */
    const staleAt = [];
    // Each position holds at most two events, one in the last underrun's
    // history and one newer. A repeat freezes the last HISTORY events by
    // number, so recording or freezing one copies no other row.
    /** @type {Table | null} */
    let trail = null;
    let noted = 0;
    let frozen = 0;
    /** @param {boolean} stale @param {number} from @param {number} count */
    const note = (stale, from, count)=>{
        const history = trail ??= localTable(run, TRAIL);
        let row = noted++ % HISTORY;
        if (frozen && noted > HISTORY)
        {
            const older = Math.abs(history.get(row, 0));
            if (older > frozen - HISTORY && older <= frozen)
            {
                row += HISTORY;
            }
        }
        const play = playCursor();
        history.set(row, 0, stale ? -noted : noted);
        history.set(row, 1, Math.round(now()));
        history.set(row, 2, from);
        history.set(row, 3, count);
        history.set(row, 4, play);
        history.set(row, 5, writeCursor(play));
        if (stale)
        {
            frozen = noted;
        }
    };
    const staleTrail = ()=>{
        if (!trail)
        {
            return [];
        }
        const lines = [];
        for (let i = Math.max(1, frozen - HISTORY + 1); i <= frozen; i++)
        {
            let row = (i - 1) % HISTORY;
            if (Math.abs(trail.get(row, 0)) !== i)
            {
                row += HISTORY;
            }
            lines.push(`${trail.get(row, 0) < 0 ? 's' : 'u'}:${trail.get(row, 1)}`
                + `:${trail.get(row, 2)}:${trail.get(row, 3)}`
                + `:${trail.get(row, 4)}:${trail.get(row, 5)}`);
        }
        return lines;
    };
    /**
     * Where the last unlock ended, for telling a lock that continues the
     * stream from one that jumped ahead of it.
     *
     * A program streaming into a looping buffer fills it in consecutive
     * pieces. After a stall it may start again further along and never write
     * what it passed over, and that region plays as it was a lap ago. The
     * stale count above hears the result; this names the cause at the
     * moment it happens, which is the only place it can be tied to the
     * stall that produced it.
     */
    /** @type {number | null} */
    let streamEnd = null;
    let skippedBytes = 0;
    let skips = 0;
    /** Frames voices this buffer has given back had held, for a report. */
    let heldFrames = 0;

    /** @param {number} from @param {number} count */
    const markWritten = (from, count)=>written?.fill(1, from, from + count);

    /**
     * A device drain has no mixer waiting for ranges. Check the bytes
     * it passed in place, counting the two sides of a wrap as one drain.
     * @param {number} from @param {number} count
     */
    const takeWritten = (from, count)=>{
        if (!written)
        {
            return;
        }
        let stale = 0;
        let start = from;
        for (let left = count; left > 0;)
        {
            const end = Math.min(start + left, bytes);
            for (let at = start; at < end; at++)
            {
                stale += 1 - written[at];
            }
            written.fill(0, start, end);
            left -= end - start;
            start = 0;
        }
        if (stale > 0)
        {
            staleBytes += stale;
            staleDrains++;
            // What led up to it, for a report; a production bundle keeps none.
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
            {
                note(true, from, count);
                if (staleAt.length === 64)
                {
                    staleAt.shift();
                }
                staleAt.push(Math.round(performance.now()));
            }
        }
    };

    /** Bytes a second of playback consumes, honouring a program's own rate. */
    const byteRate = ()=>Math.max(1, frequency) * format.blockAlign;

    /** @param {number} value */
    const alignDown = value=>value - value % format.blockAlign;

    /**
     * Where playback has reached, computed rather than stored.
     *
     * A non-looping buffer stops at the end and says so: a program waits on
     * the status, and one that never stopped would wait for ever.
     */
    const settle = ()=>{
        if (!playing)
        {
            return;
        }
        if (device)
        {
            // The device clears PLAYING at the end of the Play it was given
            // and of no other, so it is the whole answer: a count of ends
            // can move for a Play the program has since made again.
            if (!device.voice.playing)
            {
                playing = false;
                anchorByte = 0;
                anchorMs = now();
                stopOwed = true;
                ranOut = true;
            }
            return;
        }
        const advanced = Math.floor((now() - anchorMs) * byteRate() / 1000);
        if (!looping && anchorByte + advanced >= bytes)
        {
            playing = false;
            anchorByte = 0;
            anchorMs = now();
            reachedEnd = true;
            stopOwed = true;
            ranOut = true;
        }
    };

    /** How far the clock carries the cursor past a report made at `from`, by `LOOKED_AT`. */
    const carriedSince = (/** @type {number} */ from)=>Math.min(Math.max(0,
        (cursor[LOOKED_AT] - cursor[from]) * byteRate() / 1000),
    byteRate() * DEVICE_BURST_MS / 1000) | 0;

    /**
     * The device's position, carried on by the clock between its reports.
     * A browser's audio thread says where it is a burst of blocks at a time --
     * twenty milliseconds in a virtual machine -- and a cursor that stands
     * still and then jumps is one a program pacing itself by it reads wrong:
     * SDL2 writes one chunk each time the write cursor enters the next, and a
     * jump of two had it pass one over, which then played a lap-old sound.
     * Never past one burst beyond the report, and never back.
     */
    const devicePosition = ()=>{
        // A one-shot is no stream to pace by, and carried past its end it
        // would read as round to its start.
        if (!looping)
        {
            return /** @type {NonNullable<typeof device>} */ (device).voice.position;
        }
        // Counted from the start in laps and bytes, so a report a burst ahead
        // is ahead however much of a short buffer it covers: read round the
        // circle, a jump past half of one looked like a step back.
        const reported = deviceBytes();
        readClock(cursor, LOOKED_AT);
        if (reported !== lastReported)
        {
            lastReported = reported;
            cursor[REPORTED_AT] = cursor[LOOKED_AT];
        }
        cursor[SHOWN] = Math.max(cursor[SHOWN], reported + carriedSince(REPORTED_AT));
        // Whoever follows an older report was shown as far as the clock has taken that one.
        if (cursor[FOLLOWED] >= 0 && cursor[FOLLOWED_AT] !== cursor[REPORTED_AT])
        {
            cursor[SHOWN] = Math.max(cursor[SHOWN],
                cursor[FOLLOWED] + carriedSince(FOLLOWED_AT));
        }
        return cursor[SHOWN] % bytes | 0;
    };

    /** The device's cursor in bytes from the start: its laps and its position read as one. */
    const deviceBytes = ()=>{
        const { voice } = /** @type {NonNullable<typeof device>} */ (device);
        let laps = voice.laps;
        let position = voice.position;
        if (laps !== voice.laps)
        {
            laps = voice.laps;
            position = voice.position;
        }
        return laps * bytes + position;
    };

    /**
     * Puts the device's cursor where the program put the buffer's, which may
     * be behind where it was: carried on from there afresh.
     *
     * @param {number} position
     */
    const placeDevice = position=>{
        /** @type {NonNullable<typeof device>} */ (device).voice.position = position;
        lastReported = deviceBytes();
        readClock(cursor, REPORTED_AT);
        cursor[SHOWN] = lastReported;
        cursor[FOLLOWED] = -1;
    };

    /** Where the clock has a buffer that plays, counted from its anchor. */
    const clockCursor = ()=>alignDown((anchorByte
        + Math.floor((now() - anchorMs) * byteRate() / 1000)) % bytes);

    /**
     * Whether a stream goes by the clock though it has a voice, its device not begun: half a
     * second of a cursor that stood was a stream its program found stopped. With the device's
     * first block the voice is put where the program was told the sound is. A one-shot waits,
     * to be heard from its start.
     */
    const waits = ()=>{
        if (!unbegun || !device)
        {
            return false;
        }
        const streams = playing && looping;
        if (device.voice.begun !== false)
        {
            unbegun = false;
            const told = clockCursor();
            // On, never back: begun while the engine was held up, it has played further.
            if (streams && (told - device.voice.position + bytes) % bytes < bytes / 2)
            {
                placeDevice(told);
            }
            return false;
        }
        return streams;
    };

    /** The play cursor as a program sees it. */
    const playCursor = ()=>{
        settle();
        if (device && !waits())
        {
            return alignDown((playing ? device.voice.position : anchorByte) % bytes);
        }
        return playing ? clockCursor() : alignDown(anchorByte % bytes);
    };

    /** @param {number} milliseconds */
    const span = milliseconds=>Math.min(
        Math.max(format.blockAlign, alignDown(Math.floor(byteRate() * milliseconds / 1000))),
        alignDown(Math.floor(bytes / 2)),
    );

    /** @param {number} play  The same reading as the play cursor handed to the program. */
    const writeCursor = play=>{
        const lead = playing ? span(WRITE_LEAD_MS) : bytes - span(STOPPED_MARGIN_MS);
        // The write cursor, which a writer paces itself by, moves on with the
        // clock between the device's reports; the play cursor stays the
        // device's own, which everything else here reckons from.
        const from = device && playing && !waits() ? alignDown(devicePosition() % bytes) : play;
        return alignDown((from + lead) % bytes);
    };

    /**
     * Advance at most one lap. Older samples are already too late.
     * The mixer reads ahead while the device reports what it actually read.
     */
    const played = ()=>{
        const play = playCursor();
        if (reachedEnd)
        {
            // Everything from the last look to the end, once. The buffer
            // plays start to end and is not circular in doing it, so this
            // is a single contiguous range and never wraps.
            reachedEnd = false;
            const from = fedByte;
            fedByte = 0;
            return bytes - from;
        }
        const ahead = playing && !device ? span(WRITE_LEAD_MS) : 0;
        if (!looping)
        {
            // Start to end and never round: the read runs up to the write
            // cursor and stops at the end of the buffer, where the rest
            // is handed over by the branch above once playback gets there.
            const target = Math.min(play + ahead, bytes);
            if (target <= fedByte)
            {
                return 0;
            }
            const from = fedByte;
            fedByte = target;
            return target - from;
        }
        // Forward around the circle: a cursor that reads as behind the last
        // one has wrapped, and the span is the rest of the buffer plus what
        // it has covered since.
        const target = (play + ahead) % bytes;
        const covered = (target - fedByte + bytes) % bytes;
        // The read can stand ahead of the target by up to the lead it was
        // last advanced with: a stop drops the lead to nothing and a lower
        // rate shrinks it. Read as a wrap, that distance is nearly the whole
        // buffer, handed over again.
        if (covered === 0 || covered >= bytes - fedLead)
        {
            return 0;
        }
        fedByte = target;
        fedLead = ahead;
        return covered;
    };

    /** A whole lock is given back: a stream goes on from where it ends. @param {number} start @param {number} size */
    const returned = (start, size)=>{
        if (device && playing)
        {
            device.voice.wrote(start, size);
        }
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
        {
            note(false, start, size);
        }
        streamEnd = (start + size) % bytes;
    };
    /**
     * Only a lock at a place the program chose can skip: one placed at the write cursor or
     * over the whole buffer says nothing about where the stream was. Forward by less than
     * half a lap, because a lock behind the stream is a rewrite, not a jump over it.
     *
     * @param {number} start
     */
    const noteSkip = start=>{
        if (playing && looping && streamEnd !== null)
        {
            const gap = (start - streamEnd + bytes) % bytes;
            if (gap > 0 && gap < bytes / 2)
            {
                skippedBytes += gap;
                skips++;
            }
        }
    };
    /** @param {number} start @param {number} wanted @param {number} parts */
    const hold = (start, wanted, parts)=>{
        const locks = roomForLock();
        const row = locks.used();
        locks.set(row, OFFSET, start);
        locks.set(row, LENGTH, wanted);
        locks.set(row, PARTS, parts);
        locks.use(row + 1);
    };

    /**
     * Give back one half. The device sees that range now, but the
     * stream advances only when the program returns the whole lock.
     * @param {Table} locks @param {number} index @param {number} part
     */
    const release = (locks, index, part)=>{
        const start = locks.get(index, OFFSET);
        const size = locks.get(index, LENGTH);
        const first = Math.min(size, bytes - start);
        const at = part === FIRST ? start : 0;
        const length = part === FIRST ? first : size - first;
        const left = locks.get(index, PARTS) & ~part;
        if (left)
        {
            locks.set(index, PARTS, left);
        }
        else
        {
            const count = locks.used() - 1;
            for (let i = index; i < count; i++)
            {
                copyLock(locks, i + 1, locks, i);
            }
            locks.use(count);
        }
        markWritten(at, length);
        device?.copy(at, length);
        if (!left)
        {
            returned(start, size);
        }
    };
    /** @param {Table} locks @param {number} pointer */
    const releaseAt = (locks, pointer)=>{
        for (let i = 0, count = locks.used(); i < count; i++)
        {
            const parts = locks.get(i, PARTS);
            if ((parts & FIRST) && pointer === address + locks.get(i, OFFSET))
            {
                release(locks, i, FIRST);
                return true;
            }
            if ((parts & WRAP) && pointer === address)
            {
                release(locks, i, WRAP);
                return true;
            }
        }
        return false;
    };

    /**
     * The events of the positions between two looks, in the order playback met them, a stop's
     * last. Its closures are here, not in `drainNotifications`, which a pump calls for every
     * buffer that sounds and which mostly has nothing to say.
     *
     * @param {number} from @param {number} play @param {boolean} wrapped
     * @param {boolean} stopped
     */
    const eventsPassed = (from, play, wrapped, stopped)=>{
        const passed = (/** @type {number} */ offset)=>offset !== DSBPN_OFFSETSTOP
            && (wrapped ? offset >= from || offset < play : offset >= from && offset < play);
        /** @param {{ offset: number }} entry */
        const travelled = entry=>((entry.offset >>> 0) - from + bytes) % bytes;
        return notifications
            .filter(entry=>passed(entry.offset >>> 0))
            .sort((a, b)=>travelled(a) - travelled(b))
            .concat(stopped
                ? notifications.filter(entry=>(entry.offset >>> 0) === DSBPN_OFFSETSTOP)
                : [])
            .map(entry=>entry.event);
    };

    return {
        /** @type {{ owners: number } | null} Set only when sharing the guest allocation. */
        sharedSamples: null,
        get bytes(){
            return bytes;
        },
        get address(){
            return address;
        },
        get format(){
            return format;
        },

        /**
         * A span as its effects made it: what the device and the mix play
         * of it from now on, the program's own samples left as written.
         *
         * @param {number} at @param {number} from @param {number} count
         */
        setEffected(at, from, count){
            effected = at;
            device?.copy(from, count);
        },
        /** The effects gone: the program's samples are heard again. */
        clearEffected(){
            if (effected)
            {
                effected = 0;
                device?.copy(0, bytes);
            }
        },
        /** Playback reads this address. Lock always returns the original. */
        get playbackAddress(){
            return effected || address;
        },

        /**
         * Adopts a new format. Only the primary buffer's is ever set, and only
         * before anything has been played through it.
         *
         * The allocation is left alone: the primary buffer holds no samples of
         * the program's own, so its length is a figure it reads back rather
         * than a place anything is written.
         *
         * @param {SoundFormat} next
         */
        setFormat(next){
            format = next;
            frequency = next.sampleRate;
            anchorByte = 0;
            anchorMs = now();
            fedByte = 0;
            fedLead = 0;
        },
        get primary(){
            return primary;
        },
        get capabilities(){
            return capabilities;
        },

        addRef: ()=>{
            touched();
            return ++references;
        },
        release: ()=>{
            touched();
            return (references = Math.max(0, references - 1));
        },
        get references(){
            return references;
        },
        /** Whether it can still be reached: a count of zero is not the end of it while kept. */
        reachable: ()=>references > 0 || kept(),
        /** Whether the program's last reference has gone, whatever keeps it besides. */
        get destroyed(){
            return references === 0;
        },

        /**
         * Both cursors at once, because they are one answer: a program reads
         * them together and the gap between them is the whole point.
         *
         * @returns {{ play: number, write: number }}
         */
        cursors(){
            const play = playCursor();
            return { play, write: writeCursor(play) };
        },
        playCursor,
        writeCursor,

        /**
         * The cursors as a line a reader follows by its own clock from now (`buffer-rows.js`),
         * put into `into`: the play cursor, the write cursor at the device's last report, then
         * in frames how far past it the write cursor has been shown, stands now and goes at
         * most, the frames a second, and when now is. False where the host is to be asked.
         *
         * @param {Float64Array} into
         */
        cursorLine(into){
            const play = playCursor();
            // A position passed is told by the call that asks for the cursor.
            if (notifications.length > 0 || bytes % format.blockAlign !== 0
                || (playing && (!device || waits())))
            {
                return false;
            }
            const frame = format.blockAlign;
            into.fill(0);
            into[0] = play;
            into[1] = writeCursor(play);
            if (!playing || !looping)
            {
                readClock(into, 6);
            }
            else
            {
                const reported = lastReported - lastReported % frame;
                into[1] = (reported + span(WRITE_LEAD_MS)) % bytes;
                into[2] = Math.floor((cursor[SHOWN] - reported) / frame);
                into[3] = Math.floor(carriedSince(REPORTED_AT) / frame);
                into[6] = cursor[LOOKED_AT];
                into[4] = Math.floor(byteRate() * DEVICE_BURST_MS / 1000 / frame);
                into[5] = Math.max(1, frequency);
                cursor[FOLLOWED] = lastReported;
                cursor[FOLLOWED_AT] = cursor[REPORTED_AT];
            }
            return true;
        },

        status(){
            settle();
            return (playing ? DSBSTATUS_PLAYING : 0) | (playing && looping
                ? DSBSTATUS_LOOPING
                : 0);
        },

        /** @param {number} flags */
        play(flags){
            settle();
            if (!playing)
            {
                // The cursor starts from where it was left, not from the
                // beginning: a program that stops and starts again expects to
                // continue, and one that wanted the beginning said so.
                anchorMs = now();
                playing = true;
            }
            looping = (flags & DSBPLAY_LOOPING) !== 0;
            if (device)
            {
                placeDevice(anchorByte);
                device.voice.play(looping);
            }
        },

        stop(){
            // The position is kept, because GetCurrentPosition on a stopped
            // buffer has to report where it actually stopped. The read is
            // not pulled back to it: what was read ahead of here is in the
            // mixer and will be heard, and reading it again on resume plays
            // it twice -- for a pause between two sounds, the end of the
            // first one repeated. The same holds after a one-shot ran to
            // its end, where the cursor reads zero again and a read pulled
            // back there hands over the whole sound a second time.
            // Read before the voice is stopped: a stopped voice is what a
            // voice that ran to its end looks like, and taken for one the
            // cursor goes back to the start.
            anchorByte = playCursor();
            device?.voice.stop();
            anchorMs = now();
            // Only a buffer that was playing stops; one that already ran to
            // its end said so when it got there.
            stopOwed ||= playing;
            playing = false;
        },

        /** @param {number} position */
        setCurrentPosition(position){
            reachedEnd = false;
            anchorByte = alignDown((position >>> 0) % bytes);
            anchorMs = now();
            lastNotified = anchorByte;
            ranOut = false;
            // Moved with the cursor, or the next read hands over everything
            // between where playback used to be and where it has been put --
            // which is most of the buffer, played at once.
            fedByte = anchorByte;
            fedLead = 0;
            if (device)
            {
                placeDevice(anchorByte);
            }
        },

        /** @param {number} hz  Zero means the format's own rate. */
        setFrequency(hz){
            // Taken from where the cursor is now, so changing the rate does not
            // move playback: the anchor is in bytes and the rate only decides
            // how fast the next byte arrives.
            anchorByte = playCursor();
            anchorMs = now();
            // What was shown by the old rate stays shown.
            device && playing && looping && devicePosition();
            frequency = (hz >>> 0) === 0 ? format.sampleRate : hz >>> 0;
            device?.voice.retune(frequency);
        },
        get frequency(){
            return frequency;
        },

        /** @param {number} value */
        setVolume(value){
            volume = Math.min(DSBVOLUME_MAX, Math.max(DSBVOLUME_MIN, value | 0));
        },
        get volume(){
            return volume;
        },

        /**
         * That volume as a multiplier.
         *
         * DirectSound states attenuation in hundredths of a decibel, zero being
         * full and -10000 being silence, so the scale is logarithmic and the
         * number a program passes is not a fraction of anything. Treating it as
         * one makes every quiet sound far too loud.
         */
        get gain(){
            return volume <= DSBVOLUME_MIN ? 0 : 10 ** (volume / 2000);
        },

        /** @param {number} value */
        setPan(value){
            pan = Math.min(DSBPAN_RIGHT, Math.max(DSBPAN_LEFT, value | 0));
        },
        get pan(){
            return pan;
        },

        /**
         * That pan as a multiplier for each side, left then right.
         *
         * Hundredths of a decibel like volume, taken off the side the sound is
         * panned away from while the other stays whole -- not a crossfade
         * between the two. The bound is silence on the far side, as the floor
         * of volume is.
         *
         * @returns {[number, number]}
         */
        get balance(){
            const keep = (/** @type {number} */ cut)=>(cut >= DSBPAN_RIGHT ? 0 : 10 ** (-cut / 2000));
            return [keep(Math.max(0, pan)), keep(Math.max(0, -pan))];
        },

        /** @param {{ offset: number, event: number }[]} positions */
        setNotifications(positions){
            notifications = positions.map(entry=>({ ...entry }));
            lastNotified = playCursor();
            // A stop from before these were set is not theirs to report.
            stopOwed = false;
            ranOut = false;
        },
        get notifications(){
            return notifications;
        },

        /**
         * Which notification events the cursor has passed since this was last
         * asked, in the order it passed them, and then those waiting for
         * playback to stop if it has.
         *
         * Crossing is tested rather than compared, because the cursor wraps: a
         * position behind the current one may have been passed a moment ago or
         * not for another whole buffer, and only the direction of travel says
         * which. DSBPN_OFFSETSTOP is no position and never crossed; tested as
         * one, it is past everything and fires on every lap.
         *
         * A position is passed once the frame there has been played: the span
         * runs from where the cursor stood, inclusive, to where it stands now,
         * exclusive. So the position playback starts at is the first one it
         * passes, and a one-shot's last frame is passed as it ends.
         *
         * @returns {readonly number[]}
         */
        drainNotifications(){
            const play = playCursor();
            const from = lastNotified;
            // A lap the device came round since the last look, however near
            // it now stands to where it stood.
            const laps = device ? device.voice.laps : seenLaps;
            const lapped = laps !== seenLaps;
            seenLaps = laps;
            const wrapped = ranOut || lapped || play < from;
            lastNotified = play;
            ranOut = false;
            const stopped = stopOwed;
            stopOwed = false;
            return notifications.length === 0 ? NOTHING
                : eventsPassed(from, play, wrapped, stopped);
        },

        /**
         * Whether a look now -- `drainNotifications`, then `drainPlayed` --
         * would hand out nothing and change nothing: a buffer that is not
         * playing, has no voice, owes no stop, end or lap, and whose cursor
         * stands where the last look left it. A stopped buffer's cursor does
         * not move with time, so it stays idle until the program does
         * something to it; the pump passes it over until then rather than
         * looking at every buffer the program ever made on every turn.
         */
        idle(){
            if (playing || device || stopOwed || ranOut || reachedEnd)
            {
                return false;
            }
            const play = alignDown(anchorByte % bytes);
            if (play !== lastNotified)
            {
                return false;
            }
            if (!looping)
            {
                return play <= fedByte;
            }
            const covered = (play - fedByte + bytes) % bytes;
            return covered === 0 || covered >= bytes - fedLead;
        },

        /**
         * A voice plays its own copy. Only a mixer needs the two ranges.
         * @param {(buffer: any, from: number, first: number, wrap: number) => void} [mix]
         */
        drainPlayed(mix){
            const from = fedByte;
            const count = played();
            if (count > 0)
            {
                takeWritten(from, count);
                if (!device && mix)
                {
                    const first = Math.min(count, bytes - from);
                    mix(this, from, first, count - first);
                }
            }
        },

        /**
         * Bytes handed over that the program had not written since they were
         * last handed over: a lap replayed because the refill was late, or a
         * region played before it was ever filled. Heard as a short repeat.
         */
        get stale(){
            return { bytes: staleBytes, drains: staleDrains, at: [...staleAt],
                trail: staleTrail() };
        },

        /** Output frames the device waited, silent, for this stream to be written. */
        get held(){
            return heldFrames + (device ? device.voice.held : 0);
        },

        /**
         * Locks that began past where the previous one ended, on a looping
         * buffer being played: the bytes between were passed over and, unless
         * a later lock comes back for them, will play as they were a lap ago.
         */
        get skipped(){
            return { bytes: skippedBytes, count: skips };
        },

        /**
         * Write both ranges to the caller's slots once the entire lock is valid.
         * @param {number} offset @param {number} requested @param {number} flags
         * @param {number[]} [into]
         * @param {(out: number[], p1: number, n1: number, p2: number, n2: number) => void} [answer]
         */
        lockRange(offset, requested, flags, into, answer){
            let start = offset >>> 0;
            let wanted = requested >>> 0;
            if ((flags & DSBLOCK_FROMWRITECURSOR) !== 0)
            {
                start = writeCursor(playCursor());
            }
            if ((flags & DSBLOCK_ENTIREBUFFER) !== 0)
            {
                // A whole lap from where the lock starts, wrapping.
                wanted = bytes;
            }
            if (wanted === 0 || wanted > bytes || start >= bytes)
            {
                return false;
            }
            const first = Math.min(wanted, bytes - start);
            const second = wanted - first;
            if (overlaps(start, first, second))
            {
                return false;
            }
            if ((flags & (DSBLOCK_FROMWRITECURSOR | DSBLOCK_ENTIREBUFFER)) === 0)
            {
                noteSkip(start);
            }
            hold(start, wanted, second ? FIRST | WRAP : FIRST);
            if (into && answer)
            {
                answer(into, address + start, first, second ? address : 0, second);
            }
            return true;
        },

        /**
         * A lock the guest handed out (`buffer-rows.js`), the host's from here on.
         *
         * @param {number} start @param {number} wanted
         */
        adopt(start, wanted){
            hold(start, wanted, start + wanted > bytes ? FIRST | WRAP : FIRST);
        },

        /**
         * A lock handed out and given back in the guest: what was written of it is copied to
         * the device now.
         *
         * @param {number} start @param {number} wanted
         */
        written(start, wanted){
            const first = Math.min(wanted, bytes - start);
            if (wanted < bytes)
            {
                noteSkip(start);
            }
            markWritten(start, first);
            device?.copy(start, first);
            if (wanted > first)
            {
                markWritten(0, wanted - first);
                device?.copy(0, wanted - first);
            }
            returned(start, wanted);
        },

        /**
         * Release in order, stopping at an unknown address. Omitting both
         * returns every remaining range (Wine's dsound.c test_lock).
         * @param {number} [first] @param {number} [second]
         */
        unlock(first = 0, second = 0){
            if (!held || !held.used())
            {
                return false;
            }
            if (first || second)
            {
                return (!first || releaseAt(held, first)) && (!second || releaseAt(held, second));
            }
            while (held.used())
            {
                release(held, 0, (held.get(0, PARTS) & FIRST) || WRAP);
            }
            return true;
        },
        get locked(){
            return !!held?.used();
        },
        dispose(){
            if (held)
            {
                run?.give(held.memory.at ?? 0);
                held = null;
            }
            if (trail)
            {
                run?.give(trail.memory.at ?? 0);
                trail = null;
            }
        },

        /**
         * Hands the buffer to the sound device: the whole buffer into the
         * voice's mirror, the voice put where the cursor stands and set
         * playing if the buffer is. `copy` writes a span of the program's
         * buffer into the mirror, and is called again at every unlock.
         *
         * @param {any} voice @param {(from: number, count: number) => void} copy
         */
        attachDevice(voice, copy){
            const at = playCursor();
            device = { voice, copy };
            unbegun = voice.begun === false;
            copy(0, bytes);
            placeDevice(at);
            seenLaps = voice.laps;
            anchorByte = at;
            anchorMs = now();
            if (playing)
            {
                voice.play(looping);
            }
        },
        /**
         * Takes the buffer back from the sound device, a stream's cursor kept where
         * the program was shown it, and answers the voice for its owner to close.
         * A voice is what plays now, as a sound card's are: a buffer that is
         * not playing needs none, and the next Play attaches one again.
         */
        detachDevice(){
            if (!device)
            {
                return null;
            }
            const { voice } = device;
            // From here by the clock, where it plays on.
            anchorByte = playCursor();
            if (playing && looping && !waits())
            {
                anchorByte = alignDown(devicePosition());
            }
            anchorMs = now();
            heldFrames += voice.held;
            device = null;
            return voice;
        },
        get device(){
            return device?.voice ?? null;
        },
    };
}

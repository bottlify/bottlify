/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * MCI's digital-video devices -- `avivideo`, and `digitalvideo` for a file of
 * that kind -- as the string interface drives them: a film opened under an
 * alias, shown in a window of the program's, played to its end with `wait`
 * or behind the program's back without it.
 *
 * The film itself is quartz's (`Film`): the same decoder, clock, window
 * placement and presenter a filter graph plays with, so a program that plays
 * its intro through MCI is shown exactly as one that uses DirectShow.
 *
 * The commands are the ones such a program sends, with their keywords as
 * Windows documents them (MCI command strings, the digital-video set):
 *
 *     open <file> type avivideo alias <a> [parent <hwnd>] [style child]
 *     window <a> handle <hwnd> | handle default [state show|hide|restore|...]
 *     put <a> destination [at <x> <y> <width> <height>]
 *     seek <a> to start | end
 *     break <a> on <virtual key> | off
 *     play <a> [from 0] [to <n>] [repeat] [fullscreen] [wait]
 *     stop | pause <a>, resume <a>, close <a>
 *     status <a> mode | ready | length | position
 */


import { MCIERR, keywordAt, mciInteger, wordAfter } from './mci-words.js';

/** What the driver says its version is. */
const DRIVER_VERSION = '1.1';

/** ShowWindow's states as the `window ... state` keyword names them: shown or not. */
const SHOWN_STATES = new Map([
    ['hide', false], ['minimize', false], ['minimized', false],
    ['show', true], ['restore', true], ['maximize', true], ['maximized', true],
    ['normal', true], ['showna', true], ['shownormal', true], ['iconic', false],
]);

/**
 * @typedef {Object} MciVideoHost
 * @property {() => import('../quartz/graph.js').Film | null
 *     | Promise<import('../quartz/graph.js').Film | null>} film
 *           A new film, or null in a build with no decoder.
 * @property {(key: number) => boolean} keyDown
 *           Whether a virtual key is held now: the break key that ends a wait.
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * @typedef {Object} OfFilm
 * @property {import('../quartz/graph.js').Film | null} film  null for one opened with no file
 * @property {number} parent  The window `open` named, where the picture goes by default.
 * @property {number} breakKey  The virtual key that ends a wait, zero for none.
 */

/**
 * A film and the play of it going on, or the last.
 *
 * @typedef {OfFilm & OfPlay} FilmDevice
 *
 * @typedef {Object} OfPlay
 * @property {boolean} cut  stopped short of its end
 * @property {boolean} paused
 * @property {number | undefined} to  the frame it ends at, the film's end where none
 * @property {boolean} repeat  starts again where it ends
 * @property {import('./mci.js').Ended | null} ended  Told when the play going on or paused ends.
 */

/**
 * At once where the value is here, or once it is.
 *
 * @template T, R @param {T | Promise<T>} value @param {(value: T) => R} then
 * @returns {R | Promise<R>}
 */
const once = (value, then)=>(value instanceof Promise ? value.then(then) : then(value));

/**
 * @param {MciVideoHost} host
 * @returns {import('./mci.js').Driver}
 */
export function createMciVideo(host){
    /** Stops a play, or a paused one, short of its end. @param {FilmDevice} device */
    const halt = device=>{
        device.cut = true;
        device.paused = false;
        device.film?.stop();
    };

    /**
     * A frame a command names: the film's start and where it is can be gone to, as the decoder
     * reads forward only.
     *
     * @param {import('../quartz/graph.js').Film} film @param {string | undefined} word
     * @returns {{ error: number, rewinds: boolean }}
     */
    const placeOf = (film, word)=>{
        const { frames, shown } = film.position();
        const named = word?.toLowerCase();
        const frame = named === 'start' ? 0 : named === 'end' ? frames : mciInteger(word);
        if (frame === null)
        {
            return { error: MCIERR.BAD_INTEGER, rewinds: false };
        }
        if (frame < 0 || frame > frames)
        {
            return { error: MCIERR.OUTOFRANGE, rewinds: false };
        }
        if (frame !== 0 && frame !== shown)
        {
            host.divergence?.('MCI', 'a place in a film is refused: this decoder reads forward'
                + ' only and goes back only to the start');
            return { error: MCIERR.UNSUPPORTED_FUNCTION, rewinds: false };
        }
        return { error: 0, rewinds: frame === 0 };
    };

    return {
        open(file, words){
            /** @param {import('../quartz/graph.js').Film | null} film @param {number} parent */
            const made = (film, parent)=>({ error: 0, device: /** @type {FilmDevice} */ (
                { film,
                    parent, breakKey: 0, cut: false, paused: false, repeat: false, to: undefined,
                    ended: null }) });
            const parentWord = wordAfter(words, 'parent');
            const parent = parentWord === undefined ? 0 : mciInteger(parentWord);
            if (parent === null)
            {
                return { error: MCIERR.BAD_INTEGER };
            }
            if (file === '')
            {
                return made(null, parent);
            }
            return Promise.resolve(host.film()).then(async film=>{
                if (!film)
                {
                    return { error: MCIERR.CANNOT_LOAD_DRIVER };
                }
                if (!await film.open(file))
                {
                    film.close();
                    return { error: MCIERR.FILE_NOT_FOUND };
                }
                const { width, height } = film.size();
                // The window MCI makes for a film is the parent's child at its
                // corner, the film's size, hidden until the film plays.
                film.place({ owner: parent >>> 0, left: 0, top: 0, width, height, visible: false });
                return made(film, parent >>> 0);
            });
        },

        /**
         * From where the film is or its start, and with `repeat` from there again at each
         * end, until it is stopped. The break key ends it only for a call that
         * waits, as MCI's own wait loop does.
         *
         * @param {FilmDevice} device @param {string[]} words @param {boolean} wait
         * @param {(completed: boolean) => void} ended
         */
        play(device, words, wait, ended){
            const { film } = device;
            if (!film)
            {
                return { error: MCIERR.UNSUPPORTED_FUNCTION };
            }
            const from = keywordAt(words, 'from') < 0 ? { error: 0, rewinds: false }
                : placeOf(film, wordAfter(words, 'from'));
            if (from.error !== 0)
            {
                return { error: from.error };
            }
            const { frames, shown } = film.position();
            const named = keywordAt(words, 'to') < 0 ? frames
                : mciInteger(wordAfter(words, 'to'));
            if (named === null)
            {
                return { error: MCIERR.BAD_INTEGER };
            }
            if (named > frames || named < (from.rewinds ? 0 : shown))
            {
                return { error: MCIERR.OUTOFRANGE };
            }
            const to = named === frames ? undefined : named;
            film.place({ visible: true,
                ...keywordAt(words, 'fullscreen') >= 0 ? { fullScreen: true } : {} });
            // A new start to the same end keeps what the play was to be told of.
            const goesOn = device.ended !== null && device.to === to;
            goesOn || halt(device);
            const before = device.ended;
            if (from.rewinds)
            {
                film.whenEnded(null);
                film.stop();
            }
            device.cut = false;
            device.paused = false;
            device.repeat = keywordAt(words, 'repeat') >= 0;
            device.to = to;
            device.ended = ended;
            const over = ()=>{
                film.whenEnded(null);
                film.stopWhen(null);
                device.ended = null;
            };
            /** Whether this play is still the one, after the film's file was opened again. */
            const stands = ()=>device.ended === ended;
            film.whenEnded(()=>{
                if (device.paused)
                {
                    return;
                }
                if (!device.repeat || device.cut)
                {
                    over();
                    ended(!device.cut);
                    return;
                }
                once(film.rewind(), again=>{
                    if (stands() && !again)
                    {
                        over();
                        ended(false);
                    }
                    else if (stands() && !device.paused)
                    {
                        film.play(to);
                    }
                });
            });
            const key = device.breakKey;
            film.stopWhen(!wait || key === 0 ? null : ()=>{
                device.cut = host.keyDown(key);
                return device.cut;
            });
            return once(from.rewinds ? film.rewind() : true, there=>{
                if (stands() && !there)
                {
                    over();
                    before?.(false);
                    return { error: MCIERR.FILE_NOT_FOUND };
                }
                if (stands() && !device.paused)
                {
                    film.play(to);
                }
                return { error: 0, goesOn };
            });
        },

        /** @param {string} verb @param {FilmDevice} device @param {string[]} rest */
        command(verb, device, rest){
            const { film } = device;
            if (!film)
            {
                return verb === 'info' && rest[0]?.toLowerCase() === 'version'
                    ? { error: 0, text: DRIVER_VERSION } : { error: MCIERR.UNSUPPORTED_FUNCTION };
            }
            switch (verb)
            {
                case 'stop':
                    halt(device);
                    return { error: 0 };
                case 'pause':
                    device.paused = device.ended !== null;
                    film.stop();
                    return { error: 0 };
                case 'resume':
                    device.paused = false;
                    film.place({ visible: true });
                    film.play(device.to);
                    return { error: 0 };
                case 'seek':
                {
                    const to = wordAfter(rest, 'to');
                    if (to === undefined)
                    {
                        return { error: MCIERR.MISSING_PARAMETER };
                    }
                    const { error, rewinds } = placeOf(film, to);
                    if (error !== 0)
                    {
                        return { error };
                    }
                    // A seek ends a play: the film stands where it was sent.
                    halt(device);
                    return once(rewinds ? film.rewind() : true, there=>
                        ({ error: there ? 0 : MCIERR.FILE_NOT_FOUND }));
                }
                case 'break':
                {
                    if (keywordAt(rest, 'off') >= 0)
                    {
                        device.breakKey = 0;
                        return { error: 0 };
                    }
                    const key = mciInteger(wordAfter(rest, 'on') ?? '');
                    if (key === null)
                    {
                        return { error: MCIERR.MISSING_PARAMETER };
                    }
                    device.breakKey = key & 0xff;
                    return { error: 0 };
                }
                case 'window':
                {
                    const handle = wordAfter(rest, 'handle');
                    if (handle !== undefined)
                    {
                        const hwnd = handle.toLowerCase() === 'default'
                            ? device.parent : mciInteger(handle);
                        if (hwnd === null)
                        {
                            return { error: MCIERR.BAD_INTEGER };
                        }
                        film.place({ owner: hwnd >>> 0 });
                    }
                    const state = wordAfter(rest, 'state')?.toLowerCase();
                    if (state !== undefined && SHOWN_STATES.has(state))
                    {
                        film.place({ visible: SHOWN_STATES.get(state) });
                    }
                    return { error: 0 };
                }
                case 'put':
                {
                    const at = keywordAt(rest, 'at');
                    if (at < 0)
                    {
                        return { error: 0 };
                    }
                    const [left, top, width, height] = [1, 2, 3, 4]
                        .map(next=>mciInteger(rest[at + next]));
                    if (left === null || top === null || width === null || height === null)
                    {
                        return { error: MCIERR.BAD_INTEGER };
                    }
                    film.place({ left, top, width, height });
                    return { error: 0 };
                }
                case 'status':
                {
                    const item = rest[0]?.toLowerCase();
                    const { frames, shown } = film.position();
                    const text = item === 'mode'
                        ? device.ended !== null && !device.paused ? 'playing' : 'stopped'
                        : item === 'ready' ? 'true'
                            : item === 'length' ? String(frames)
                                : item === 'position' ? String(shown) : null;
                    return text === null ? { error: MCIERR.UNSUPPORTED_FUNCTION }
                        : { error: 0, text };
                }
                case 'where':
                {
                    const { left, top, width, height } = film.placement();
                    return { error: 0, text: `${left} ${top} ${width} ${height}` };
                }
                case 'realize':
                case 'update':
                case 'set':
                case 'setvideo':
                case 'setaudio':
                    return { error: 0 };
                default:
                    host.divergence?.('MCI', `the video device does not answer "${verb}"`);
                    return { error: MCIERR.UNSUPPORTED_FUNCTION };
            }
        },

        /** @param {FilmDevice} device */
        close(device){
            device.cut = true;
            device.paused = false;
            device.film?.close();
        },
    };
}

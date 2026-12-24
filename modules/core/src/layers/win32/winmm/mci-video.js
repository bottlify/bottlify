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
 *     play <a> [fullscreen] [wait]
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
 * @typedef {Object} FilmDevice
 * @property {import('../quartz/graph.js').Film | null} film  null for a device opened with
 *           no file, which closes and says its version and nothing else.
 * @property {number} parent  The window `open` named, where the picture goes by default.
 * @property {number} breakKey  The virtual key that ends a wait, zero for none.
 * @property {boolean} cut  The play going on is being stopped short of its end.
 * @property {boolean} paused
 * @property {import('./mci.js').Ended | null} ended  Told when the play going on or paused ends.
 */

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

    return {
        open(file, words){
            /** @param {import('../quartz/graph.js').Film | null} film @param {number} parent */
            const made = (film, parent)=>({ error: 0, device: /** @type {FilmDevice} */ (
                { film, parent, breakKey: 0, cut: false, paused: false, ended: null }) });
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
         * From where the film is. The break key ends it only for a call that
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
            film.place({ visible: true,
                ...keywordAt(words, 'fullscreen') >= 0 ? { fullScreen: true } : {} });
            if (['from', 'to', 'repeat'].some(word=>keywordAt(words, word) >= 0))
            {
                host.divergence?.('MCI', 'play from/to/repeat plays the film once from where it is');
            }
            // Every play is to the film's end, so one over another goes on with it.
            const goesOn = device.ended !== null;
            device.cut = false;
            device.paused = false;
            device.ended = ended;
            film.whenEnded(()=>{
                if (device.paused)
                {
                    return;
                }
                film.whenEnded(null);
                film.stopWhen(null);
                const told = device.ended;
                device.ended = null;
                told?.(!device.cut);
            });
            const key = device.breakKey;
            film.stopWhen(!wait || key === 0 ? null : ()=>{
                device.cut = host.keyDown(key);
                return device.cut;
            });
            film.play();
            return { error: 0, goesOn };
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
                    film.play();
                    return { error: 0 };
                case 'seek':
                {
                    const to = wordAfter(rest, 'to')?.toLowerCase();
                    if (to !== 'start' || film.position().shown > 0)
                    {
                        host.divergence?.('MCI', `seek to ${to ?? '?'} is not honoured: `
                            + 'this decoder reads forward only');
                    }
                    return { error: 0 };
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
                    const text = item === 'mode' ? film.mode()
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

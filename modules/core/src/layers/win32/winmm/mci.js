/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * MCI: the devices a process has open, by id and by alias, and the commands
 * given to them. A command string's words are the one form here;
 * mciSendCommand's messages are turned into them (`mci-calls.js`). What every
 * device shares - opening and naming, `close`, `sysinfo`, the `all` device,
 * `notify` and `wait` - is answered here, the rest by the driver of the
 * device's type (`Driver`): `waveaudio` (`mci-wave.js`), and `avivideo` and
 * `digitalvideo` (`mci-video.js`). Any other type a Windows install registers
 * fails to load its driver, as on a machine without that hardware.
 */

import { MCIERR, wordAfter } from './mci-words.js';
import { afterWait } from '../after-wait.js';

/** The id `all` names: every open device at once. */
export const MCI_ALL_DEVICE_ID = 0xffffffff;

const MM_MCINOTIFY = 0x03b9;
const MCI_NOTIFY_SUCCESSFUL = 1;
const MCI_NOTIFY_SUPERSEDED = 2;
const MCI_NOTIFY_ABORTED = 4;

/** The device types by MCI_DEVTYPE_* id, MCI_DEVTYPE_FIRST up. */
export const DEVICE_TYPES = ['vcr', 'videodisc', 'overlay', 'cdaudio', 'dat', 'scanner',
    'animation', 'digitalvideo', 'other', 'waveaudio', 'sequencer'];
export const MCI_DEVTYPE_FIRST = 0x201;

/** The types a driver is registered for. */
const REGISTERED_TYPES = new Set([...DEVICE_TYPES, 'avivideo', 'mpegvideo']);
/** The type that opens a file by its extension. */
const EXTENSION_TYPES = new Map([['wav', 'waveaudio'], ['avi', 'avivideo'], ['cda', 'cdaudio'],
    ...['mid', 'midi', 'rmi'].map(name=>/** @type {[string, string]} */ ([name, 'sequencer'])),
    ...['aif', 'aifc', 'aiff', 'asf', 'au', 'm1v', 'mp2', 'mp3', 'mpa', 'mpe', 'mpeg', 'mpg',
        'snd', 'wma', 'wmv'].map(name=>/** @type {[string, string]} */ ([name, 'mpegvideo']))]);

/** The verbs of MCI's core command table, which any device takes. */
const CORE_VERBS = new Set(['break', 'capability', 'close', 'info', 'load', 'open', 'pause',
    'play', 'record', 'resume', 'save', 'seek', 'set', 'sound', 'status', 'stop', 'sysinfo']);
/** The verbs a type's own table adds, known only to a device that is open. */
const DEVICE_VERBS = new Set(['capture', 'configure', 'copy', 'cue', 'cut', 'delete', 'escape',
    'freeze', 'list', 'monitor', 'paste', 'put', 'quality', 'realize', 'reserve', 'restore',
    'setaudio', 'setvideo', 'signal', 'spin', 'step', 'undo', 'unfreeze', 'update', 'where',
    'window']);

/**
 * An answer: an MCIERR or 0, and the text of a success. `mustFit`: one that
 * does not fit the caller's buffer is MCIERR_PARAM_OVERFLOW rather than cut.
 *
 * @typedef {{ error: number, text?: string, mustFit?: boolean }} Answer
 */

/**
 * What `play` tells once for each play it accepted, inside the call where it is
 * over at once: whether it reached its end or was cut short.
 *
 * @typedef {(completed: boolean) => void} Ended  called once, when a play is at its end or
 *     can no longer get there: a pause ends nothing
 *
 * @typedef {{ error: number, device?: any }} Opened
 */

/**
 * A play's answer. `goesOn`: it took the place of one that was to end where it ends,
 * whose own `ended` is then never called.
 *
 * @typedef {Answer & { goesOn?: boolean }} Played
 */

/** @template T @typedef {T | Promise<T>} Later  the driver may have a file to open first */

/**
 * A type's driver; `words` are a command's after the device's name, `notify` and
 * `wait` taken off, and a file '' a new one or none.
 *
 * @typedef {Object} Driver
 * @property {(file: string, words: string[]) => Later<Opened>} open
 * @property {(device: any, words: string[], wait: boolean, ended: Ended) => Later<Played>} play
 * @property {(verb: string, device: any, words: string[]) => Later<Answer>} command
 * @property {(device: any) => void} close
 */

/**
 * @typedef {Object} Device
 * @property {number} id
 * @property {string} alias
 * @property {string} type
 * @property {Driver} driver
 * @property {any} state
 * @property {Play | null} play  the one going on or paused
 * @property {boolean} auto  opened for one play, and closed after it
 */

/**
 * @typedef {Object} Play
 * @property {number} hwnd  told when it ends, 0 for none
 * @property {(() => void)[]} waits  the calls that last until it ends
 * @property {number} over  how it ended, as MM_MCINOTIFY says it, 0 while it has not
 */

/**
 * @param {Parameters<typeof afterWait>[0] & {
 *     drivers: { waveaudio: Driver | null, video: Driver | null },
 *     post?: (hwnd: number, message: number, wParam: number, lParam: number) => void }} host
 */
export function createMci(host){
    const then = afterWait(host);
    /** @type {Map<number, Device>} */
    const devices = new Map();

    /** @param {number} hwnd @param {number} flag @param {number} id */
    const notify = (hwnd, flag, id)=>{
        if (hwnd !== 0)
        {
            host.post?.(hwnd, MM_MCINOTIFY, flag, id);
        }
    };
    /** @param {string} name */
    const byAlias = name=>[...devices.values()]
        .find(device=>device.alias.toLowerCase() === name.toLowerCase()) ?? null;
    /** @param {string} type */
    const driverFor = type=>(type === 'waveaudio' ? host.drivers.waveaudio
        : type === 'avivideo' || type === 'digitalvideo' ? host.drivers.video : null);

    /** @param {Device} device */
    const close = device=>{
        if (devices.get(device.id) === device)
        {
            devices.delete(device.id);
            device.driver.close(device.state);
        }
    };

    /**
     * What a device's name says: its type, and the element it opens - from
     * `type!element`, from a type alone, or from a file and a `type` keyword or
     * its extension.
     *
     * @param {string} name @param {string | undefined} given  the `type` keyword's
     * @returns {{ type: string, element: string } | { error: number }}
     */
    const named = (name, given)=>{
        const bang = name.indexOf('!');
        const prefix = name.slice(0, Math.max(0, bang)).toLowerCase();
        if (given !== undefined)
        {
            return { type: given.toLowerCase(), element: name };
        }
        if (REGISTERED_TYPES.has(prefix))
        {
            return { type: prefix, element: name.slice(bang + 1) };
        }
        if (REGISTERED_TYPES.has(name.toLowerCase()))
        {
            return { type: name.toLowerCase(), element: '' };
        }
        const extension = /\.([^.\\/]*)$/.exec(name)?.[1];
        const type = EXTENSION_TYPES.get(extension?.toLowerCase() ?? '');
        return type !== undefined ? { type, element: name }
            : { error: extension === undefined ? MCIERR.INVALID_DEVICE_NAME
                : MCIERR.EXTENSION_NOT_FOUND };
    };

    /**
     * `open`: aliased by `alias`, by its element, or by its type.
     *
     * @param {string | undefined} name @param {string[]} rest
     * @returns {Answer | Promise<Answer>}  the device's id
     */
    const open = (name, rest)=>{
        if (name === undefined || name.toLowerCase() === 'all')
        {
            return { error: name === undefined ? MCIERR.MISSING_DEVICE_NAME
                : MCIERR.CANNOT_USE_ALL };
        }
        const what = named(name, wordAfter(rest, 'type'));
        if ('error' in what)
        {
            return what;
        }
        const { type, element } = what;
        const isNew = element.toLowerCase() === 'new';
        const alias = wordAfter(rest, 'alias') ?? (isNew ? undefined : element || name);
        if (alias === undefined)
        {
            return { error: MCIERR.NEW_REQUIRES_ALIAS };
        }
        if (byAlias(alias))
        {
            return { error: MCIERR.DUPLICATE_ALIAS };
        }
        const driver = driverFor(type);
        if (!driver)
        {
            return { error: REGISTERED_TYPES.has(type) ? MCIERR.CANNOT_LOAD_DRIVER
                : MCIERR.INVALID_DEVICE_NAME };
        }
        return then(driver.open(isNew ? '' : element, rest), ({ error, device })=>{
            if (error !== 0)
            {
                return { error };
            }
            // The lowest id no open device holds.
            let id = 1;
            while (devices.has(id))
            {
                id++;
            }
            devices.set(id, { id, alias, type, driver, state: device, play: null, auto: false });
            return { error: 0, text: String(id) };
        });
    };

    /**
     * `sysinfo`: counting and naming the types installed and the devices open.
     *
     * @param {string} name @param {string[]} items
     * @returns {Answer}
     */
    const sysinfo = (name, items)=>{
        const all = name.toLowerCase() === 'all';
        const [item, which] = items.map(word=>word.toLowerCase());
        if (item === 'installname')
        {
            const device = byAlias(name);
            return all ? { error: MCIERR.CANNOT_USE_ALL }
                : device ? { error: 0, text: device.type } : { error: MCIERR.INVALID_DEVICE_NAME };
        }
        const wanted = name.toLowerCase();
        if (!all && !DEVICE_TYPES.includes(wanted))
        {
            return { error: MCIERR.DEVICE_TYPE_REQUIRED };
        }
        /** @param {string} type */
        const ours = type=>all || (type === 'avivideo' ? 'digitalvideo' : type) === wanted;
        // Digital video has no installed device of its own: `avivideo` opens its films.
        const names = items.some(word=>word.toLowerCase() === 'open')
            ? [...devices.values()].filter(({ type })=>ours(type)).map(({ alias })=>alias)
            : DEVICE_TYPES.filter(type=>ours(type) && type !== 'digitalvideo' && driverFor(type));
        if (item === 'quantity')
        {
            return { error: 0, text: String(names.length) };
        }
        if (item !== 'name')
        {
            return { error: MCIERR.UNRECOGNIZED_KEYWORD };
        }
        const text = names[Number.parseInt(which ?? '', 10) - 1];
        return text === undefined ? { error: MCIERR.OUTOFRANGE } : { error: 0, text };
    };

    /** @param {Device} device @param {Play} play @param {boolean} completed */
    const ended = (device, play, completed)=>{
        play.over = completed ? MCI_NOTIFY_SUCCESSFUL : MCI_NOTIFY_ABORTED;
        notify(play.hwnd, play.over, device.id);
        play.hwnd = 0;
        // Another play in its place keeps the device open.
        if (device.play === play)
        {
            device.play = null;
            if (device.auto)
            {
                close(device);
            }
        }
        for (const done of play.waits.splice(0))
        {
            done();
        }
    };

    /**
     * A command that asked for a notice of its own takes the place of a play's still
     * to come (MM_MCINOTIFY); one that ended the play has it told as aborted alone.
     *
     * @param {Device} device @param {Play | null} play
     */
    const supersede = (device, play)=>{
        if (play)
        {
            notify(play.hwnd, MCI_NOTIFY_SUPERSEDED, device.id);
            play.hwnd = 0;
        }
    };

    /**
     * `play`: its notice goes out when it ends, and with `wait` the answer too. One to
     * the end another was going to has that one's waits, and its notice unless it asks
     * for its own.
     *
     * @param {Device} device @param {string[]} words
     * @param {{ hwnd: number, asks: boolean, wait: boolean }} how
     * @returns {Answer | Promise<Answer>}
     */
    const playOn = (device, words, { hwnd, asks, wait })=>{
        const before = device.play;
        /** @type {Play} */
        const play = { hwnd, waits: [], over: 0 };
        device.play = play;
        // Listed first: a film already at its end ends as it is played.
        const waited = wait
            ? new Promise(done=>void play.waits.push(()=>done({ error: 0 }))) : null;
        // Taken over before the driver is asked: it may wait, and the play end meanwhile.
        return then(device.driver.play(device.state, words, wait,
            completed=>ended(device, play, completed)), ({ goesOn, ...answer })=>{
            if (answer.error !== 0)
            {
                if (device.play === play)
                {
                    device.play = before?.over ? null : before;
                }
                return answer;
            }
            if (goesOn && before)
            {
                if (asks)
                {
                    supersede(device, before);
                }
                else if (!play.over)
                {
                    play.hwnd = before.hwnd;
                }
                else
                {
                    notify(before.hwnd, play.over, device.id);
                }
                const waits = before.waits.splice(0);
                play.over ? waits.forEach(done=>done()) : play.waits.push(...waits);
            }
            return waited ?? answer;
        });
    };

    /**
     * A command on an open device; any but a play is told of as it is answered.
     *
     * @param {Device} device @param {string} verb @param {string[]} words
     * @param {{ hwnd: number, asks: boolean, wait: boolean }} how  `asks` for a notice,
     *     `hwnd` 0 where there is no window to tell
     * @returns {Answer | Promise<Answer>}
     */
    const onDevice = (device, verb, words, how)=>{
        const { driver, state, id } = device;
        if (verb === 'play')
        {
            return playOn(device, words, how);
        }
        if (verb === 'close')
        {
            close(device);
        }
        return then(verb === 'close' ? { error: 0 } : driver.command(verb, state, words),
            (/** @type {Answer} */ answer)=>{
                if (answer.error === 0 && how.asks)
                {
                    supersede(device, device.play);
                    notify(how.hwnd, MCI_NOTIFY_SUCCESSFUL, id);
                }
                return answer;
            });
    };

    /**
     * A command string, split into words (`mciWords`).
     *
     * @param {string[]} command @param {number} callback  the window `notify` posts to
     * @returns {Answer | Promise<Answer>}
     */
    const send = (command, callback)=>{
        const [first, name, ...given] = command;
        const verb = first?.toLowerCase();
        if (verb === undefined)
        {
            return { error: MCIERR.MISSING_COMMAND_STRING };
        }
        if (!CORE_VERBS.has(verb) && !DEVICE_VERBS.has(verb))
        {
            return { error: MCIERR.UNRECOGNIZED_COMMAND };
        }
        const flags = given.map(word=>word.toLowerCase());
        const wantsNotify = flags.includes('notify');
        const how = { hwnd: wantsNotify ? callback >>> 0 : 0, asks: wantsNotify,
            wait: flags.includes('wait') };
        const words = given.filter((_, at)=>flags[at] !== 'notify' && flags[at] !== 'wait');
        if (verb === 'open')
        {
            return then(open(name, words), answer=>{
                if (answer.error === 0)
                {
                    notify(how.hwnd, MCI_NOTIFY_SUCCESSFUL, Number(answer.text));
                }
                return answer;
            });
        }
        if (name === undefined)
        {
            return { error: MCIERR.MISSING_DEVICE_NAME };
        }
        if (verb === 'sysinfo')
        {
            const answer = sysinfo(name, words);
            if (answer.error === 0)
            {
                notify(how.hwnd, MCI_NOTIFY_SUCCESSFUL, 0);
            }
            return { ...answer, mustFit: true };
        }
        if (verb === 'sound')
        {
            // A system sound by its name: none is defined, the default one neither.
            return { error: MCIERR.HARDWARE };
        }
        if (name.toLowerCase() === 'all')
        {
            if (!CORE_VERBS.has(verb) || ['status', 'info', 'capability'].includes(verb))
            {
                return { error: CORE_VERBS.has(verb) ? MCIERR.CANNOT_USE_ALL
                    : MCIERR.UNRECOGNIZED_COMMAND };
            }
            const answers = [...devices.values()].map(device=>
                onDevice(device, verb, words, { ...how, wait: false }));
            return then(answers.some(answer=>answer instanceof Promise) ? Promise.all(answers)
                : answers, (/** @type {Answer[]} */ each)=>{
                const errors = new Set(each.map(({ error })=>error));
                errors.delete(0);
                return { error: errors.size > 1 ? MCIERR.MULTIPLE : [...errors][0] ?? 0 };
            });
        }
        const device = byAlias(name);
        if (device)
        {
            return onDevice(device, verb, words, how);
        }
        if (!CORE_VERBS.has(verb))
        {
            return { error: MCIERR.UNRECOGNIZED_COMMAND };
        }
        if (verb === 'close' || verb === 'break')
        {
            return { error: MCIERR.INVALID_DEVICE_NAME };
        }
        if (wantsNotify)
        {
            return { error: MCIERR.NOTIFY_ON_AUTO_OPEN };
        }
        // `play sound.wav`: a device named by its type or its file is opened for
        // the command and closed once that is done, a play once it ends.
        return then(open(name, []), ({ error, text })=>{
            const opened = error === 0 ? devices.get(Number(text)) : undefined;
            if (!opened)
            {
                return { error };
            }
            opened.auto = true;
            return then(onDevice(opened, verb, words, how), answer=>{
                if (!opened.play)
                {
                    close(opened);
                }
                return answer;
            });
        });
    };

    return {
        send,
        /** @param {number} id  an open device, null for none */
        device: id=>devices.get(id) ?? null,
        /**
         * mciGetDeviceID: the id an alias names, MCI_ALL_DEVICE_ID for `all`, else 0:
         * a type or a file name is not looked up.
         *
         * @param {string} name
         */
        deviceId: name=>(name.trim().toLowerCase() === 'all' ? MCI_ALL_DEVICE_ID
            : byAlias(name.trim())?.id ?? 0),
    };
}

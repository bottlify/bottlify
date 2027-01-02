/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the thread that showed a frame waited for since the frame before: an object, its time, a
 * call the host answered later. A frame that took long and ran little is made of these, and no
 * phase of the process's own thread says so, as it runs other threads meanwhile. Kept for every
 * thread, as nobody knows which will show the next, and told of a long frame alone.
 */

/** From how long on a frame is told what it waited for: three frames of 60 a second. */
export const LONG_FRAME_MS = 50;
/** The least wait kept, and how many names of one thread; what is past them goes to the last. */
const LEAST_MS = 1;
const NAMES = 8;
const THE_REST = 'other waits';

/**
 * @typedef {object} Waited  of one thread, kept with it
 * @property {number} frame  which it was told in
 * @property {number} count
 * @property {string[]} names @property {string[]} by  who ended the last of each
 * @property {Float64Array} ms @property {Uint32Array} times
 */

export function createFrameWaits(){
    let frame = 0;
    /** When the frame under way began, in host ms. */
    let began = -Infinity;
    /** Who made the last call that shows a frame: the frame ends later, in whoever's turn.
     * @type {{ name: string, frameWaits?: Waited } | null} */
    let showing = null;
    return {
        /** @param {{ name: string, frameWaits?: Waited } | null} thread */
        shows(thread){
            showing = thread;
        },
        /**
         * A wait of `thread`'s is over. @param {{ frameWaits?: Waited }} thread
         * @param {string} name  what for; a number of ms, as a Sleep's is, is told as one
         * @param {string} by  who ended it @param {number} from @param {number} to  in host ms
         */
        ended(thread, name, by, from, to){
            // What of it lay in the frame before is that frame's.
            const ms = to - Math.max(from, began);
            if (!(ms >= LEAST_MS))
            {
                return;
            }
            // cold: once a thread.
            const waited = thread.frameWaits ??= { frame, count: 0,
                names: new Array(NAMES).fill(''), by: new Array(NAMES).fill(''),
                ms: new Float64Array(NAMES), times: new Uint32Array(NAMES) };
            if (waited.frame !== frame)
            {
                waited.frame = frame;
                waited.count = 0;
            }
            const first = name.charCodeAt(0);
            if (first >= 0x30 && first <= 0x39)
            {
                name = 'Sleep';
            }
            let at = 0;
            while (at < waited.count && waited.names[at] !== name)
            {
                at++;
            }
            if (at === NAMES)
            {
                at = NAMES - 1;
                waited.names[at] = THE_REST;
            }
            if (at === waited.count)
            {
                waited.count++;
                waited.names[at] = name;
                waited.ms[at] = waited.times[at] = 0;
            }
            waited.ms[at] += ms;
            waited.times[at]++;
            waited.by[at] = by;
        },
        /**
         * The frame ends at `now`: each of what the thread that shows them waited for where it was
         * long; the next begins. @param {number} now  in host ms
         * @param {(name: string, ms: number) => void} tell
         */
        closes(now, tell){
            const waited = showing?.frameWaits;
            if (waited !== undefined && waited.frame === frame && now - began >= LONG_FRAME_MS)
            {
                for (let at = 0; at < waited.count; at++)
                {
                    // cold: of a long frame.
                    tell(`${/** @type {any} */ (showing).name} waited: ${waited.names[at]} x${
                        waited.times[at]} ended by ${waited.by[at]}`, waited.ms[at]);
                }
            }
            frame++;
            began = now;
        },
    };
}

/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What each of the last frames drew, for the report: numbers in records filled in turn, and
 * their text made when the report asks. Made at every present, the text was garbage a frame
 * and 240 frames of it were kept.
 */

import { NumberList } from '../internal/number-list.js';

/** The viewports counted for one target, past which a frame says only that there were more. */
const VIEWS_COUNTED = 8;

/** @param {number} value */
const round = value=>Math.round(value * 1000) / 1000;

/** The draws that went into one target, and through which viewports. */
class TargetCount {
    constructor(){
        /** The surface while the frame is recorded; let go of with it. @type {any} */
        this.surface = null;
        this.width = -1;
        this.height = -1;
        this.draws = 0;
        this.views = new NumberList();
        /** Whether a draw went into it while it was not the back buffer. */
        this.offscreen = false;
        this.shown = false;
    }

    /** @param {number} x @param {number} y @param {number} width @param {number} height */
    through(x, y, width, height){
        const { views } = this;
        for (let at = 0; at < views.length; at += 4)
        {
            if (views.at(at) === x && views.at(at + 1) === y && views.at(at + 2) === width
                && views.at(at + 3) === height)
            {
                return;
            }
        }
        if (views.length < VIEWS_COUNTED * 4)
        {
            views.push(x);
            views.push(y);
            views.push(width);
            views.push(height);
        }
    }
}

/** One frame: counted as it is recorded, closed at its present. */
class FrameRecord {
    index = -1;
    draws = 0;
    placeholder = 0;
    truncated = 0;
    uploads = 0;
    /** The textures sampled, each once. */
    textures = 0;
    clears = 0;
    clearColor = -1;
    offscreenDraws = 0;
    offscreenTargets = 0;
    fogged = 0;
    fog = '';
    /** What its draws took this side as the program made them, some timed for them all. */
    drawMs = 0;
    /** The draws that found bytes written since the last to send first. */
    heldDraws = 0;
    /** What its replay onto the device took, -1 until it has. */
    replayMs = -1;
    viewportX = 0;
    viewportY = 0;
    viewportWidth = 0;
    viewportHeight = 0;
    targetWidth = 0;
    targetHeight = 0;
    targetCount = 0;
    lightCount = 0;

    constructor(){
        /** @type {TargetCount[]} */
        this.targets = [];
        /** Each fog setting drawn under, and its draws. @type {string[]} */
        this.fogs = [];
        this.fogDraws = new NumberList();
        /** Each light's colour and position as the frame ended, six numbers. */
        this.lights = new Float64Array(48);
    }

    /** Counts nothing, its lists' room kept. */
    clear(){
        this.index = -1;
        this.draws = 0;
        this.placeholder = 0;
        this.truncated = 0;
        this.uploads = 0;
        this.textures = 0;
        this.clears = 0;
        this.clearColor = -1;
        this.offscreenDraws = 0;
        this.offscreenTargets = 0;
        this.fogged = 0;
        this.fog = '';
        this.drawMs = 0;
        this.heldDraws = 0;
        this.replayMs = -1;
        this.viewportX = 0;
        this.viewportY = 0;
        this.viewportWidth = 0;
        this.viewportHeight = 0;
        this.targetWidth = 0;
        this.targetHeight = 0;
        this.targetCount = 0;
        this.fogDraws.clear();
        this.lightCount = 0;
    }

    /**
     * The count of a target drawn into, or null before its first draw of the frame.
     *
     * @param {any} surface
     */
    targetOf(surface){
        for (let index = 0; index < this.targetCount; index++)
        {
            if (this.targets[index].surface === surface)
            {
                return this.targets[index];
            }
        }
        return null;
    }

    /** @param {any} surface @param {number} width @param {number} height  -1 for no surface */
    addTarget(surface, width, height){
        const into = this.targets[this.targetCount] ??= new TargetCount();
        this.targetCount++;
        into.surface = surface;
        into.width = width;
        into.height = height;
        into.draws = 0;
        into.views.clear();
        into.offscreen = false;
        into.shown = false;
        return into;
    }

    /**
     * The lights the frame ended with. Written where they lie: a fraction handed on as an
     * argument is a number on the heap.
     *
     * @param {readonly any[]} lights
     */
    litBy(lights){
        if (this.lights.length < lights.length * 6)
        {
            this.lights = new Float64Array(lights.length * 6);
        }
        const into = this.lights;
        for (let at = 0; at < lights.length; at++)
        {
            const { Diffuse, Position } = lights[at];
            into[at * 6] = Diffuse.r;
            into[at * 6 + 1] = Diffuse.g;
            into[at * 6 + 2] = Diffuse.b;
            into[at * 6 + 3] = Position.x;
            into[at * 6 + 4] = Position.y;
            into[at * 6 + 5] = Position.z;
        }
        this.lightCount = lights.length;
    }

    /** A draw under a fog setting. @param {string} setting */
    foggedBy(setting){
        this.fogged++;
        this.fog = setting;
        const { fogs, fogDraws } = this;
        for (let index = 0; index < fogDraws.length; index++)
        {
            if (fogs[index] === setting)
            {
                fogDraws.set(index, fogDraws.at(index) + 1);
                return;
            }
        }
        fogs[fogDraws.length] = setting;
        fogDraws.push(1);
    }

    /** As the report gives it. @param {boolean} timed  whether the build times its draws */
    told(timed){
        const { lights } = this;
        const lit = [];
        for (let at = 0; at < this.lightCount * 6; at += 6)
        {
            lit.push(`${round(lights[at])},${round(lights[at + 1])}`
                + `,${round(lights[at + 2])}`
                + `@${Math.round(lights[at + 3])},${Math.round(lights[at + 4])}`
                + `,${Math.round(lights[at + 5])}`);
        }
        return {
            index: this.index,
            draws: this.draws,
            placeholder: this.placeholder,
            truncated: this.truncated,
            uploads: this.uploads,
            textures: this.textures,
            // What decides a black or a frozen picture: a frame that only cleared, or drew
            // only into targets that are not the one shown, or a viewport that was not the
            // back buffer at all.
            clears: this.clears,
            clearColor: this.clearColor < 0
                ? '' : `#${this.clearColor.toString(16).padStart(8, '0')}`,
            offscreenDraws: this.offscreenDraws,
            offscreenTargets: this.offscreenTargets,
            // In the order it first drew into each; `back` for the one presented.
            targets: this.targets.slice(0, this.targetCount).map(into=>{
                const views = into.views.length / 4;
                return `${into.shown ? 'back ' : ''}`
                    + `${into.width < 0 ? 'none' : `${into.width}x${into.height}`} x${into.draws}`
                    + `${views > 1
                        ? ` in ${views}${views === VIEWS_COUNTED ? '+' : ''} views` : ''}`;
            }).join(', '),
            viewport: `${this.viewportX},${this.viewportY}`
                + ` ${this.viewportWidth}x${this.viewportHeight}`,
            target: `${this.targetWidth}x${this.targetHeight}`,
            fogged: this.fogged,
            fog: this.fog,
            fogs: this.fogDraws.slice().map((draws, at)=>`${this.fogs[at]}x${draws}`).join(' '),
            // A scene that brightens and darkens on its own is either lit differently frame to
            // frame or drawn differently, and this is what separates the two.
            lights: lit.join(' '),
            ...(timed ? { drawMs: Math.round(this.drawMs * 100) / 100,
                heldDraws: this.heldDraws } : {}),
            ...(this.replayMs < 0 ? {} : { replayMs: Math.round(this.replayMs * 100) / 100 }),
        };
    }
}

/**
 * The last `limit` frames presented and the one being recorded.
 *
 * @param {number} limit @param {boolean} timed  whether the build times a frame's draws
 */
export function createFrameHistory(limit, timed){
    /** In a ring, the one being recorded among them. @type {FrameRecord[]} */
    const records = [new FrameRecord()];
    let presented = 0;
    return {
        /** The frame being recorded. */
        current: ()=>records[presented % (limit + 1)],

        /**
         * Closes the frame being recorded at its present, and starts the next.
         *
         * @param {number} index @param {any} backBuffer @param {number} width
         * @param {number} height  the back buffer's
         * @param {{ x: number, y: number, width: number, height: number }} viewport
         * @param {readonly any[]} lights  the enabled ones, in order
         * @returns {FrameRecord} the frame closed; filled again `limit` presents later
         */
        close(index, backBuffer, width, height, viewport, lights){
            const frame = records[presented % (limit + 1)];
            frame.index = index;
            for (let at = 0; at < frame.targetCount; at++)
            {
                const into = frame.targets[at];
                into.shown = into.surface === backBuffer;
                into.surface = null;
                frame.offscreenTargets += into.offscreen ? 1 : 0;
            }
            frame.viewportX = viewport.x;
            frame.viewportY = viewport.y;
            frame.viewportWidth = viewport.width;
            frame.viewportHeight = viewport.height;
            frame.targetWidth = width;
            frame.targetHeight = height;
            frame.litBy(lights);
            presented++;
            const next = records[presented % (limit + 1)];
            if (next)
            {
                next.clear();
            }
            else
            {
                records.push(new FrameRecord());
            }
            return frame;
        },

        /** The frames presented, oldest first, as the report gives them. */
        told(){
            const frames = [];
            for (let at = Math.max(0, presented - limit); at < presented; at++)
            {
                frames.push(records[at % (limit + 1)].told(timed));
            }
            return frames;
        },
    };
}

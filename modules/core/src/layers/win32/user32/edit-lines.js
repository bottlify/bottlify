/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A multi-line edit's text as lines, kept from one look to the next: a console appends a line at a
 * time and asks after each where its text ends, and the whole text broken again at every append
 * held the thread 19 ms in a game's load, longer with each line. What stands before the paragraph
 * a change begins in is kept, and a line appended is read by itself: an engine joins the whole text
 * into one piece of memory at the first character read of it.
 */

/** How much of the text's end is kept apart, joined again at each line: what a console shows. */
const TAIL = 512;

/** Whether `character` ends a paragraph. @param {string} character */
const breaks = character=>character === '\r' || character === '\n';

/**
 * Lines by the index of their first character and of the one past their last. By numbers: a
 * line's text cut out of the whole keeps every text it was ever cut from.
 */
export class EditLines {
    constructor(){
        this.text = '';
        /** The end of the text from `tailAt`, the last paragraph in it. */
        this.tail = '';
        this.tailAt = 0;
        /** How much of the text the lines are of: less once it was appended to. */
        this.laid = 0;
        /** Where the last paragraph laid begins. */
        this.paragraph = 0;
        /** What the lines were broken by: another width or font breaks them all anew. */
        this.room = -1;
        /** @type {number[]} */
        this.starts = [];
        /** @type {number[]} */
        this.ends = [];
        /** How wide each character of the font is, as measured. @type {Map<string, number>} */
        this.widths = new Map();
    }

    get length(){
        return this.starts.length;
    }

    /** @param {number} index */
    textOf(index){
        const start = this.starts[index];
        return start >= this.tailAt
            ? this.tail.slice(start - this.tailAt, this.ends[index] - this.tailAt)
            : this.text.slice(start, this.ends[index]);
    }

    /** `text` with `piece` after it, the next look laying only that where these are the lines of
     * `text`. @param {string} text @param {string} piece @returns {string} */
    append(text, piece){
        if (this.text !== text)
        {
            return text + piece;
        }
        this.text += piece;
        this.tail += piece;
        return this.text;
    }

    /** The line character `at` is on: the last that starts there or before. @param {number} at */
    lineAt(at){
        let low = 0;
        let high = this.starts.length;
        while (low < high)
        {
            const middle = (low + high) >> 1;
            if (this.starts[middle] <= at)
            {
                low = middle + 1;
            }
            else
            {
                high = middle;
            }
        }
        return Math.max(0, low - 1);
    }

    /** The first line `at` lies in or just past the end of, as a caret stands at a wrapped line's
     * end; the last line where it is on none. @param {number} at */
    lineEndingPast(at){
        let line = this.lineAt(at);
        if (this.ends[line] < at)
        {
            return this.starts.length - 1;
        }
        while (line > 0 && this.ends[line - 1] >= at)
        {
            line--;
        }
        return line;
    }

    /** The next look breaks every line anew: another font. */
    forget(){
        this.starts.length = 0;
        this.ends.length = 0;
        this.widths.clear(); // cold: at a font
    }

    /** `text` as one line, a break in it a character as any. @param {string} text @returns {this} */
    onlyLine(text){
        this.text = this.tail = text;
        this.tailAt = 0;
        this.laid = text.length;
        this.room = -1;
        this.starts = [0];
        this.ends = [text.length];
        return this;
    }

    /**
     * The lines of `text`: broken at CR LF, CR or LF, and -- when it wraps -- where the next
     * character would take the line past `room`, at the last space before that (the space
     * staying on the line it ends) or, in a word wider than the line, at that character.
     *
     * @param {string} text @param {number} room  Zero without wrapping.
     * @param {((character: string) => number) | null} advance
     * @returns {this}
     */
    layOut(text, room, advance){
        let start = 0;
        if (this.starts.length > 0 && room === this.room)
        {
            const same = text === this.text;
            if (same && this.laid === text.length)
            {
                return this;
            }
            if (this.laid > 0 && (same || text.startsWith(this.text)))
            {
                start = this.paragraph;
                this.tail = same ? this.tail : this.tail + text.slice(this.text.length);
            }
        }
        if (start === 0)
        {
            this.tail = text;
            this.tailAt = 0;
        }
        // Written over in place, the storage kept: a game's console is broken anew at every line
        // once its first ones are cut off.
        const { starts, ends } = this;
        let count = start === 0 ? 0 : starts.length;
        while (count > 0 && starts[count - 1] >= start)
        {
            count--;
        }
        this.#count = count;
        this.text = text;
        this.room = room;
        const { tail, tailAt } = this;
        for (let at = start; at <= text.length; at++)
        {
            if (at < text.length && !breaks(tail[at - tailAt]))
            {
                continue;
            }
            if (advance && room > 0)
            {
                start = this.#wrapped(start, at, room, advance);
            }
            this.#add(start, at);
            if (tail[at - tailAt] === '\r' && tail[at - tailAt + 1] === '\n')
            {
                at++;
            }
            start = at + 1;
        }
        starts.length = ends.length = this.#count;
        this.laid = text.length;
        this.paragraph = this.#lastParagraph();
        if (tail.length > 2 * TAIL)
        {
            this.tailAt = Math.min(this.paragraph, text.length - TAIL);
            this.tail = tail.slice(this.tailAt - tailAt);
        }
        return this;
    }

    /** Lines laid so far, while they are. */
    #count = 0;

    /** @param {number} start @param {number} end */
    #add(start, end){
        this.starts[this.#count] = start;
        this.ends[this.#count++] = end;
    }

    /** Where the paragraph of the last character begins, the break that ends it a part of it:
     * a CR at the end may be the first half of one. */
    #lastParagraph(){
        const { tail } = this;
        let at = tail.length - 1;
        if (at < 0)
        {
            return 0;
        }
        at -= tail[at] === '\n' && tail[at - 1] === '\r' ? 2 : breaks(tail[at]) ? 1 : 0;
        while (at >= 0 && !breaks(tail[at]))
        {
            at--;
        }
        return this.tailAt + at + 1;
    }

    /**
     * The lines of [start, at) but the last, which `start` answers the beginning of.
     *
     * @param {number} start @param {number} at @param {number} room
     * @param {(character: string) => number} advance
     */
    #wrapped(start, at, room, advance){
        const { tail, tailAt } = this;
        while (start < at)
        {
            let width = 0;
            let end = start;
            let space = start;
            while (end < at)
            {
                const character = tail[end - tailAt];
                if (character === ' ')
                {
                    space = end;
                }
                width += advance(character);
                if (width > room)
                {
                    break;
                }
                end++;
            }
            if (end === at)
            {
                break;
            }
            const cut = space === start ? Math.max(end, start + 1) : space + 1;
            this.#add(start, cut);
            start = cut;
        }
        return start;
    }
}

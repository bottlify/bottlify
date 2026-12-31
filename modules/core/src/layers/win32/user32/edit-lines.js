/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A multi-line edit's text as lines, kept from one look to the next: a console appends a line at a
 * time and asks after each where its text ends, and the whole text broken again at every append
 * held the thread 19 ms in a game's load, longer with each line. What stands before the paragraph
 * a change begins in is kept.
 */

/** Whether `character` ends a paragraph. @param {string} character */
const breaks = character=>character === '\r' || character === '\n';

/**
 * Lines by the index of their first character and of the one past their last. By numbers: a
 * line's text cut out of the whole keeps every text it was ever cut from.
 */
export class EditLines {
    constructor(){
        this.text = '';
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
        return this.text.slice(this.starts[index], this.ends[index]);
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
        this.text = text;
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
            if (text === this.text)
            {
                return this;
            }
            if (this.text.length > 0 && text.startsWith(this.text))
            {
                start = this.#lastParagraph();
            }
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
        for (let at = start; at <= text.length; at++)
        {
            if (at < text.length && !breaks(text[at]))
            {
                continue;
            }
            if (advance && room > 0)
            {
                start = this.#wrapped(start, at, room, advance);
            }
            this.#add(start, at);
            if (text[at] === '\r' && text[at + 1] === '\n')
            {
                at++;
            }
            start = at + 1;
        }
        starts.length = ends.length = this.#count;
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
        const { text } = this;
        let at = text.length - 1;
        at -= text[at] === '\n' && text[at - 1] === '\r' ? 2 : breaks(text[at]) ? 1 : 0;
        while (at >= 0 && !breaks(text[at]))
        {
            at--;
        }
        return at + 1;
    }

    /**
     * The lines of [start, at) but the last, which `start` answers the beginning of.
     *
     * @param {number} start @param {number} at @param {number} room
     * @param {(character: string) => number} advance
     */
    #wrapped(start, at, room, advance){
        const { text } = this;
        while (start < at)
        {
            let width = 0;
            let end = start;
            let space = start;
            while (end < at)
            {
                if (text[end] === ' ')
                {
                    space = end;
                }
                width += advance(text[end]);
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

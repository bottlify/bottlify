/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The formats of a rich edit's text: one for the control, and what stretches of characters and
 * whole paragraphs have instead. They follow the text through every change the edit makes of it
 * (`replaceText` in user32/controls.js), and an undo takes them back with it.
 *
 * A paragraph's format is that of the characters it is made of, its end with them. A run of null
 * has the control's own, so that a new font for the control is theirs as well.
 */

import { between, changed, replaced, valueAt, wholeRun } from './runs.js';
import { linksIn, wordEnd, wordStart } from './links.js';
import {
    agreed, CFM, changedCharacters, changedParagraph, CHAR_FORMAT, PARA_FORMAT,
} from './format-structures.js';

/**
 * @typedef {import('./format-structures.js').Format} Format
 * @typedef {{ mask: number, said: Format }} Change
 * @typedef {{ characters: import('./runs.js').Runs<Format | null>,
 *     paragraphs: import('./runs.js').Runs<Format | null>,
 *     objects: import('./runs.js').Runs<object | null> }} Kept
 */

/** With nothing said of any character. An object (`objects.js`) is at one, a space to who reads
 * the text, and follows it as a format does. @type {Kept} */
const PLAIN = { characters: wholeRun(null), paragraphs: wholeRun(null), objects: wholeRun(null) };

/** Where the paragraph of a place starts. @param {string} text @param {number} at */
const paragraphStart = (text, at)=>(at === 0 ? 0 : text.lastIndexOf('\n', at - 1) + 1);
/** Past the end of the paragraph of a place. @param {string} text @param {number} at */
const paragraphEnd = (text, at)=>{
    const end = text.indexOf('\n', at);
    return end < 0 ? Infinity : end + 1;
};

/** A format made a link's, or no link's. @param {boolean} on */
const linked = on=>(/** @type {Format} */ was)=>changedCharacters(was,
    { mask: CFM.LINK, said: { dwEffects: on ? CFM.LINK : 0 } });

export class TextFormats {
    /** @param {Format} character @param {Format} paragraph  the control's own */
    constructor(character, paragraph){
        this.character = character;
        this.paragraph = paragraph;
        /** @type {Kept} */
        this.kept = PLAIN;
        /** What is typed next has, where it was set on no text; forgotten as the caret moves. */
        /** @type {{ at: number, format: Format } | null} */
        this.typing = null;
        this.detecting = false;
    }

    /** What an undo puts back. */
    remember(){
        return this.kept;
    }

    /** @param {Kept} kept */
    restore(kept){
        this.kept = kept;
        this.typing = null;
    }

    /** The control was given a whole new text. @param {string} text */
    filled(text){
        this.restore(PLAIN);
        this.detect(text, 0, text.length);
    }

    /**
     * The characters from one place to another gave way to others.
     *
     * @param {string} before @param {string} after  the whole text
     * @param {number} from @param {number} to  in the text before
     */
    replaced(before, after, from, to){
        const length = after.length - before.length + to - from;
        // With nothing left of it the control's paragraph is as at first.
        const { characters, paragraphs, objects } = this.kept;
        this.kept = {
            characters: replaced(characters, from, to, length, this.typed(before, from, to)),
            paragraphs: after === '' ? PLAIN.paragraphs
                : replaced(paragraphs, from, to, length, valueAt(paragraphs, to)),
            objects: replaced(objects, from, to, length, null),
        };
        this.typing = null;
        this.detect(after, wordStart(after, from), wordEnd(after, from + length));
    }

    /**
     * The format of what takes the place of a selection: that of its first character; with none
     * selected what was set for it, or that of the character before it in its paragraph.
     *
     * @param {string} text @param {number} from @param {number} to
     */
    typed(text, from, to){
        if (from === to && this.typing?.at === from)
        {
            return this.typing.format;
        }
        const at = from === to && from > paragraphStart(text, from) ? from - 1 : from;
        return valueAt(this.kept.characters, at);
    }

    /** An object stands at a character. @param {number} at @param {object} object */
    place(at, object){
        this.kept = { ...this.kept, objects: changed(this.kept.objects, at, at + 1, ()=>object) };
    }

    /** The objects and where each stands, in the text's order. @param {Kept} [kept] */
    placedObjects(kept = this.kept){
        /** @type {{ at: number, object: object }[]} */
        const placed = [];
        let at = 0;
        for (const { length, value } of kept.objects)
        {
            if (value !== null)
            {
                placed.push({ at, object: value });
            }
            at += length;
        }
        return placed;
    }

    /** The objects of the text, or of one an undo goes back to. @param {Kept | null} [kept] */
    objects(kept = this.kept){
        return kept === null ? [] : this.placedObjects(kept).map(one=>one.object);
    }

    /** @param {Change} change  for the control's own character format */
    changeOwnCharacter(change){
        this.character = changedCharacters(this.character, change);
    }

    /** @param {Change} change  for the control's own paragraph format */
    changeOwnParagraph(change){
        this.paragraph = changedParagraph(this.paragraph, change);
    }

    /** The selection is now another. @param {number} from @param {number} to */
    selected(from, to){
        if (from !== to || this.typing?.at !== from)
        {
            this.typing = null;
        }
    }

    /** @param {string} text @param {number} from @param {number} to */
    detect(text, from, to){
        if (!this.detecting || from === to)
        {
            return;
        }
        this.characters(from, to, linked(false));
        for (const link of linksIn(text, from, to))
        {
            this.characters(link.from, link.to, linked(true));
        }
    }

    /**
     * Characters given a format made of each they had; one it leaves as it was stays the run's.
     *
     * @param {number} from @param {number} to @param {(was: Format) => Format} make
     */
    characters(from, to, make){
        this.kept = { ...this.kept, characters: changed(this.kept.characters, from, to, format=>{
            const was = format ?? this.character;
            const made = make(was);
            return Object.keys(made).every(name=>made[name] === was[name]) ? format : made;
        }) };
    }

    /**
     * The next typing given a format.
     *
     * @param {string} text @param {number} at @param {(was: Format) => Format} make
     */
    nextTyped(text, at, make){
        this.typing = { at, format: make(this.typed(text, at, at) ?? this.character) };
    }

    /**
     * The paragraphs a selection touches given a format.
     *
     * @param {string} text @param {number} from @param {number} to @param {Change} change
     */
    paragraphsOf(text, from, to, change){
        const [start, end] = this.touched(text, from, to);
        this.kept = { ...this.kept, paragraphs: changed(this.kept.paragraphs, start, end,
            format=>changedParagraph(format ?? this.paragraph, change)) };
    }

    /**
     * From where to where the paragraphs of a selection reach.
     *
     * @param {string} text @param {number} from @param {number} to @returns {[number, number]}
     */
    touched(text, from, to){
        return [paragraphStart(text, from), paragraphEnd(text, Math.max(from, to - 1))];
    }

    /**
     * What a selection's characters have: the last one's format, and the mask of what all of
     * them agree on. The documentation says the first one's; Windows answers the last's
     * (Wine's editor tests, test_EM_SETCHARFORMAT).
     *
     * @param {string} text @param {number} from @param {number} to
     */
    charactersIn(text, from, to){
        const formats = (from === to ? [this.typed(text, from, to)]
            : between(this.kept.characters, from, to).map(run=>run.value))
            .map(format=>format ?? this.character);
        return { format: formats[formats.length - 1], mask: agreed(CHAR_FORMAT, formats) };
    }

    /**
     * What the paragraphs a selection touches have: the first one's format, and the mask.
     *
     * @param {string} text @param {number} from @param {number} to
     */
    paragraphsIn(text, from, to){
        const formats = between(this.kept.paragraphs, ...this.touched(text, from, to))
            .map(run=>run.value ?? this.paragraph);
        return { format: formats[0], mask: agreed(PARA_FORMAT, formats) };
    }
}

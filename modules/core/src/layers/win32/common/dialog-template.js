/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A dialog template (DLGTEMPLATE) as a resource compiler lays it out, for the engine's dialogs. */

const DS_SETFONT = 0x0040;
const WS_CHILD = 0x40000000;
/** What stands before a class given by its atom. */
const ORDINAL = 0xffff;

/** The system classes a template names by atom. */
export const TEMPLATE_CLASS = Object.freeze({ button: 0x80, edit: 0x81, static: 0x82,
    listBox: 0x83, scrollBar: 0x84, comboBox: 0x85 });

/**
 * @typedef {Object} TemplateItem
 * @property {number} id
 * @property {number | string} type  A class by its atom or its name.
 * @property {string} [text]
 * @property {number} style
 * @property {number} [exStyle]
 * @property {number[]} [box]  x, y, width and height in dialog units; none where the
 *     procedure places the item.
 */

/**
 * @param {{ style: number, exStyle?: number, title: string, box?: number[],
 *     font: { points: number, face: string }, items: TemplateItem[] }} dialog
 * @returns {Uint8Array}
 */
export function dialogTemplate(dialog){
    /** @type {number[]} */
    const words = [];
    const twoWords = (/** @type {number} */ value)=>words.push(value & 0xffff, value >>> 16);
    const text = (/** @type {string} */ value)=>{
        for (let index = 0; index < value.length; index++)
        {
            words.push(value.charCodeAt(index));
        }
        words.push(0);
    };
    const box = (/** @type {number[]} */ at = [0, 0, 0, 0])=>words.push(
        ...at.map(value=>value & 0xffff));
    twoWords(dialog.style | DS_SETFONT);
    twoWords(dialog.exStyle ?? 0);
    words.push(dialog.items.length);
    box(dialog.box);
    // No menu, the dialog class.
    words.push(0, 0);
    text(dialog.title);
    words.push(dialog.font.points);
    text(dialog.font.face);
    for (const item of dialog.items)
    {
        if (words.length % 2 !== 0)
        {
            words.push(0);
        }
        twoWords(item.style | WS_CHILD);
        twoWords(item.exStyle ?? 0);
        box(item.box);
        words.push(item.id);
        if (typeof item.type === 'number')
        {
            words.push(ORDINAL, item.type);
        }
        else
        {
            text(item.type);
        }
        text(item.text ?? '');
        words.push(0);
    }
    return Uint8Array.from(words.flatMap(word=>[word & 0xff, word >>> 8]));
}

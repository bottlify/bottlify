/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every message of a common control that points at a structure, sent at both widths with the
 * structure it is declared to take: what the control touches of it is a field of the
 * declaration, whole or by its dwords, and nothing past its end. A message left out of the
 * table is found by `tools/checks/check-control-structs.mjs`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fieldsOf } from '../../../system/layout.js';
import { wideControl } from './wide.fixture.js';
import { COMBOBOXEX_STRUCTURES, createComboBoxExProcedure } from './comboex.js';
import { DATETIME_STRUCTURES, createDateTimePickProcedure } from './datetime.js';
import { HEADER_STRUCTURES, createHeaderProcedure } from './header.js';
import { LISTVIEW_STRUCTURES, createListViewProcedure } from './listview.js';
import { MONTHCAL_STRUCTURES, createMonthCalProcedure } from './monthcal.js';
import { REBAR_STRUCTURES, createRebarProcedure } from './rebar.js';
import { STATUSBAR_STRUCTURES, createStatusBarProcedure } from './statusbar.js';
import { TAB_STRUCTURES, createTabProcedure } from './tab.js';
import {
    TB_ADDBUTTONSA, TB_ADDBUTTONSW, TB_GETRECT, TOOLBAR_STRUCTURES, createToolbarProcedure,
} from './toolbar.js';
import { TOOLTIPS_STRUCTURES, createTooltipProcedure } from './tooltips.js';
import { TREEVIEW_STRUCTURES, createTreeViewProcedure } from './treeview.js';

/**
 * Each control's messages with a structure, its procedure, and the messages sent with a wParam
 * of 1, not 0: a count of structures, or the command an item was given.
 *
 * @type {[string, Map<number, import('../../../system/layout.js').Layout>, any, number[]?][]}
 */
const CONTROLS = [
    ['ComboBoxEx32', COMBOBOXEX_STRUCTURES, createComboBoxExProcedure],
    ['ReBarWindow32', REBAR_STRUCTURES, createRebarProcedure],
    ['msctls_statusbar32', STATUSBAR_STRUCTURES, createStatusBarProcedure],
    ['SysHeader32', HEADER_STRUCTURES, createHeaderProcedure],
    ['SysListView32', LISTVIEW_STRUCTURES, createListViewProcedure],
    ['SysTabControl32', TAB_STRUCTURES, createTabProcedure],
    ['SysDateTimePick32', DATETIME_STRUCTURES, createDateTimePickProcedure],
    ['SysMonthCal32', MONTHCAL_STRUCTURES, createMonthCalProcedure],
    ['ToolbarWindow32', TOOLBAR_STRUCTURES, createToolbarProcedure,
        [TB_ADDBUTTONSA, TB_ADDBUTTONSW, TB_GETRECT]],
    ['tooltips_class32', TOOLTIPS_STRUCTURES, createTooltipProcedure],
    ['SysTreeView32', TREEVIEW_STRUCTURES, createTreeViewProcedure],
];

/** Where the structure lies - past 4 GiB in a 64-bit process - and an empty string. */
const PLACE = { 4: 0x2000_0000, 8: 0x3_2000_0000 };
const EMPTY = 0x2100_0000;
/** How far from the structure's start a touch is looked for. */
const PAST = 0x1000;

/**
 * Every named field of a table at its place, those of the structures in it in their stead.
 *
 * @param {any} layout @param {4 | 8} width @param {number} [base]
 * @returns {{ name: string, kind: string, offset: number, size: number }[]}
 */
const places = (layout, width, base = 0)=>fieldsOf(layout.at(width)).flatMap(field=>
    Array.from({ length: field.count }, (_, index)=>base + field.offset + index * field.size)
        .flatMap(offset=>(field.of ? places(field.of, width, offset)
            : [{ name: field.name, kind: field.kind, offset, size: field.size }])));

/**
 * What a field is given: every bit of a mask, no text at a pointer, no subitem, for an item is
 * inserted without one, a size its control takes, and one else.
 */
const planted = (/** @type {{ name: string, kind: string, size: number }} */ { name, kind, size },
    /** @type {import('../../../system/layout.js').Table} */ table)=>
    Array.from({ length: size }, (_, at)=>(/^(dwM|m)ask$/.test(name) ? 0xff
        : name === 'cbSize' ? (at === 0 ? table.lpReserved ?? table.SIZE : 0)
            : ['ptr', 'iptr'].includes(kind) ? Math.floor(EMPTY / 2 ** (8 * at)) & 0xff
                : at === 0 && name !== 'iSubItem' ? 1 : 0));

/**
 * Whether [offset, offset + size) is one field after another, each whole: a rectangle is written
 * in one store.
 *
 * @param {{ offset: number, size: number }[]} fields @param {number} offset @param {number} size
 */
const runOfFields = (fields, offset, size)=>{
    let at = offset;
    while (at < offset + size)
    {
        const field = fields.find(one=>one.offset === at);
        if (!field)
        {
            return false;
        }
        at += field.size;
    }
    return at === offset + size;
};

for (const width of /** @type {(4 | 8)[]} */ ([4, 8]))
{
    for (const [name, structures, build, ones = []] of CONTROLS)
    {
        test(`${name}'s messages touch the structures they are declared to take, ${width * 8}-bit`,
            async()=>{
                const AT = PLACE[width];
                /** @type {{ offset: number, size: number }[]} */
                const touched = [];
                const control = wideControl(build, undefined, {}, { width,
                    touched: (address, size)=>{
                        if (address >= AT - 8 && address < AT + PAST)
                        {
                            touched.push({ offset: address - AT, size });
                        }
                    } });
                /** @type {any} */ (control.record).controlsVersion = 6;
                // In the table's order: what is inserted first is there to be asked of.
                for (const [message, layout] of structures)
                {
                    touched.length = 0;
                    const fields = places(layout, width);
                    fields.forEach(field=>control.plant(AT + field.offset,
                        planted(field, layout.at(width))));
                    await control.send(message, ones.includes(message) ? 1 : 0, AT);
                    assert.notEqual(touched.length, 0, `message 0x${message.toString(16)} read`);
                    /** @param {number} offset */
                    const at = offset=>touched.some(one=>one.offset === offset);
                    // A field from its start, or a run of whole ones; a wide one by its dwords,
                    // both of them - but of a handle the low one alone may be read.
                    const stray = touched.filter(({ offset, size })=>
                        !runOfFields(fields, offset, size) && !fields.some(field=>
                            (field.offset === offset && field.size >= size
                            && (field.size !== 8 || size === 8 || field.kind === 'handle'
                                || at(offset + 4)))
                        || (field.size === 8 && field.offset + 4 === offset && size === 4
                            && at(field.offset))));
                    assert.deepEqual(stray, [], `message 0x${message.toString(16)}`);
                }
            });
    }
}

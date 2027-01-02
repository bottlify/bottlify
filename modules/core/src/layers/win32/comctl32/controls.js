/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The common controls, as built-in classes.
 *
 * comctl32's controls are window procedures on this side exactly as user32's
 * are: a window of one of these classes has a procedure address, paints in the
 * system colours and tells its parent what happened. The difference is only
 * where they are registered -- user32's seven are a fixed table, these arrive
 * through the window manager's registration hook, because the library that
 * owns them is not the one that owns windows.
 *
 * Each is built from the same host and the same drawing helpers the system
 * classes use, so a progress bar and a button agree on what a sunken edge and
 * the highlight colour are.
 */

import { once } from '../../../system/once.js';
import { PROGRESS_CLASS, PROGRESS_ATOM, createProgressProcedure } from './progress.js';
import { TREEVIEW_CLASS, TREEVIEW_ATOM, createTreeViewProcedure } from './treeview.js';
import { TAB_CLASS, TAB_ATOM, createTabProcedure } from './tab.js';
import { TOOLBAR_CLASS, TOOLBAR_ATOM, createToolbarProcedure } from './toolbar.js';
import { STATUSBAR_CLASS, STATUSBAR_ATOM, createStatusBarProcedure } from './statusbar.js';
import { TRACKBAR_CLASS, TRACKBAR_ATOM, createTrackbarProcedure } from './trackbar.js';
import { UPDOWN_CLASS, UPDOWN_ATOM, createUpDownProcedure } from './updown.js';
import { TOOLTIPS_CLASS, TOOLTIPS_ATOM, createTooltipProcedure } from './tooltips.js';
import { HEADER_CLASS, HEADER_ATOM, createHeaderProcedure } from './header.js';
import { LISTVIEW_CLASS, LISTVIEW_ATOM, createListViewProcedure } from './listview.js';
import { REBAR_CLASS, REBAR_ATOM, createRebarProcedure } from './rebar.js';
import { PAGER_CLASS, PAGER_ATOM, createPagerProcedure } from './pager.js';
import { MONTHCAL_CLASS, MONTHCAL_ATOM, createMonthCalProcedure } from './monthcal.js';
import { COMBOBOXEX_CLASS, COMBOBOXEX_ATOM, createComboBoxExProcedure } from './comboex.js';
import { DATETIMEPICK_CLASS, DATETIMEPICK_ATOM, createDateTimePickProcedure } from './datetime.js';

/** A class with this style is told a double click; one without hears a second press. */
const CS_DBLCLKS = 0x0008;

/** The face colour's brush, as a class's background names it: the index plus one. */
const FACE_BACKGROUND = 15 + 1;

/**
 * A window procedure made at its first message: a program has windows of a few of the classes,
 * and each is a file of code of its own.
 *
 * @param {() => (record: any, message: any, thread?: unknown) => any} make
 */
const atFirst = make=>{
    const made = once(make);
    return (/** @type {any} */ record, /** @type {any} */ message, /** @type {unknown} */ thread)=>
        made()(record, message, thread);
};

/**
 * The classes, in the order a program is likeliest to meet them.
 *
 * @param {import('../user32/controls.js').ControlHost} host
 * @param {any} toolkit  The drawing helpers the system classes share.
 * @param {import('./toolbar.js').ToolbarImages} [images]  The image lists a tab, a
 *     toolbar and a rebar's bands draw from.
 * @param {{ loadBitmap?: (instance: number, id: number) => number,
 *     subclassing?: import('./updown.js').Subclassing,
 *     loadString?: (instance: number, id: number) => string | null,
 *     setBkMode?: (hdc: number, mode: number) => number }
 *     & import('./monthcal.js').CalendarSources} [resources]
 *     A module's bitmap resources, which a toolbar takes its images from,
 *     comctl32's subclassing, which an up-down control hooks its buddy with
 *     and a tree view a label's edit,
 *     gdi32's SetBkMode, which a list view paints its items under, and the
 *     local clock and the user's locale a month calendar and a date and time
 *     picker read.
 * @returns {{ name: string, procedure: any, atom: number, style?: number,
 *     windowExtra?: number, background?: number }[]}
 */
export function createCommonControls(host, toolkit, images, resources){
    return [
        {
            name: PROGRESS_CLASS,
            atom: PROGRESS_ATOM,
            procedure: atFirst(()=>createProgressProcedure(host, toolkit)),
        },
        {
            name: TREEVIEW_CLASS,
            atom: TREEVIEW_ATOM,
            procedure: atFirst(()=>createTreeViewProcedure(host, toolkit, resources?.subclassing)),
            style: CS_DBLCLKS,
        },
        {
            name: TAB_CLASS,
            atom: TAB_ATOM,
            procedure: atFirst(()=>createTabProcedure(host, toolkit, images)),
        },
        {
            name: TOOLBAR_CLASS,
            atom: TOOLBAR_ATOM,
            procedure: atFirst(()=>createToolbarProcedure(host, toolkit, images, resources)),
            background: FACE_BACKGROUND,
        },
        {
            name: STATUSBAR_CLASS,
            atom: STATUSBAR_ATOM,
            procedure: atFirst(()=>createStatusBarProcedure(host, toolkit)),
            style: CS_DBLCLKS,
            background: FACE_BACKGROUND,
        },
        {
            name: TRACKBAR_CLASS,
            atom: TRACKBAR_ATOM,
            procedure: atFirst(()=>createTrackbarProcedure(host, toolkit)),
        },
        {
            name: UPDOWN_CLASS,
            atom: UPDOWN_ATOM,
            procedure: atFirst(()=>createUpDownProcedure(host, toolkit, resources?.subclassing)),
        },
        {
            name: TOOLTIPS_CLASS,
            atom: TOOLTIPS_ATOM,
            procedure: atFirst(()=>createTooltipProcedure(host, toolkit, resources)),
        },
        {
            name: HEADER_CLASS,
            atom: HEADER_ATOM,
            procedure: atFirst(()=>createHeaderProcedure(host, toolkit)),
        },
        {
            name: LISTVIEW_CLASS,
            atom: LISTVIEW_ATOM,
            procedure: atFirst(()=>createListViewProcedure(host, toolkit, resources?.setBkMode)),
            style: CS_DBLCLKS,
        },
        {
            name: REBAR_CLASS,
            atom: REBAR_ATOM,
            procedure: atFirst(()=>createRebarProcedure(host, toolkit, images)),
        },
        {
            name: PAGER_CLASS,
            atom: PAGER_ATOM,
            procedure: atFirst(()=>createPagerProcedure(host, toolkit)),
        },
        {
            name: MONTHCAL_CLASS,
            atom: MONTHCAL_ATOM,
            procedure: atFirst(()=>createMonthCalProcedure(host, toolkit, resources)),
        },
        {
            name: DATETIMEPICK_CLASS,
            atom: DATETIMEPICK_ATOM,
            procedure: atFirst(()=>createDateTimePickProcedure(host, toolkit, resources)),
        },
        {
            name: COMBOBOXEX_CLASS,
            atom: COMBOBOXEX_ATOM,
            procedure: atFirst(
                ()=>createComboBoxExProcedure(host, toolkit, images, resources?.subclassing)),
        },
    ];
}

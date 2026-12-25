/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * comctl32's window classes as every process knows them: user32 finds them by name before
 * the library is loaded, and their procedures (`controls.js`) come with its code.
 */

/** The face colour's brush, as a class's background names it: the index plus one. */
const FACE_BACKGROUND = 15 + 1;
/** A class with this style is told a double click; one without hears a second press. */
const CS_DBLCLKS = 0x0008;

/** @type {readonly { name: string, atom: number, style?: number,
 *     background?: number }[]} */
export const COMMON_CONTROL_CLASSES = Object.freeze([
    { name: 'msctls_progress32', atom: 0x8010 },
    { name: 'SysTreeView32', atom: 0x8011, style: CS_DBLCLKS },
    { name: 'SysTabControl32', atom: 0x8012 },
    { name: 'ToolbarWindow32', atom: 0x8014, background: FACE_BACKGROUND },
    { name: 'msctls_statusbar32', atom: 0x8016, style: CS_DBLCLKS,
        background: FACE_BACKGROUND },
    { name: 'msctls_trackbar32', atom: 0x8015 },
    { name: 'msctls_updown32', atom: 0x8017 },
    { name: 'tooltips_class32', atom: 0x8018 },
    { name: 'SysHeader32', atom: 0x8019 },
    { name: 'SysListView32', atom: 0x801a, style: CS_DBLCLKS },
    { name: 'ReBarWindow32', atom: 0x801b },
    { name: 'SysPager', atom: 0x801c },
    { name: 'SysMonthCal32', atom: 0x801d },
    { name: 'SysDateTimePick32', atom: 0x801f },
    { name: 'ComboBoxEx32', atom: 0x801e },
]);

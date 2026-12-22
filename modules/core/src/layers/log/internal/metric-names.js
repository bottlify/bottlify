/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the published numbers are called, for who writes them (`metrics.js`) and who reads
 * them (`reader.js`): a thread that only reads loads nothing of the writing.
 */

/** What a figure says when nothing measured it: never a zero. */
export const NOT_MEASURED = 'not measured';

/**
 * The zones that are kinds of the run's accounts: the account, by the name the
 * cpu layer publishes it under, and the kind. Every other zone is held outside
 * them, each layer's pools in its `held` table.
 */
export const ACCOUNTED_ZONES = Object.freeze({ guest: ['machine', 'guest'],
    translation: ['tab', 'translation'] });

/** The table a layer's pools of `zone` lie in. @param {string} zone */
export const heldTable = zone=>`held.${zone}`;

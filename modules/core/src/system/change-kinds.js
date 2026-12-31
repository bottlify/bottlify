/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How many kinds of file a volume tells its changes by, a word each
 * (`filesystem/internal/change-words.js`), and one more word, raised as names change.
 */

export const CHANGE_KINDS = 256;
export const CHANGE_WORDS = CHANGE_KINDS + 1;

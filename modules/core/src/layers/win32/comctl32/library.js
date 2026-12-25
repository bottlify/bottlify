/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a process brings of comctl32, all at once: its functions, its controls and its image
 * lists are made together, and one import of them all is one round of files.
 */

export { COMCTL32_ORDINALS, commonControlsFaces } from './functions.js';
export { createCommonControls } from './controls.js';
export { createImageLists } from './imagelist.js';

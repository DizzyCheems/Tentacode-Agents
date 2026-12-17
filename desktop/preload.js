'use strict';

/**
 * The one thing the page is told about this computer: where a file that was dropped or picked
 * lives on disk. With it, an attached file or folder is a path the agent reads in place, not a copy.
 * Nothing else is exposed: the page still has no Node access.
 */
const { contextBridge, webUtils } = require('electron');

contextBridge.exposeInMainWorld('tentacodeDesktop', {
  pathForFile(file) {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },
});

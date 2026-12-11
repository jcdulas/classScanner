// Turns the files and folders chosen in the explorer of VS Code into the list of files of a
// Markdown export (spec §4.7): a file that was chosen is taken as it is, and a folder gives the
// source files that a scan of it would read.
//
// This module does not depend on the VS Code API, so it runs in unit tests.

import path from 'node:path';
import { DiscoveryOptions, discoverFiles } from '../scanner/fileDiscovery';
import { comparablePath } from './pathComparison';

/** The files of an export from the explorer. */
export interface ExplorerFiles {
  /** Absolute path of the folder that contains every file: the paths of `files` are relative to it. */
  root: string;
  /** Paths relative to `root`, with `/`, sorted, each file once. */
  files: string[];
}

/**
 * Lists the files to export for the chosen files and folders, given by their absolute paths.
 * Folders are listed whole, whatever their depth, with the extensions and the exclusions of a
 * scan. Returns undefined when nothing has a common folder, such as files of two drives.
 */
export async function listExplorerFiles(chosenFiles: string[], chosenFolders: string[], discovery: DiscoveryOptions): Promise<ExplorerFiles | undefined> {
  // A file is placed by its folder, a folder by itself: a single folder is the root of its own export.
  const root = commonFolder([...chosenFiles.map((file) => path.dirname(file)), ...chosenFolders]);
  if (root === undefined) {
    return undefined;
  }
  const absolutePaths = [...chosenFiles];
  for (const folder of chosenFolders) {
    const found = await discoverFiles(folder, discovery);
    absolutePaths.push(...found.map((file) => file.absolutePath));
  }
  // A file can be chosen twice: by itself and through its folder.
  const pathByKey = new Map<string, string>();
  for (const absolutePath of absolutePaths) {
    pathByKey.set(comparablePath(absolutePath), absolutePath);
  }
  const files = Array.from(pathByKey.values(), (absolutePath) => path.relative(root, absolutePath).split(path.sep).join('/'));
  return { root, files: files.sort() };
}

/** The deepest folder that contains every given folder, or undefined when there is none. */
export function commonFolder(folders: string[]): string | undefined {
  if (folders.length === 0) {
    return undefined;
  }
  let common = path.resolve(folders[0]);
  for (const folder of folders.slice(1)) {
    // Goes up from the common folder until the next folder is inside it.
    while (!isInside(path.resolve(folder), common)) {
      const parent = path.dirname(common);
      if (parent === common) {
        return undefined;
      }
      common = parent;
    }
  }
  return common;
}

/** True when `folder` is `parent` or one of the folders under it. */
function isInside(folder: string, parent: string): boolean {
  // `path.relative` compares as the system does: on Windows it ignores the case.
  const relative = path.relative(parent, folder);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

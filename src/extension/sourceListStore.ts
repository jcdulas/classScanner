// Keeps the lists of files of the Markdown exports of sources, so that an export can be made
// again later with the same files (spec §4.7, §6).
//
// Like the arrangement of the diagram (stateStore.ts), the lists of a scanned folder are in
// one JSON file of the personal directory of the user, ~/.classscanner.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { comparablePath } from './pathComparison';
import { personalDirectory, personalFileStem } from './stateStore';

/** The files of one export. A list is known by the Markdown file it was exported to. */
export interface SavedSourceList {
  /** Absolute path of the first Markdown file of the export. */
  targetPath: string;
  /** Date and time of the export, in ISO 8601. */
  savedAt: string;
  /** Absolute path of the folder that `files` are relative to (`Graph.root` at the time of the export). */
  root: string;
  /** Paths relative to `root`, with `/`. */
  files: string[];
}

interface SavedSourceListsFile {
  version: 1;
  lists: SavedSourceList[];
}

export class SourceListStore {
  private readonly filePath: string;

  constructor(scannedFolder: string, userHome = homedir()) {
    this.filePath = path.join(personalDirectory(userHome), `${personalFileStem(scannedFolder)}.exports.json`);
  }

  /** The saved lists, the most recent first. Empty when nothing was saved or when the file cannot be read. */
  async read(): Promise<SavedSourceList[]> {
    try {
      const content = JSON.parse(await readFile(this.filePath, 'utf8')) as SavedSourceListsFile;
      return content.version === 1 ? content.lists : [];
    } catch {
      return [];
    }
  }

  /** Saves a list as the most recent one. It replaces the list that was exported to the same Markdown file. */
  async save(list: SavedSourceList): Promise<void> {
    const target = comparablePath(list.targetPath);
    const otherLists = (await this.read()).filter((saved) => comparablePath(saved.targetPath) !== target);
    const file: SavedSourceListsFile = { version: 1, lists: [list, ...otherLists] };
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(file, null, 2), 'utf8');
  }
}

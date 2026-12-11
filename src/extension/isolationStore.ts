// Keeps the isolations that the user saved, so that one can be shown again later (spec §4.6, §6).
//
// Like the arrangement of the diagram (stateStore.ts), the isolations of a scanned folder are in
// one JSON file of the personal directory of the user, ~/.classscanner. Only the last ones are
// kept: the file would otherwise grow with every save, each with the positions of its classes.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { SavedIsolation } from '../shared/savedState';
import { personalDirectory, personalFileStem } from './stateStore';

/** Saving one more isolation drops the oldest one. */
export const MAX_SAVED_ISOLATIONS = 10;

interface SavedIsolationsFile {
  version: 1;
  isolations: SavedIsolation[];
}

export class IsolationStore {
  private readonly filePath: string;

  constructor(scannedFolder: string, userHome = homedir()) {
    this.filePath = path.join(personalDirectory(userHome), `${personalFileStem(scannedFolder)}.isolations.json`);
  }

  /** The saved isolations, the most recent first. Empty when nothing was saved or when the file cannot be read. */
  async read(): Promise<SavedIsolation[]> {
    try {
      const content = JSON.parse(await readFile(this.filePath, 'utf8')) as SavedIsolationsFile;
      return content.version === 1 ? content.isolations : [];
    } catch {
      return [];
    }
  }

  /** Saves an isolation as the most recent one. It replaces the isolation saved under the same name. */
  async save(isolation: SavedIsolation): Promise<void> {
    const others = (await this.read()).filter((saved) => saved.name !== isolation.name);
    await this.write([isolation, ...others].slice(0, MAX_SAVED_ISOLATIONS));
  }

  /** Deletes the isolation saved under this name. */
  async remove(name: string): Promise<void> {
    await this.write((await this.read()).filter((saved) => saved.name !== name));
  }

  /**
   * Gives another name to a saved isolation, which keeps its place in the list. An isolation
   * that already has the new name is replaced, as when an isolation is saved under its name.
   */
  async rename(name: string, newName: string): Promise<void> {
    if (name === newName) {
      return;
    }
    const isolations = (await this.read()).filter((saved) => saved.name !== newName);
    await this.write(isolations.map((saved) => (saved.name === name ? { ...saved, name: newName } : saved)));
  }

  private async write(isolations: SavedIsolation[]): Promise<void> {
    const file: SavedIsolationsFile = { version: 1, isolations };
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(file, null, 2), 'utf8');
  }
}

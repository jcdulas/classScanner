// Finds the Markdown exports of sources that are on disk (spec §4.7), to generate them again:
// in folders, with all their subfolders, and from Markdown files that are parts of exports.
//
// This module does not depend on the VS Code API, so it runs in unit tests.

import { open } from 'node:fs/promises';
import path from 'node:path';
import { discoverFiles } from '../scanner/fileDiscovery';
import { groupBundleParts } from './bundleRegeneration';
import { comparablePath } from './pathComparison';
import { BUNDLE_MARKER } from './sourceBundleIndex';

/**
 * The folders that are never entered: they can hold a huge number of folders, and no export
 * is written there.
 */
const SKIPPED_FOLDERS = ['**/node_modules/**', '**/.git/**'];

/**
 * The exports to generate again, each as the absolute paths of its Markdown files in order:
 * every export found in `folders`, at any depth, and the exports that the Markdown `files` are
 * parts of, whichever part each one is. An export that is found twice comes once.
 */
export async function findExportsOnDisk(folders: string[], files: string[]): Promise<string[][]> {
  const exportsByFirstPart = new Map<string, string[]>();
  const addExportsOf = async (markdownPaths: string[], isWanted: (partPaths: string[]) => boolean) => {
    for (const partPaths of await groupExports(markdownPaths)) {
      if (isWanted(partPaths)) {
        exportsByFirstPart.set(comparablePath(partPaths[0]), partPaths);
      }
    }
  };
  for (const folder of folders) {
    await addExportsOf(await listMarkdownFiles(folder, -1), () => true);
  }
  for (const file of files) {
    // The other parts of the export of a file are beside it.
    const wanted = comparablePath(file);
    await addExportsOf(await listMarkdownFiles(path.dirname(file), 0), (partPaths) => partPaths.some((partPath) => comparablePath(partPath) === wanted));
  }
  return Array.from(exportsByFirstPart.values()).sort((first, second) => first[0].localeCompare(second[0]));
}

/** The Markdown files of a folder: `maxDepth` 0 for the folder alone, -1 with all its subfolders. */
async function listMarkdownFiles(folder: string, maxDepth: number): Promise<string[]> {
  // The walk of a scan: one call per folder, and excluded folders are not entered.
  const found = await discoverFiles(folder, { maxDepth, extensions: ['.md'], exclude: SKIPPED_FOLDERS });
  return found.map((file) => file.absolutePath);
}

/** Groups Markdown files into exports, folder by folder. The files that are not parts of an export are left out. */
async function groupExports(markdownPaths: string[]): Promise<string[][]> {
  const bundleNamesByFolder = new Map<string, string[]>();
  for (const markdownPath of markdownPaths) {
    if (await startsWithMarker(markdownPath)) {
      const folder = path.dirname(markdownPath);
      bundleNamesByFolder.set(folder, [...(bundleNamesByFolder.get(folder) ?? []), path.basename(markdownPath)]);
    }
  }
  const exports: string[][] = [];
  for (const [folder, bundleNames] of bundleNamesByFolder) {
    for (const partNames of groupBundleParts(bundleNames).values()) {
      exports.push(partNames.map((name) => path.join(folder, name)));
    }
  }
  return exports;
}

/**
 * True when a file starts with the marker of an export. Only its first bytes are read: a
 * folder of documentation can hold many large Markdown files that are no exports.
 */
async function startsWithMarker(filePath: string): Promise<boolean> {
  const marker = Buffer.from(BUNDLE_MARKER, 'utf8');
  const file = await open(filePath, 'r');
  try {
    const start = Buffer.alloc(marker.length);
    const { bytesRead } = await file.read(start, 0, marker.length, 0);
    return bytesRead === marker.length && start.equals(marker);
  } finally {
    await file.close();
  }
}

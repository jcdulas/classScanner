// The exports of the source files of classes (spec §4.7): what is asked to the user, then the
// export itself. There are two formats: a .zip archive (sourceArchive.ts), and Markdown files
// for a language model (sourceBundle.ts), whose list of files is saved so that the same
// export can be made again later (sourceListStore.ts).

import path from 'node:path';
import * as vscode from 'vscode';
import { collectSourceFiles } from '../model/sourceFiles';
import { Graph } from '../shared/graphModel';
import { ArchiveLayout, writeSourceArchive } from './sourceArchive';
import { countOf } from './sourceBundleFile';
import { formatSize } from './sourceBundleIndex';
import { BundleResult, writeSourceBundle } from './sourceBundleWriter';
import { SavedSourceList, SourceListStore } from './sourceListStore';

/** What an export needs to know about the diagram it is made from. */
export interface SourceExportContext {
  graph: Graph;
  /** The folder of the diagram: saved lists are kept per scanned folder. */
  scannedFolder: string;
}

type SourceFormat = 'markdown' | ArchiveLayout;

interface FormatChoice extends vscode.QuickPickItem {
  format: SourceFormat;
}

const FORMAT_CHOICES: FormatChoice[] = [
  { label: '.zip archive, with the folder tree', description: 'inc/core/engine.h, src/core/engine.cpp', format: 'tree' },
  { label: '.zip archive, flat', description: 'every file at the root of the archive', format: 'flat' },
  { label: 'Markdown for an LLM', description: 'every file in full, in .md files of 250 KB at most', format: 'markdown' },
];

/** Asks for the format and for the place, then exports the source files of the classes. */
export async function exportSourcesOfClasses(context: SourceExportContext, nodeIds: string[]): Promise<void> {
  if (nodeIds.length === 0) {
    void vscode.window.showInformationMessage('classScanner: select the classes whose sources to export first.');
    return;
  }
  const choice = await vscode.window.showQuickPick(FORMAT_CHOICES, { title: 'Export the sources of the selected classes' });
  if (choice === undefined) {
    return;
  }
  if (choice.format === 'markdown') {
    const files = collectSourceFiles(context.graph, nodeIds);
    await exportBundle(context, context.graph.root, files, defaultTarget(context, 'sources.md'));
  } else {
    await exportArchive(context, nodeIds, choice.format);
  }
}

/** Lets the user choose one of the lists of files saved by earlier Markdown exports, and exports it again. */
export async function exportSavedSourceList(context: SourceExportContext): Promise<void> {
  const lists = await new SourceListStore(context.scannedFolder).read();
  if (lists.length === 0) {
    void vscode.window.showInformationMessage(
      'classScanner: no list of files is saved for this folder yet. Export the sources of selected classes as Markdown first.',
    );
    return;
  }
  const choices = lists.map((list) => ({
    label: path.basename(list.targetPath),
    description: `${countOf(list.files.length, 'file')}, exported on ${list.savedAt.slice(0, 10)}`,
    detail: list.targetPath,
    list,
  }));
  const choice = await vscode.window.showQuickPick(choices, { title: 'Export a saved list of source files again' });
  if (choice !== undefined) {
    await exportBundle(context, choice.list.root, choice.list.files, choice.list.targetPath);
  }
}

async function exportArchive(context: SourceExportContext, nodeIds: string[], layout: ArchiveLayout): Promise<void> {
  const target = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(defaultTarget(context, 'sources.zip')),
    filters: { 'Zip archive': ['zip'] },
  });
  if (target === undefined) {
    return;
  }
  const files = collectSourceFiles(context.graph, nodeIds);
  const fileCount = await writeSourceArchive(context.graph.root, files, layout, target.fsPath);
  void vscode.window.showInformationMessage(`classScanner: ${fileCount} source files saved to ${target.fsPath}`);
}

/**
 * Asks where to write the Markdown files, writes them, and saves the list of the files under
 * that place. `files` are relative to `root`.
 */
async function exportBundle(context: SourceExportContext, root: string, files: string[], suggestedTarget: string): Promise<void> {
  const target = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(suggestedTarget),
    filters: { Markdown: ['md'] },
    title: 'First Markdown file of the export',
  });
  if (target === undefined) {
    return;
  }
  const now = new Date().toISOString();
  const result = await writeSourceBundle({
    root,
    files,
    // The classes that the export lists come from the diagram, whose files must be the same ones.
    graph: root === context.graph.root ? context.graph : undefined,
    targetPath: target.fsPath,
    exportDate: now.slice(0, 10),
  });
  const list: SavedSourceList = { targetPath: target.fsPath, savedAt: now, root, files };
  await new SourceListStore(context.scannedFolder).save(list);
  void vscode.window.showInformationMessage(describeBundleResult(result));
}

function describeBundleResult(result: BundleResult): string {
  const partCount = result.partPaths.length;
  const where = partCount === 1 ? result.partPaths[0] : `${partCount} Markdown files, from ${result.partPaths[0]}`;
  // About one token for four characters, as for the schema (spec §4.7).
  const size = `${formatSize(result.byteCount)}, about ${Math.round(result.characterCount / 4)} tokens`;
  const sentences = [`classScanner: ${countOf(result.exportedFileCount, 'source file')} exported to ${where} (${size}).`];
  if (result.missingFiles.length > 0) {
    // A few names tell which files are concerned; a long list would not fit in a notification.
    const names = result.missingFiles.slice(0, 3).join(', ') + (result.missingFiles.length > 3 ? '…' : '');
    sentences.push(`Left out, because they do not exist any more: ${names}.`);
  }
  if (result.removedPartCount > 0) {
    sentences.push(`Deleted, because they were left by a longer export: ${countOf(result.removedPartCount, 'Markdown file')}.`);
  }
  sentences.push('"Export Diagram" can export this list of files again.');
  return sentences.join(' ');
}

function defaultTarget(context: SourceExportContext, suffix: string): string {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? path.dirname(context.scannedFolder);
  return path.join(folder, `${path.basename(context.scannedFolder)}-${suffix}`);
}

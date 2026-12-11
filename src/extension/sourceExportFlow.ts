// The exports of source files (spec §4.7): what is asked to the user, then the export itself.
// There are two of them, which the user interface offers apart:
//   - Markdown files for a language model (sourceBundle.ts). The user first sees the files with
//     the size of the export and can leave some out (sourceBundlePreview.ts), then chooses the
//     folder of the Markdown files. An export made from a diagram starts with what the diagram
//     knows about its classes: their schema and their interface with the rest of the code. The
//     list of the files is saved so that the same export can be made again later (sourceListStore.ts);
//   - a .zip archive (sourceArchive.ts).

import path from 'node:path';
import * as vscode from 'vscode';
import { collectSourceFiles } from '../model/sourceFiles';
import { Graph } from '../shared/graphModel';
import { ClassContext, ClassContextOptions } from '../shared/messages';
import { readSettings } from './configuration';
import { ArchiveLayout, writeSourceArchive } from './sourceArchive';
import { firstPartPath } from './sourceBundle';
import { countOf } from './sourceBundleFile';
import { BundleContext, BundleOrigin, classesOfFiles } from './sourceBundleIndex';
import { ContextChoiceMemory, chooseBundleContent } from './sourceBundlePreview';
import {
  BundleContentOptions,
  buildBundleParts,
  contextFitsInPart,
  describeBundleSize,
  measureBundleParts,
  portablePath,
  readBundleSources,
  writeBundleParts,
} from './sourceBundleWriter';
import { SavedSourceList, SourceListStore } from './sourceListStore';

/**
 * What gives the schema and the interface of classes: a diagram, or the scan that a diagram
 * was made from (regenerateFlow.ts).
 */
export interface ContextProvider {
  /** The folder that was scanned, and the depth of the scan: an export records them with its two texts. */
  scanFolder: string;
  scanDepth: number;
  /** Writes the two texts. Without `options`, the schema is written with the current options of the diagram. */
  describeClasses: (nodeIds: string[], options?: ClassContextOptions) => Promise<ClassContext>;
}

/** What an export needs to know about the diagram it is made from. */
export interface SourceExportContext {
  graph: Graph;
  /** The folder of the diagram: saved lists are kept per scanned folder. */
  scannedFolder: string;
  /** Gives the schema and the interface of classes. */
  contextProvider: ContextProvider;
  /** Whether the user wanted them in the previous export. */
  contextChoice: ContextChoiceMemory;
}

/** What a Markdown export is made from. */
export interface MarkdownRequest {
  /** Absolute path of the folder that `files` are relative to. */
  root: string;
  /** Paths relative to `root`, with `/`. */
  files: string[];
  /** The graph that tells which classes the files declare, when it has the same root. */
  graph: Graph | undefined;
  origin: BundleOrigin;
  /** Gives the schema and the interface of classes; an export without a diagram has none. */
  contextProvider?: ContextProvider;
  /** Whether the user wanted them in the previous export; they start unchecked without it. */
  contextChoice?: ContextChoiceMemory;
  /** The folder that the dialog of the folder of the Markdown files opens in. */
  suggestedFolder: string;
  /** Where the list of the exported files is saved; nowhere when it is left out. */
  listStore?: SourceListStore;
}

interface LayoutChoice extends vscode.QuickPickItem {
  layout: ArchiveLayout;
}

const LAYOUT_CHOICES: LayoutChoice[] = [
  { label: 'With the folder tree', description: 'inc/core/engine.h, src/core/engine.cpp', layout: 'tree' },
  { label: 'Flat', description: 'every file at the root of the archive', layout: 'flat' },
];

const REVEAL_ACTION = 'Show the files';

/** Generates Markdown files, for a language model, from the source files of the classes. */
export async function generateMarkdownOfClasses(context: SourceExportContext, nodeIds: string[]): Promise<void> {
  if (nodeIds.length === 0) {
    void vscode.window.showInformationMessage('classScanner: select the classes to generate Markdown files from first.');
    return;
  }
  const listStore = new SourceListStore(context.scannedFolder);
  // Exports are meant to sit side by side, one folder each: the dialog opens where the last one was put.
  const lastList = (await listStore.read())[0];
  await generateMarkdown({
    root: context.graph.root,
    files: collectSourceFiles(context.graph, nodeIds),
    graph: context.graph,
    origin: 'diagram',
    contextProvider: context.contextProvider,
    contextChoice: context.contextChoice,
    suggestedFolder: lastList === undefined ? defaultFolder(context) : path.dirname(path.dirname(lastList.targetPath)),
    listStore,
  });
}

/** Lets the user choose one of the lists of files saved by earlier Markdown exports, and exports it again. */
export async function generateMarkdownOfSavedList(context: SourceExportContext): Promise<void> {
  const listStore = new SourceListStore(context.scannedFolder);
  const lists = await listStore.read();
  if (lists.length === 0) {
    void vscode.window.showInformationMessage(
      'classScanner: no list of files is saved for this folder yet. Generate Markdown files from selected classes first.',
    );
    return;
  }
  const choices = lists.map((list) => ({
    label: path.basename(path.dirname(list.targetPath)),
    description: `${countOf(list.files.length, 'file')}, generated on ${list.savedAt.slice(0, 10)}`,
    detail: path.dirname(list.targetPath),
    list,
  }));
  const choice = await vscode.window.showQuickPick(choices, { title: 'Generate Markdown files from a saved list of files' });
  if (choice === undefined) {
    return;
  }
  await generateMarkdown({
    root: choice.list.root,
    files: choice.list.files,
    // The classes that the export lists come from the diagram, whose files must be the same ones.
    graph: choice.list.root === context.graph.root ? context.graph : undefined,
    origin: 'diagram',
    contextProvider: context.contextProvider,
    contextChoice: context.contextChoice,
    suggestedFolder: path.dirname(choice.list.targetPath),
    listStore,
  });
}

/** Asks for the layout of the archive and for its place, then saves the source files of the classes in a .zip archive. */
export async function exportArchiveOfClasses(context: SourceExportContext, nodeIds: string[]): Promise<void> {
  if (nodeIds.length === 0) {
    void vscode.window.showInformationMessage('classScanner: select the classes whose sources to export first.');
    return;
  }
  const choice = await vscode.window.showQuickPick(LAYOUT_CHOICES, { title: 'Export the sources and headers as a .zip archive' });
  if (choice === undefined) {
    return;
  }
  const target = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(path.join(defaultFolder(context), `${path.basename(context.scannedFolder)}-sources.zip`)),
    filters: { 'Zip archive': ['zip'] },
  });
  if (target === undefined) {
    return;
  }
  const files = collectSourceFiles(context.graph, nodeIds);
  const fileCount = await writeSourceArchive(context.graph.root, files, choice.layout, target.fsPath);
  void vscode.window.showInformationMessage(`classScanner: ${fileCount} source files saved to ${target.fsPath}`);
}

/**
 * The Markdown export, whatever it is made from: reads the files, shows them with the size of
 * the export so that the user can leave some out, asks for the folder of the Markdown files,
 * writes them, and saves the list of the exported files.
 */
export async function generateMarkdown(request: MarkdownRequest): Promise<void> {
  const sources = await readBundleSources(request.root, request.files, request.graph);
  if (sources.sourceFiles.length === 0) {
    throw new Error(`None of the ${request.files.length} files exists any more in ${request.root}.`);
  }
  const settings = readSettings();
  const now = new Date().toISOString();
  const maxPartBytes = settings.markdownMaxFileSizeKB * 1000;
  const readPaths = sources.sourceFiles.map((file) => file.path);
  const offered: BundleContentOptions = {
    exportDate: now.slice(0, 10),
    origin: request.origin,
    context: await describeClassesOfFiles(request.graph, readPaths, request.contextProvider),
    maxPartBytes,
  };
  const choice = await chooseBundleContent(sources, offered, settings.markdownTokenBudget, request.contextChoice?.read());
  if (choice === undefined) {
    return;
  }
  const chosenPaths = choice.paths;
  let context = choice.context;
  if (context !== undefined && chosenPaths.size < readPaths.length) {
    // Files were left out, maybe with classes: the two texts are asked again for the classes that stay.
    const exportedPaths = readPaths.filter((filePath) => chosenPaths.has(filePath));
    const current = await describeClassesOfFiles(request.graph, exportedPaths, request.contextProvider);
    const kept: BundleContext = { source: current?.source };
    if (context.schema !== undefined) {
      kept.schema = current?.schema;
    }
    if (context.interfaceText !== undefined) {
      kept.interfaceText = current?.interfaceText;
    }
    context = contextFitsInPart(kept, maxPartBytes) ? kept : undefined;
  }
  const options: BundleContentOptions = { ...offered, context };
  const folder = await askMarkdownFolder(request.suggestedFolder);
  if (folder === undefined) {
    return;
  }
  const targetPath = firstPartPath(folder);
  const parts = buildBundleParts(sources, chosenPaths, options);
  const written = await writeBundleParts(parts, targetPath);
  const exportedFiles = sources.sourceFiles.map((file) => file.path).filter((filePath) => chosenPaths.has(filePath));
  if (request.listStore !== undefined) {
    const list: SavedSourceList = { targetPath, savedAt: now, root: request.root, files: exportedFiles };
    await request.listStore.save(list);
  }
  // The next export starts with the schema and the interface checked as this one ended.
  await request.contextChoice?.save(choice.contextChoice);

  const size = describeBundleSize(measureBundleParts(parts, context), settings.markdownTokenBudget);
  const sentences = [`classScanner: ${countOf(exportedFiles.length, 'source file')} written to ${folder} (${size}).`];
  if (sources.missingFiles.length > 0) {
    // A few names tell which files are concerned; a long list would not fit in a notification.
    const names = sources.missingFiles.slice(0, 3).join(', ') + (sources.missingFiles.length > 3 ? '…' : '');
    sentences.push(`Left out, because they do not exist any more: ${names}.`);
  }
  if (written.removedPartCount > 0) {
    sentences.push(`Deleted, because they were left by a longer export: ${countOf(written.removedPartCount, 'Markdown file')}.`);
  }
  // Not awaited: the notification stays until the user closes it.
  void vscode.window.showInformationMessage(sentences.join(' '), REVEAL_ACTION).then((action) => {
    if (action === REVEAL_ACTION) {
      void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(written.partPaths[0]));
    }
  });
}

/**
 * The schema and the interface of an export: those of the classes that the exported files
 * declare. A file brings all its classes to the export, selected or not, so these are the
 * classes whose code the model sees, and the interface is what crosses their border. `files`
 * are relative to the root of the graph. `options` are those of the schema; the current ones
 * of the diagram when they are left out. Undefined without a provider, and when the files
 * declare no class.
 */
export async function describeClassesOfFiles(
  graph: Graph | undefined,
  files: string[],
  provider: ContextProvider | undefined,
  options?: ClassContextOptions,
): Promise<BundleContext | undefined> {
  if (graph === undefined || provider === undefined) {
    return undefined;
  }
  const classIds = classesOfFiles(graph, files).map((bundleClass) => bundleClass.id);
  if (classIds.length === 0) {
    return undefined;
  }
  return bundleContextOf(await provider.describeClasses(classIds, options), provider);
}

/** The two texts as a bundle takes them, with what they were written from. A text that says nothing is left out. */
function bundleContextOf(classContext: ClassContext, provider: ContextProvider): BundleContext | undefined {
  const context: BundleContext = {
    source: { scanFolder: portablePath(provider.scanFolder), scanDepth: provider.scanDepth, options: classContext.options },
  };
  if (classContext.schema.trim() !== '') {
    context.schema = classContext.schema;
  }
  if (classContext.interfaceText.trim() !== '') {
    context.interfaceText = classContext.interfaceText;
  }
  return context.schema === undefined && context.interfaceText === undefined ? undefined : context;
}

async function askMarkdownFolder(suggestedFolder: string): Promise<string | undefined> {
  const chosen = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    canSelectMany: false,
    defaultUri: vscode.Uri.file(suggestedFolder),
    title: 'Folder of the Markdown files',
    openLabel: 'Generate here',
  });
  return chosen?.[0]?.fsPath;
}

function defaultFolder(context: SourceExportContext): string {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? path.dirname(context.scannedFolder);
}

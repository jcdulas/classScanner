// "Generate Markdown Files for an LLM", in the right-click menu of the explorer of VS Code
// (spec §4.7): the same Markdown export as from a diagram, made from the files and the folders
// that are selected in the explorer. No diagram is needed.
//
// The Markdown files list the classes that their source files declare, so the C++ files are
// parsed first, as a scan does. Nothing else of a scan is kept.

import path from 'node:path';
import * as vscode from 'vscode';
import { buildGraph } from '../model/graphBuilder';
import { DiscoveryOptions } from '../scanner/fileDiscovery';
import { createWorkerParseFunction } from '../scanner/parserPool';
import { Graph } from '../shared/graphModel';
import { readSettings } from './configuration';
import { ExplorerFiles, listExplorerFiles } from './explorerFiles';
import { firstPartPath } from './sourceBundle';
import { BundleResult, writeSourceBundle } from './sourceBundleWriter';
import { generateMarkdown } from './sourceExportFlow';

/** What the export needs from the extension. */
export interface ExplorerExportServices {
  extensionUri: vscode.Uri;
  output: vscode.OutputChannel;
}

/** The files to export for what is selected in the explorer, and the graph of their classes when they could be read. */
interface ExplorerExport extends ExplorerFiles {
  graph: Graph | undefined;
}

/** Generates Markdown files from the files and the folders selected in the explorer. */
export async function generateMarkdownOfResources(resources: vscode.Uri[], services: ExplorerExportServices): Promise<void> {
  const found = await collectExplorerExport(resources, services);
  if (found === undefined) {
    const extensions = readSettings().extensions.join(', ');
    void vscode.window.showInformationMessage(`classScanner: no source file (${extensions}) was found in what is selected.`);
    return;
  }
  await generateMarkdown({
    root: found.root,
    files: found.files,
    graph: found.graph,
    origin: 'explorer',
    suggestedFolder: vscode.workspace.getWorkspaceFolder(vscode.Uri.file(found.root))?.uri.fsPath ?? path.dirname(found.root),
  });
}

/** Writes the Markdown files in a folder without asking anything. Used by the integration tests. */
export async function writeMarkdownOfResources(resources: vscode.Uri[], targetFolder: string, services: ExplorerExportServices): Promise<BundleResult> {
  const found = await collectExplorerExport(resources, services);
  if (found === undefined) {
    throw new Error('No source file was found.');
  }
  const exportDate = new Date().toISOString().slice(0, 10);
  const maxPartBytes = readSettings().markdownMaxFileSizeKB * 1000;
  return writeSourceBundle({ root: found.root, files: found.files, graph: found.graph, targetPath: firstPartPath(targetFolder), exportDate, origin: 'explorer', maxPartBytes });
}

/** Lists the files of the selected files and folders, and reads their classes. Undefined when there is no file. */
async function collectExplorerExport(resources: vscode.Uri[], services: ExplorerExportServices): Promise<ExplorerExport | undefined> {
  const chosenFiles: string[] = [];
  const chosenFolders: string[] = [];
  for (const resource of resources) {
    if (resource.scheme !== 'file') {
      continue;
    }
    const stat = await vscode.workspace.fs.stat(resource);
    if ((stat.type & vscode.FileType.Directory) !== 0) {
      chosenFolders.push(resource.fsPath);
    } else {
      chosenFiles.push(resource.fsPath);
    }
  }
  const settings = readSettings();
  const discovery: DiscoveryOptions = { maxDepth: -1, extensions: settings.extensions, exclude: settings.exclude };
  const found = await listExplorerFiles(chosenFiles, chosenFolders, discovery);
  if (found === undefined || found.files.length === 0) {
    return undefined;
  }
  const graph = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `classScanner: reading the classes of ${found.files.length} files...` },
    () => readClassesOfFiles(found.root, found.files, services),
  );
  return { ...found, graph };
}

/**
 * Parses the C++ files among the files of an export, given by their paths relative to `root`,
 * to know which classes they declare. The export does not depend on it: when the parsing
 * fails, it only lists no class.
 */
export async function readClassesOfFiles(root: string, files: string[], services: ExplorerExportServices): Promise<Graph | undefined> {
  const settings = readSettings();
  // A file chosen by hand can be of any kind: only the files with a scanned extension are C++.
  const cppExtensions = new Set(settings.extensions.map((extension) => extension.toLowerCase()));
  const cppFiles = files
    .filter((relativePath) => cppExtensions.has(path.extname(relativePath).toLowerCase()))
    .map((relativePath) => ({ absolutePath: path.join(root, relativePath), relativePath }));
  if (cppFiles.length === 0) {
    return undefined;
  }
  try {
    const workerScript = vscode.Uri.joinPath(services.extensionUri, 'dist', 'parserWorker.js').fsPath;
    const parseFiles = createWorkerParseFunction(workerScript, {
      ignoredMacros: settings.ignoredMacros,
      maxFileSizeBytes: settings.maxFileSizeKB * 1024,
    });
    const parsed = await parseFiles(cppFiles, () => undefined, () => false);
    return buildGraph(root, parsed.fileSymbols).graph;
  } catch (error) {
    services.output.appendLine(`Markdown export: the classes could not be read. ${String(error)}`);
    return undefined;
  }
}

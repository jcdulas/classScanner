// "Regenerate Markdown Files for an LLM" (spec §4.7): generates exports again, in place, with
// their source files as they are now. Nothing is asked: the Markdown files tell which source
// files they hold (bundleRegeneration.ts). The exports are those of the folders chosen in the
// explorer of VS Code, with their subfolders, or all those of the workspace.
//
// An export that has the schema and the interface of its classes gets them again as its
// diagram would write them, with the options that the export recorded. The open diagram of
// its files writes them; without one, the folder of that diagram is scanned again here, and
// the two texts are written from the graph of that scan (src/webview/export/classContext.ts).

import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import { createWorkerParseFunction } from '../scanner/parserPool';
import { scanFolder } from '../scanner/scanFolder';
import { Graph } from '../shared/graphModel';
import { buildClassContext, projectNameOf } from '../webview/export/classContext';
import { ExportDescription, describeExport } from './bundleRegeneration';
import { readSettings } from './configuration';
import { ExplorerExportServices, readClassesOfFiles } from './explorerExportFlow';
import { findExportsOnDisk } from './exportsOnDisk';
import { comparablePath } from './pathComparison';
import { countOf } from './sourceBundleFile';
import { BundleContext, ContextSource } from './sourceBundleIndex';
import { ContextProvider, describeClassesOfFiles } from './sourceExportFlow';
import { buildBundleParts, contextFitsInPart, describeBundleSize, measureBundleParts, readBundleSources, writeBundleParts } from './sourceBundleWriter';

/** What knows the classes of the files of an export, and writes their schema and their interface. */
export interface DiagramSource {
  graph: Graph;
  contextProvider: ContextProvider;
}

export interface RegenerationServices extends ExplorerExportServices {
  /** The open diagram whose files have this root folder, if there is one. */
  findDiagram: (root: string) => DiagramSource | undefined;
}

/** An export that was generated again, or why it could not be. */
export interface RegeneratedExport {
  /** Path of its first Markdown file. */
  firstPartPath: string;
  /** Why nothing was written; undefined when the export was generated again. */
  failure?: string;
  exportedFileCount: number;
  /** For example `143 KB, about 35,700 tokens, in 1 Markdown file`. */
  size: string;
  /** The source files that do not exist any more. */
  missingFiles: string[];
  /** True when the export had the schema or the interface of its classes, and has them no more. */
  lostContext: boolean;
}

/** Tells the user how far a regeneration is, and whether they stopped it. */
interface RegenerationProgress {
  onExport: (doneCount: number, totalCount: number, firstPartPath: string) => void;
  isCancelled: () => boolean;
}

const SILENT_PROGRESS: RegenerationProgress = { onExport: () => undefined, isCancelled: () => false };

/**
 * Generates again the exports of the folders, with their subfolders, and of the Markdown files
 * given as resources, and says what was done. `emptyMessage` is shown when there is no export.
 */
export async function regenerateMarkdownOfResources(resources: vscode.Uri[], services: RegenerationServices, emptyMessage: string): Promise<void> {
  const paths = resources.filter((resource) => resource.scheme === 'file').map((resource) => resource.fsPath);
  const exports = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'classScanner: generating the Markdown files again', cancellable: true },
    (progress, token) =>
      regenerateExports(paths, services, {
        onExport: (doneCount, totalCount, firstPartPath) =>
          progress.report({ message: `${doneCount + 1} / ${totalCount}: ${exportName(firstPartPath)}`, increment: 100 / totalCount }),
        isCancelled: () => token.isCancellationRequested,
      }),
  );
  if (exports.length === 0) {
    void vscode.window.showInformationMessage(emptyMessage);
    return;
  }
  for (const regenerated of exports) {
    services.output.appendLine(describeRegeneratedExport(regenerated));
  }
  const failedCount = exports.filter((regenerated) => regenerated.failure !== undefined).length;
  const lostContextCount = exports.filter((regenerated) => regenerated.lostContext).length;
  let summary = `classScanner: ${describeRegeneratedExport(exports[0])}`;
  if (exports.length > 1) {
    const lostContext = lostContextCount === 0 ? '' : ` ${countOf(lostContextCount, 'export')} lost the schema and the interface of the classes.`;
    summary = `classScanner: ${exports.length - failedCount} of ${countOf(exports.length, 'export')} generated again.${lostContext} The output channel "classScanner" has the details.`;
  }
  if (failedCount > 0 || lostContextCount > 0) {
    void vscode.window.showWarningMessage(summary);
  } else {
    void vscode.window.showInformationMessage(summary);
  }
}

/**
 * Generates again every export found in the given folders, at any depth, and the exports of the
 * given Markdown files, whichever of their parts is given. Shows nothing by itself: also used
 * by the integration tests.
 */
export async function regenerateExports(paths: string[], services: RegenerationServices, progress = SILENT_PROGRESS): Promise<RegeneratedExport[]> {
  const folders: string[] = [];
  const files: string[] = [];
  for (const chosenPath of paths) {
    ((await stat(chosenPath)).isDirectory() ? folders : files).push(chosenPath);
  }
  const exports = await findExportsOnDisk(folders, files);
  // Several exports are often made from the same diagram: its folder is scanned once for them all.
  const scans = new ScanCache(services);
  const regenerated: RegeneratedExport[] = [];
  for (const partPaths of exports) {
    if (progress.isCancelled()) {
      break;
    }
    progress.onExport(regenerated.length, exports.length, partPaths[0]);
    regenerated.push(await regenerateExport(partPaths, services, scans));
  }
  return regenerated;
}

async function regenerateExport(partPaths: string[], services: RegenerationServices, scans: ScanCache): Promise<RegeneratedExport> {
  const result: RegeneratedExport = { firstPartPath: partPaths[0], exportedFileCount: 0, size: '', missingFiles: [], lostContext: false };
  const partTexts = await Promise.all(partPaths.map((partPath) => readFile(partPath, 'utf8')));
  const description = describeExport(partTexts);
  if (description === undefined) {
    return { ...result, failure: 'it names no source file' };
  }
  const settings = readSettings();
  const root = path.normalize(description.root);
  const maxPartBytes = settings.markdownMaxFileSizeKB * 1000;
  const hadContext = description.hadSchema || description.hadInterface;

  // What knows the classes of these files: their open diagram, else the scan that the export
  // recorded with its schema and interface, else the files themselves, without what uses them.
  const diagram = services.findDiagram(root) ?? (hadContext ? await scans.diagramOf(description.contextSource, root) : undefined);
  const graph = diagram?.graph ?? (await readClassesOfFiles(root, description.files, services));
  const context = hadContext && diagram !== undefined ? await contextOf(description, diagram, maxPartBytes) : undefined;

  const sources = await readBundleSources(root, description.files, graph);
  if (sources.sourceFiles.length === 0) {
    return { ...result, failure: `none of its ${countOf(description.files.length, 'source file')} exists in ${root}` };
  }
  const exportDate = new Date().toISOString().slice(0, 10);
  const parts = buildBundleParts(sources, undefined, { exportDate, origin: description.origin, context, maxPartBytes });
  await writeBundleParts(parts, partPaths[0]);
  return {
    ...result,
    exportedFileCount: sources.sourceFiles.length,
    size: describeBundleSize(measureBundleParts(parts, context), settings.markdownTokenBudget),
    missingFiles: sources.missingFiles,
    lostContext: hadContext && context === undefined,
  };
}

/**
 * The schema and the interface that an export had, written again with the options that it
 * recorded. An export made before the options were recorded gets the current ones of its
 * diagram. Undefined when nothing can be written, or when it no longer fits in a Markdown file.
 */
async function contextOf(description: ExportDescription, diagram: DiagramSource, maxPartBytes: number): Promise<BundleContext | undefined> {
  const current = await describeClassesOfFiles(diagram.graph, description.files, diagram.contextProvider, description.contextSource?.options);
  const kept: BundleContext = { source: current?.source };
  if (description.hadSchema) {
    kept.schema = current?.schema;
  }
  if (description.hadInterface) {
    kept.interfaceText = current?.interfaceText;
  }
  const hasText = kept.schema !== undefined || kept.interfaceText !== undefined;
  return hasText && contextFitsInPart(kept, maxPartBytes) ? kept : undefined;
}

/**
 * Scans the folders of diagrams that are not open, to write the schema and the interface of
 * their exports. A scan gives the graph that the diagram had: same folder, same depth, and
 * the current settings of the scan, as when the diagram scans again.
 */
class ScanCache {
  /** The graph of each scan, or undefined when the scan failed, by folder and depth. */
  private readonly scans = new Map<string, Promise<Graph | undefined>>();

  constructor(private readonly services: ExplorerExportServices) {}

  /**
   * What stands for the diagram that an export was made from. Undefined when the export
   * recorded no scan, when the scan fails, or when its files are no longer relative to `root`.
   */
  async diagramOf(source: ContextSource | undefined, root: string): Promise<DiagramSource | undefined> {
    if (source === undefined) {
      return undefined;
    }
    const scanFolder = path.normalize(source.scanFolder);
    const key = `${comparablePath(scanFolder)}|${source.scanDepth}`;
    let scan = this.scans.get(key);
    if (scan === undefined) {
      scan = this.scan(scanFolder, source.scanDepth);
      this.scans.set(key, scan);
    }
    const graph = await scan;
    if (graph === undefined || comparablePath(graph.root) !== comparablePath(root)) {
      return undefined;
    }
    const projectName = projectNameOf(scanFolder);
    return {
      graph,
      contextProvider: {
        scanFolder,
        scanDepth: source.scanDepth,
        describeClasses: async (nodeIds, options) => buildClassContext(graph, nodeIds, projectName, options ?? source.options),
      },
    };
  }

  private async scan(folder: string, depth: number): Promise<Graph | undefined> {
    const settings = readSettings();
    try {
      const workerScript = vscode.Uri.joinPath(this.services.extensionUri, 'dist', 'parserWorker.js').fsPath;
      const result = await scanFolder({
        folder,
        discovery: { maxDepth: depth, extensions: settings.extensions, exclude: settings.exclude },
        parseFiles: createWorkerParseFunction(workerScript, { ignoredMacros: settings.ignoredMacros, maxFileSizeBytes: settings.maxFileSizeKB * 1024 }),
      });
      return result.graph;
    } catch (error) {
      this.services.output.appendLine(`Markdown export: ${folder} could not be scanned. ${String(error)}`);
      return undefined;
    }
  }
}

function exportName(firstPartPath: string): string {
  return path.basename(firstPartPath, path.extname(firstPartPath));
}

function describeRegeneratedExport(regenerated: RegeneratedExport): string {
  const name = exportName(regenerated.firstPartPath);
  if (regenerated.failure !== undefined) {
    return `${name} was not generated again: ${regenerated.failure}.`;
  }
  const sentences = [`${name} generated again: ${countOf(regenerated.exportedFileCount, 'source file')} (${regenerated.size}).`];
  if (regenerated.missingFiles.length > 0) {
    const names = regenerated.missingFiles.slice(0, 3).join(', ') + (regenerated.missingFiles.length > 3 ? '…' : '');
    sentences.push(`Left out, because they do not exist any more: ${names}.`);
  }
  if (regenerated.lostContext) {
    sentences.push(
      'The schema and the interface of its classes were left out: its diagram is not open and the folder of that diagram could not be scanned again, or they no longer fit in the first Markdown file.',
    );
  }
  return sentences.join(' ');
}

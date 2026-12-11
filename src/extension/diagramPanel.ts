// One diagram panel: a webview that shows the class diagram of one scanned folder.
//
// The panel runs the scan, sends the graph and the saved arrangement to the
// webview, and answers the webview's requests (open a file, save the
// arrangement, export). Communication goes through the typed messages of
// src/shared/messages.ts.

import path from 'node:path';
import * as vscode from 'vscode';
import { DiscoveryFilter } from '../scanner/fileDiscovery';
import { ScanCancelledError, createWorkerParseFunction } from '../scanner/parserPool';
import { ScanResult, scanFolder } from '../scanner/scanFolder';
import {
  ChangedFileLines,
  ClassContext,
  ClassContextOptions,
  ExportFormat,
  ExportScope,
  FrameStatistics,
  HostToWebviewMessage,
  SourceExportFormat,
  WebviewToHostMessage,
} from '../shared/messages';
import { IsolationSnapshot, SavedDiagramState, SchemaDetail } from '../shared/savedState';
import { collectSourceFiles } from '../model/sourceFiles';
import { Graph } from '../shared/graphModel';
import { askChangeReference } from './changesFlow';
import { readSettings } from './configuration';
import { listChangedLines } from './gitChanges';
import { chooseSavedIsolation, readMarkdownFiles, saveIsolation } from './isolationFlow';
import { PreciseCallsResult, collectPreciseCalls, methodsToAsk } from './preciseCalls';
import { comparablePath } from './pathComparison';
import { logScanReport } from './scanReportLog';
import { ArchiveLayout, writeSourceArchive } from './sourceArchive';
import { BundleChoice, ContextChoice, ContextChoiceMemory, chooseBundleContent } from './sourceBundlePreview';
import { BundleResult, readBundleSources, writeSourceBundle } from './sourceBundleWriter';
import { chooseSourceColumn } from './sourceColumn';
import { ContextProvider, SourceExportContext, describeClassesOfFiles, exportArchiveOfClasses, generateMarkdownOfClasses, generateMarkdownOfSavedList } from './sourceExportFlow';
import { StateStore } from './stateStore';
import { buildWebviewHtml } from './webviewHtml';

export const DIAGRAM_VIEW_TYPE = 'classScanner.diagram';

/** Above this number of methods, the user confirms before the C++ language extension is asked: about 3 s per method. */
const PRECISE_CALLS_CONFIRMATION_THRESHOLD = 100;

/** Delay between the save of a file and the automatic scan, to group several saves in one scan. */
const RESCAN_DELAY_MS = 1000;

export interface ScanTarget {
  folder: string;
  depth: number;
}

/** Services shared by every panel, created once in extension.ts. */
export interface PanelServices {
  extensionUri: vscode.Uri;
  createStateStore: (folder: string) => StateStore;
  /** Whether the user wanted the schema and the interface of the classes in the previous Markdown export (spec §4.7). */
  markdownContextChoice: ContextChoiceMemory;
  output: vscode.OutputChannel;
  onDidBecomeActive: (panel: DiagramPanel) => void;
  onDidDispose: (panel: DiagramPanel) => void;
  onDiagramShown: (info: { visibleNodeCount: number; layoutDurationMs: number }) => void;
  onWebviewError: (message: string) => void;
}

interface PendingExport {
  resolve: (data: string) => void;
  reject: (error: Error) => void;
}

export class DiagramPanel {
  private target: ScanTarget;
  private stateStore: StateStore;
  private isWebviewReady = false;
  /** The graph message waits here when the scan finishes before the webview has loaded. */
  private pendingGraphMessage: HostToWebviewMessage | undefined;
  private pendingExport: PendingExport | undefined;
  private scanCancellation: vscode.CancellationTokenSource | undefined;
  /** The last graph sent; the webview refers to files by their index in `files`. */
  private lastGraph: Graph | undefined;
  /** The header or source folder scanned together with the folder of the panel (spec §2.2). */
  private pairedFolder: string | undefined;
  private pendingPerformanceMeasure: ((statistics: FrameStatistics[]) => void) | undefined;
  private pendingSelectionRequest: ((nodeIds: string[]) => void) | undefined;
  private pendingClassContextRequest: ((context: ClassContext) => void) | undefined;
  private rescanTimer: NodeJS.Timeout | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    readonly webviewPanel: vscode.WebviewPanel,
    target: ScanTarget,
    private readonly services: PanelServices,
  ) {
    this.target = target;
    this.stateStore = services.createStateStore(target.folder);
    const distFolder = vscode.Uri.joinPath(services.extensionUri, 'dist', 'webview');
    webviewPanel.webview.options = { enableScripts: true, localResourceRoots: [distFolder] };
    webviewPanel.webview.html = buildWebviewHtml(webviewPanel.webview, services.extensionUri);
    this.disposables.push(
      webviewPanel.webview.onDidReceiveMessage((message: WebviewToHostMessage) => this.handleMessage(message)),
      webviewPanel.onDidChangeViewState(() => {
        if (webviewPanel.active) {
          services.onDidBecomeActive(this);
        }
      }),
      webviewPanel.onDidDispose(() => this.dispose()),
      vscode.workspace.onDidSaveTextDocument((document) => this.onDocumentSaved(document)),
    );
  }

  static create(target: ScanTarget, services: PanelServices): DiagramPanel {
    const webviewPanel = vscode.window.createWebviewPanel(
      DIAGRAM_VIEW_TYPE,
      panelTitle(target.folder),
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        // Keeps the WebGL scene alive when the tab is hidden, so switching tabs does not recompute the layout.
        retainContextWhenHidden: true,
      },
    );
    return new DiagramPanel(webviewPanel, target, services);
  }

  get folder(): string {
    return this.target.folder;
  }

  get depth(): number {
    return this.target.depth;
  }

  /** The graph of the last scan, or undefined before the first one ends. */
  get graph(): Graph | undefined {
    return this.lastGraph;
  }

  /**
   * Scans again shortly after a C++ file of the scanned folder is saved (spec §2.1), unless
   * the setting classScanner.rescanOnSave is off. Several saves in a row give one scan.
   */
  private onDocumentSaved(document: vscode.TextDocument): void {
    const settings = readSettings();
    if (!settings.rescanOnSave || document.uri.scheme !== 'file') {
      return;
    }
    const filter = new DiscoveryFilter({ extensions: settings.extensions, exclude: settings.exclude, maxDepth: this.target.depth });
    const scannedFolders = this.pairedFolder === undefined ? [this.target.folder] : [this.target.folder, this.pairedFolder];
    if (!scannedFolders.some((folder) => filter.includesSavedFile(folder, document.uri.fsPath))) {
      return;
    }
    clearTimeout(this.rescanTimer);
    this.rescanTimer = setTimeout(() => void this.scan(undefined, true), RESCAN_DELAY_MS);
  }

  reveal(): void {
    this.webviewPanel.reveal();
  }

  /**
   * Runs a complete scan, then sends the graph to the webview (spec §2.1). An automatic scan
   * (after a file was saved) shows its progress in the status bar and stays quiet on failure.
   */
  async scan(newDepth?: number, isAutomatic = false): Promise<void> {
    if (newDepth !== undefined) {
      this.target = { ...this.target, depth: newDepth };
    }
    clearTimeout(this.rescanTimer);
    this.scanCancellation?.cancel();
    const cancellation = new vscode.CancellationTokenSource();
    this.scanCancellation = cancellation;
    this.post({ type: 'scanStarted', folder: this.target.folder, depth: this.target.depth });

    try {
      const result = await vscode.window.withProgress(
        isAutomatic
          ? { location: vscode.ProgressLocation.Window, title: 'classScanner: scanning' }
          : { location: vscode.ProgressLocation.Notification, title: 'classScanner', cancellable: true },
        (progress, progressToken) => {
          progressToken.onCancellationRequested(() => cancellation.cancel());
          return this.runScan(progress, cancellation.token);
        },
      );
      logScanReport(this.services.output, result.report);
      this.pairedFolder = result.report.pairedFolder;
      await this.sendGraph(result);
    } catch (error) {
      if (error instanceof ScanCancelledError) {
        this.post({ type: 'scanFailed', message: 'The scan was cancelled.' });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.services.output.appendLine(`Scan failed: ${message}`);
      this.post({ type: 'scanFailed', message });
      if (!isAutomatic) {
        void vscode.window.showErrorMessage(`classScanner: the scan failed. ${message}`);
      }
    }
  }

  /**
   * Shows in the diagram the class that a line of a file belongs to (spec §4.6). Returns false
   * when the file is not one of the files of the diagram.
   */
  revealSource(filePath: string, line: number): boolean {
    const file = this.fileIndexOf(filePath);
    if (file === undefined) {
      return false;
    }
    this.webviewPanel.reveal();
    this.post({ type: 'revealSource', file, line });
    return true;
  }

  /** The index in the files of the last graph of a file given by its absolute path. */
  private fileIndexOf(filePath: string): number | undefined {
    const graph = this.lastGraph;
    if (graph === undefined) {
      return undefined;
    }
    const wanted = comparablePath(filePath);
    const index = graph.files.findIndex((relativePath) => comparablePath(path.join(graph.root, relativePath)) === wanted);
    return index < 0 ? undefined : index;
  }

  /**
   * Sends to the webview the lines of the files of the diagram that changed since a git
   * reference (spec §4.9). Without a reference, the user chooses one first.
   */
  private async sendChanges(reference: string | undefined): Promise<void> {
    const graph = this.lastGraph;
    if (graph === undefined) {
      return;
    }
    try {
      const chosenReference = reference ?? (await askChangeReference(graph.root));
      if (chosenReference === undefined) {
        return;
      }
      const indexByPath = new Map<string, number>();
      graph.files.forEach((relativePath, index) => indexByPath.set(comparablePath(path.join(graph.root, relativePath)), index));
      const files: ChangedFileLines[] = [];
      for (const changedFile of await listChangedLines(graph.root, chosenReference)) {
        const file = indexByPath.get(comparablePath(changedFile.path));
        if (file !== undefined) {
          files.push({ file, ranges: changedFile.ranges });
        }
      }
      this.post({ type: 'changes', reference: chosenReference, files });
    } catch (error) {
      this.post({ type: 'changesFailed', message: error instanceof Error ? error.message : String(error) });
    }
  }

  /** The answers of the C++ language extension about some classes, without progress nor confirmation. Used by the integration tests. */
  collectPreciseCalls(classIds: string[]): Promise<PreciseCallsResult> {
    if (this.lastGraph === undefined) {
      return Promise.reject(new Error('The folder has not been scanned yet.'));
    }
    return collectPreciseCalls(this.lastGraph, classIds, () => undefined, new vscode.CancellationTokenSource().token);
  }

  /**
   * Asks the C++ language extension of VS Code for the calls of the methods of some classes, and
   * sends them to the webview (spec §3.3). It takes seconds per method: a notification shows the
   * progress and can cancel it.
   */
  private async sendPreciseCalls(classIds: string[]): Promise<void> {
    const graph = this.lastGraph;
    if (graph === undefined) {
      return;
    }
    const nothingDone: HostToWebviewMessage = { type: 'preciseCalls', classIds: [], calls: [], askedMethodCount: 0, unansweredMethodCount: 0, wasCancelled: true };
    try {
      const methodCount = methodsToAsk(graph, classIds).length;
      if (methodCount > PRECISE_CALLS_CONFIRMATION_THRESHOLD) {
        const minutes = Math.ceil((methodCount * 3) / 60);
        const answer = await vscode.window.showWarningMessage(
          `classScanner: the C++ extension will be asked about ${methodCount} methods. On a large project this can take about ${minutes} minutes. It can be cancelled, and what was found is kept.`,
          { modal: true },
          'Continue',
        );
        if (answer !== 'Continue') {
          this.post(nothingDone);
          return;
        }
      }
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'classScanner: asking the C++ extension', cancellable: true },
        (progress, token) =>
          collectPreciseCalls(
            graph,
            classIds,
            (doneCount, totalCount, methodName) => progress.report({ message: `${doneCount + 1} / ${totalCount}: ${methodName}`, increment: 100 / totalCount }),
            token,
          ),
      );
      if (this.lastGraph !== graph) {
        // The folder was scanned again meanwhile: the lines of the answers are those of the old graph.
        this.post(nothingDone);
      } else if (!result.wasCancelled && result.askedMethodCount > 0 && result.unansweredMethodCount === result.askedMethodCount) {
        this.post({
          type: 'preciseCallsFailed',
          message:
            'No C++ language extension answered. Install or enable one, such as Microsoft C/C++, let it finish reading the project, and try again. ' +
            'It only knows the methods that have code in the project.',
        });
      } else {
        this.post({
          type: 'preciseCalls',
          classIds: result.completedClassIds,
          calls: result.calls,
          askedMethodCount: result.askedMethodCount,
          unansweredMethodCount: result.unansweredMethodCount,
          wasCancelled: result.wasCancelled,
        });
      }
    } catch (error) {
      this.post({ type: 'preciseCallsFailed', message: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Asks the webview for export data: base64 PNG, SVG text or schema text. */
  requestExport(format: ExportFormat, scope: ExportScope, scale: number, schemaDetail?: SchemaDetail): Promise<string> {
    this.pendingExport?.reject(new Error('Replaced by a newer export'));
    return new Promise((resolve, reject) => {
      this.pendingExport = { resolve, reject };
      this.post({ type: 'exportRequest', format, scope, scale, schemaDetail });
    });
  }

  /** The qualified names of the classes selected in the diagram. */
  requestSelection(): Promise<string[]> {
    return new Promise((resolve) => {
      this.pendingSelectionRequest = resolve;
      this.post({ type: 'selectionRequest' });
    });
  }

  /**
   * The schema and the interface of classes, as the diagram writes them with its current
   * options, for the top of a Markdown export (spec §4.7).
   */
  requestClassContext(nodeIds: string[], options?: ClassContextOptions): Promise<ClassContext> {
    return new Promise((resolve) => {
      this.pendingClassContextRequest = resolve;
      this.post({ type: 'classContextRequest', nodeIds, options });
    });
  }

  /** The diagram as what gives the schema and the interface of the classes of an export. */
  get contextProvider(): ContextProvider {
    return {
      scanFolder: this.target.folder,
      scanDepth: this.target.depth,
      describeClasses: (nodeIds, options) => this.requestClassContext(nodeIds, options),
    };
  }

  /**
   * Exports the source files of the classes, after asking what the export needs: as Markdown
   * files for a language model, or in a .zip archive (spec §4.7).
   */
  async exportSources(nodeIds: string[], format: SourceExportFormat): Promise<void> {
    if (format === 'markdown') {
      await generateMarkdownOfClasses(this.sourceExportContext(), nodeIds);
    } else {
      await exportArchiveOfClasses(this.sourceExportContext(), nodeIds);
    }
  }

  /** Generates Markdown files again from a list of files saved by an earlier export (spec §4.7). */
  async exportSavedSourceList(): Promise<void> {
    await generateMarkdownOfSavedList(this.sourceExportContext());
  }

  private sourceExportContext(): SourceExportContext {
    return {
      graph: this.scannedGraph(),
      scannedFolder: this.target.folder,
      contextProvider: this.contextProvider,
      contextChoice: this.services.markdownContextChoice,
    };
  }

  /** Lets the user choose a saved isolation, and sends it to the webview, which shows it (spec §4.6). */
  private async sendSavedIsolation(): Promise<void> {
    const isolation = await chooseSavedIsolation(this.target.folder);
    if (isolation !== undefined) {
      this.post({ type: 'savedIsolation', isolation });
    }
  }

  private async saveIsolation(snapshot: IsolationSnapshot, suggestedName: string): Promise<void> {
    try {
      await saveIsolation(this.target.folder, snapshot, suggestedName);
    } catch (error) {
      void vscode.window.showErrorMessage(`classScanner: the isolation could not be saved. ${String(error)}`);
    }
  }

  /**
   * Sends to the webview the texts of Markdown files, whose classes it isolates (spec §4.6):
   * the files dropped on the diagram, or without `uris` those that the user chooses.
   */
  private async sendMarkdownFiles(uris: string[] | undefined): Promise<void> {
    try {
      const texts = await readMarkdownFiles(uris, vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? this.target.folder);
      if (texts !== undefined) {
        this.post({ type: 'markdownFiles', texts });
      }
    } catch (error) {
      void vscode.window.showErrorMessage(`classScanner: the Markdown files could not be read. ${String(error)}`);
    }
  }

  /** Writes the archive without asking anything. Returns the number of files written. Used by the integration tests. */
  async writeSourceArchive(nodeIds: string[], layout: ArchiveLayout, targetPath: string): Promise<number> {
    const graph = this.scannedGraph();
    return writeSourceArchive(graph.root, collectSourceFiles(graph, nodeIds), layout, targetPath);
  }

  /** Writes the Markdown files, with the schema and the interface of the classes, without asking anything. Used by the integration tests. */
  async writeSourceBundle(nodeIds: string[], targetPath: string): Promise<BundleResult> {
    const graph = this.scannedGraph();
    const exportDate = new Date().toISOString().slice(0, 10);
    const files = collectSourceFiles(graph, nodeIds);
    const context = await describeClassesOfFiles(graph, files, this.contextProvider);
    return writeSourceBundle({ root: graph.root, files, graph, targetPath, exportDate, context });
  }

  /**
   * Shows the preview of the Markdown export of the classes, and returns what was left checked
   * when it was confirmed. `wanted` stands for the choice of the previous export. Used by the
   * integration tests.
   */
  async previewSourceBundle(nodeIds: string[], wanted?: ContextChoice): Promise<BundleChoice | undefined> {
    const graph = this.scannedGraph();
    const files = collectSourceFiles(graph, nodeIds);
    const sources = await readBundleSources(graph.root, files, graph);
    const context = await describeClassesOfFiles(graph, files, this.contextProvider);
    return chooseBundleContent(sources, { exportDate: new Date().toISOString().slice(0, 10), context }, 0, wanted);
  }

  private scannedGraph(): Graph {
    if (this.lastGraph === undefined) {
      throw new Error('The folder has not been scanned yet.');
    }
    return this.lastGraph;
  }

  /** Asks the webview to measure frame times while panning (spec §8). Used by the integration tests. */
  measurePerformance(): Promise<FrameStatistics[]> {
    return new Promise((resolve) => {
      this.pendingPerformanceMeasure = resolve;
      this.post({ type: 'measurePerformance' });
    });
  }

  dispose(): void {
    clearTimeout(this.rescanTimer);
    this.scanCancellation?.cancel();
    this.pendingExport?.reject(new Error('The diagram was closed'));
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.services.onDidDispose(this);
  }

  private runScan(
    progress: vscode.Progress<{ message?: string; increment?: number }>,
    token: vscode.CancellationToken,
  ): Promise<ScanResult> {
    const settings = readSettings();
    const workerScript = vscode.Uri.joinPath(this.services.extensionUri, 'dist', 'parserWorker.js').fsPath;
    let lastReportedPercent = 0;
    progress.report({ message: `Listing files in ${path.basename(this.target.folder)}...` });

    return scanFolder({
      folder: this.target.folder,
      discovery: {
        maxDepth: this.target.depth,
        extensions: settings.extensions,
        exclude: settings.exclude,
      },
      parseFiles: createWorkerParseFunction(workerScript, {
        ignoredMacros: settings.ignoredMacros,
        maxFileSizeBytes: settings.maxFileSizeKB * 1024,
      }),
      isCancelled: () => token.isCancellationRequested,
      onProgress: (parsedFileCount, totalFileCount) => {
        const percent = Math.floor((parsedFileCount / Math.max(1, totalFileCount)) * 100);
        progress.report({ message: `Parsing ${parsedFileCount} / ${totalFileCount} files`, increment: percent - lastReportedPercent });
        lastReportedPercent = percent;
        this.post({ type: 'scanProgress', parsedFileCount, totalFileCount });
      },
    });
  }

  private async sendGraph(result: ScanResult): Promise<void> {
    const settings = readSettings();
    const savedFile = await this.stateStore.read();
    let savedState: SavedDiagramState | undefined;
    if (savedFile !== undefined) {
      // The scan information is only needed by the host; the webview gets the rest.
      const { scan: _scan, ...state } = savedFile;
      savedState = state;
    }
    this.post({
      type: 'graph',
      graph: result.graph,
      report: result.report,
      savedState,
      settings: {
        maxMembersInAutoMode: settings.maxMembersInAutoMode,
        structuralRelations: settings.structuralRelations,
      },
    });
  }

  private handleMessage(message: WebviewToHostMessage): void {
    switch (message.type) {
      case 'ready':
        this.isWebviewReady = true;
        if (this.pendingGraphMessage !== undefined) {
          void this.webviewPanel.webview.postMessage(this.pendingGraphMessage);
          this.pendingGraphMessage = undefined;
        }
        return;
      case 'openSource': {
        const relativePath = this.lastGraph?.files[message.file];
        if (relativePath !== undefined) {
          void this.openSourceFile(relativePath, message.line);
        }
        return;
      }
      case 'saveState':
        this.stateStore.write(message.state, this.target.depth).catch((error: unknown) => {
          this.services.output.appendLine(`Could not save the diagram arrangement: ${String(error)}`);
        });
        return;
      case 'rescan':
        void this.scan();
        return;
      case 'startExport':
        void vscode.commands.executeCommand('classScanner.exportDiagram');
        return;
      case 'showReport':
        this.services.output.show(true);
        return;
      case 'changeDepth':
        void vscode.commands.executeCommand('classScanner.changeDepth');
        return;
      case 'exportResult':
        this.pendingExport?.resolve(message.data);
        this.pendingExport = undefined;
        return;
      case 'exportFailed':
        this.pendingExport?.reject(new Error(message.message));
        this.pendingExport = undefined;
        return;
      case 'selectionResult':
        this.pendingSelectionRequest?.(message.nodeIds);
        this.pendingSelectionRequest = undefined;
        return;
      case 'classContextResult':
        this.pendingClassContextRequest?.(message.context);
        this.pendingClassContextRequest = undefined;
        return;
      case 'copyToClipboard':
        void vscode.env.clipboard.writeText(message.text).then(() => {
          void vscode.window.showInformationMessage(`classScanner: ${message.description} copied to the clipboard.`);
        });
        return;
      case 'exportSources':
        this.exportSources(message.nodeIds, message.format).catch((error: unknown) => {
          void vscode.window.showErrorMessage(`classScanner: the export failed. ${String(error)}`);
        });
        return;
      case 'saveIsolation':
        void this.saveIsolation(message.snapshot, message.suggestedName);
        return;
      case 'loadIsolation':
        void this.sendSavedIsolation();
        return;
      case 'readMarkdownFiles':
        void this.sendMarkdownFiles(message.uris);
        return;
      case 'requestChanges':
        void this.sendChanges(message.reference);
        return;
      case 'requestPreciseCalls':
        void this.sendPreciseCalls(message.classIds);
        return;
      case 'performanceResult':
        this.pendingPerformanceMeasure?.(message.statistics);
        this.pendingPerformanceMeasure = undefined;
        return;
      case 'diagramShown':
        this.services.onDiagramShown({ visibleNodeCount: message.visibleNodeCount, layoutDurationMs: message.layoutDurationMs });
        return;
      case 'error':
        this.services.output.appendLine(`Webview error: ${message.message}${message.stack ? `\n${message.stack}` : ''}`);
        this.services.onWebviewError(message.message);
        return;
    }
  }

  /** Opens a file of the last graph in the editor, at a 1-based line (spec §4.6). */
  async openSourceFile(relativePath: string, line: number): Promise<void> {
    if (this.lastGraph === undefined) {
      return;
    }
    const uri = vscode.Uri.file(path.join(this.lastGraph.root, relativePath));
    const position = new vscode.Position(Math.max(0, line - 1), 0);
    // In that column VS Code shows the tab the file already has, or a preview tab that the
    // next file replaces: a file is never opened twice there.
    await vscode.window.showTextDocument(uri, {
      viewColumn: this.columnToOpenIn(),
      selection: new vscode.Range(position, position),
      preview: true,
    });
  }

  /**
   * The editor column in which the diagram shows files: always the same one (sourceColumn.ts).
   *
   * `ViewColumn.Beside` cannot be used in general: it means "beside the active editor", and
   * after a first file was opened the active editor is that file, so the next one would open
   * in a third column, and so on. It is only used while VS Code has not told yet in which
   * column the diagram is.
   */
  private columnToOpenIn(): vscode.ViewColumn {
    const diagramColumn = this.webviewPanel.viewColumn;
    if (diagramColumn === undefined) {
      return vscode.ViewColumn.Beside;
    }
    const existingColumns = vscode.window.tabGroups.all.map((group) => group.viewColumn);
    return chooseSourceColumn(diagramColumn, existingColumns);
  }

  private post(message: HostToWebviewMessage): void {
    if (message.type === 'graph') {
      this.lastGraph = message.graph;
      if (!this.isWebviewReady) {
        this.pendingGraphMessage = message;
        return;
      }
    }
    void this.webviewPanel.webview.postMessage(message);
  }
}

function panelTitle(folder: string): string {
  return `Classes: ${path.basename(folder)}`;
}

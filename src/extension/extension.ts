// Entry point of the extension: registers the commands and keeps track of the open diagrams.
//
// There is one diagram panel per scanned folder. Scanning a folder that
// already has a panel reveals it and scans again. The "active" panel is the
// one the Rescan and Export commands apply to.

import path from 'node:path';
import * as vscode from 'vscode';
import { ExportFormat, ExportScope, FrameStatistics } from '../shared/messages';
import { SchemaDetail } from '../shared/savedState';
import { DIAGRAM_VIEW_TYPE, DiagramPanel, PanelServices, ScanTarget } from './diagramPanel';
import { readSettings } from './configuration';
import { generateMarkdownOfResources, writeMarkdownOfResources } from './explorerExportFlow';
import { comparablePath } from './pathComparison';
import { DiagramSource, RegeneratedExport, regenerateExports, regenerateMarkdownOfResources } from './regenerateFlow';
import { BundleChoice, ContextChoice, NO_CONTEXT_CHOICE } from './sourceBundlePreview';
import { runExportFlow } from './exportFlow';
import { PreciseCallsResult } from './preciseCalls';
import { ArchiveLayout } from './sourceArchive';
import { BundleResult } from './sourceBundleWriter';
import { StateStore } from './stateStore';

const LAST_DEPTH_KEY = 'classScanner.lastDepth';
const MARKDOWN_CONTEXT_KEY = 'classScanner.markdownContextChoice';
const ACTIVE_CONTEXT_KEY = 'classScanner.diagramIsActive';

/** Returned by `activate`, for the integration tests. */
export interface ClassScannerApi {
  onDiagramShown: vscode.Event<{ visibleNodeCount: number; layoutDurationMs: number }>;
  onWebviewError: vscode.Event<string>;
  scanFolder(folder: string, depth: number): Promise<void>;
  /** Export data of the active diagram: base64 PNG or SVG text. */
  exportActiveDiagram(format: ExportFormat, scope: ExportScope, scale: number, schemaDetail?: SchemaDetail): Promise<string>;
  measureActiveDiagramPerformance(): Promise<FrameStatistics[]>;
  /** Saves the sources of the given classes of the active diagram; returns the number of files. */
  exportActiveDiagramSources(nodeIds: string[], layout: ArchiveLayout, targetPath: string): Promise<number>;
  /** Saves the sources of the given classes of the active diagram as Markdown files for a language model. */
  exportActiveDiagramSourceBundle(nodeIds: string[], targetPath: string): Promise<BundleResult>;
  /**
   * Shows the preview of that export, and returns what is left checked when it is confirmed.
   * `wanted` stands for the choice of the previous export: the schema and the interface start unchecked without it.
   */
  previewActiveDiagramSourceBundle(nodeIds: string[], wanted?: ContextChoice): Promise<BundleChoice | undefined>;
  /** Writes in a folder the Markdown files of files and folders, as the right-click menu of the explorer does. */
  exportExplorerSourceBundle(paths: string[], targetFolder: string): Promise<BundleResult>;
  /**
   * Generates again, in place, the exports of folders, with their subfolders, and of Markdown
   * files, as the right-click menu of the explorer does. With `withoutOpenDiagrams`, as if no
   * diagram was open: the folders of the diagrams are scanned again.
   */
  regenerateSourceBundles(paths: string[], withoutOpenDiagrams?: boolean): Promise<RegeneratedExport[]>;
  /** Opens a file of the active diagram in the editor, as the diagram does. */
  openActiveDiagramSource(relativePath: string, line: number): Promise<void>;
  /** The qualified names of the classes selected in the active diagram. */
  activeDiagramSelection(): Promise<string[]>;
  /** What the C++ language extension answers about the methods of classes of the active diagram (spec §3.3). */
  activeDiagramPreciseCalls(classIds: string[]): Promise<PreciseCallsResult>;
}

/** The state VS Code keeps for a panel across restarts (set by the webview with `setState`). */
interface PersistedPanelState {
  folder?: string;
  depth?: number;
}

export function activate(context: vscode.ExtensionContext): ClassScannerApi {
  const output = vscode.window.createOutputChannel('classScanner');
  const panels = new Map<string, DiagramPanel>();
  let activePanel: DiagramPanel | undefined;
  const diagramShown = new vscode.EventEmitter<{ visibleNodeCount: number; layoutDurationMs: number }>();
  const webviewError = new vscode.EventEmitter<string>();

  const setActivePanel = (panel: DiagramPanel | undefined) => {
    activePanel = panel;
    void vscode.commands.executeCommand('setContext', ACTIVE_CONTEXT_KEY, panel !== undefined);
  };

  const services: PanelServices = {
    extensionUri: context.extensionUri,
    createStateStore: (folder) => {
      const workspace = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(folder));
      const legacyStorage = workspace ? path.join(workspace.uri.fsPath, '.classscanner') : context.globalStorageUri.fsPath;
      return new StateStore(folder, legacyStorage);
    },
    // Like the last depth, kept by VS Code for the user, whatever the folder: it is a habit, not a property of a project.
    markdownContextChoice: {
      read: () => context.globalState.get<ContextChoice>(MARKDOWN_CONTEXT_KEY, NO_CONTEXT_CHOICE),
      save: (choice) => context.globalState.update(MARKDOWN_CONTEXT_KEY, choice),
    },
    output,
    onDidBecomeActive: (panel) => setActivePanel(panel),
    onDidDispose: (panel) => {
      panels.delete(panelKey(panel.folder));
      if (activePanel === panel) {
        setActivePanel(undefined);
      }
    },
    onDiagramShown: (info) => diagramShown.fire(info),
    onWebviewError: (message) => webviewError.fire(message),
  };

  /** The open diagram whose files are relative to this folder: it knows their classes and what uses them. */
  const findDiagram = (root: string): DiagramSource | undefined => {
    for (const panel of panels.values()) {
      const graph = panel.graph;
      if (graph !== undefined && comparablePath(graph.root) === comparablePath(root)) {
        return { graph, contextProvider: panel.contextProvider };
      }
    }
    return undefined;
  };
  const regenerationServices = { extensionUri: context.extensionUri, output, findDiagram };

  /** What a command of the right-click menu of the explorer applies to: every selected entry, or the one under the pointer. */
  const explorerResources = (clicked?: vscode.Uri, selected?: vscode.Uri[]): vscode.Uri[] =>
    selected !== undefined && selected.length > 0 ? selected : clicked === undefined ? [] : [clicked];

  const openDiagram = async (target: ScanTarget): Promise<void> => {
    let panel = panels.get(panelKey(target.folder));
    if (panel === undefined) {
      panel = DiagramPanel.create(target, services);
      panels.set(panelKey(target.folder), panel);
    } else {
      panel.reveal();
    }
    setActivePanel(panel);
    await panel.scan(target.depth);
  };

  context.subscriptions.push(
    output,
    diagramShown,
    webviewError,
    vscode.commands.registerCommand('classScanner.scanFolder', async (uri?: vscode.Uri) => {
      const folder = uri?.fsPath ?? (await pickFolder());
      if (folder === undefined) {
        return;
      }
      // A folder that was already scanned keeps its depth: it is asked only the first time
      // (spec §2.2). "Change Scan Depth" changes it afterwards.
      const savedState = await services.createStateStore(folder).read();
      const depth = savedState?.scan.depth ?? (await askDepth(context, undefined));
      if (depth === undefined) {
        return;
      }
      await openDiagram({ folder, depth });
    }),
    vscode.commands.registerCommand('classScanner.changeDepth', async () => {
      if (activePanel === undefined) {
        void vscode.window.showInformationMessage('classScanner: open a diagram first.');
        return;
      }
      const depth = await askDepth(context, activePanel.depth);
      if (depth !== undefined) {
        await activePanel.scan(depth);
      }
    }),
    vscode.commands.registerCommand('classScanner.rescan', async () => {
      if (activePanel === undefined) {
        void vscode.window.showInformationMessage('classScanner: open a diagram first.');
        return;
      }
      await activePanel.scan();
    }),
    vscode.commands.registerCommand('classScanner.exportDiagram', async () => {
      if (activePanel === undefined) {
        void vscode.window.showInformationMessage('classScanner: open a diagram first.');
        return;
      }
      try {
        await runExportFlow(activePanel);
      } catch (error) {
        void vscode.window.showErrorMessage(`classScanner: the export failed. ${String(error)}`);
      }
    }),
    // The right-click menu of the explorer: `clicked` is the entry under the pointer, and
    // `selected` every selected entry when the click is on one of them (spec §4.7).
    vscode.commands.registerCommand('classScanner.generateMarkdown', async (clicked?: vscode.Uri, selected?: vscode.Uri[]) => {
      const resources = explorerResources(clicked, selected);
      if (resources.length === 0) {
        void vscode.window.showInformationMessage('classScanner: right-click files or folders in the explorer to generate Markdown files from them.');
        return;
      }
      try {
        await generateMarkdownOfResources(resources, { extensionUri: context.extensionUri, output });
      } catch (error) {
        void vscode.window.showErrorMessage(`classScanner: the Markdown files could not be generated. ${String(error)}`);
      }
    }),
    vscode.commands.registerCommand('classScanner.regenerateMarkdown', async (clicked?: vscode.Uri, selected?: vscode.Uri[]) => {
      const resources = explorerResources(clicked, selected);
      if (resources.length === 0) {
        void vscode.window.showInformationMessage('classScanner: right-click a folder of Markdown files generated by classScanner, or one of these files, in the explorer.');
        return;
      }
      try {
        const emptyMessage = 'classScanner: no Markdown file generated by classScanner was found in what is selected.';
        await regenerateMarkdownOfResources(resources, regenerationServices, emptyMessage);
      } catch (error) {
        void vscode.window.showErrorMessage(`classScanner: the Markdown files could not be generated again. ${String(error)}`);
      }
    }),
    // From the command palette, or a keyboard shortcut of the user: every export of the workspace.
    vscode.commands.registerCommand('classScanner.regenerateAllMarkdown', async () => {
      const workspaceFolders = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri);
      if (workspaceFolders.length === 0) {
        void vscode.window.showInformationMessage('classScanner: open the folder that holds the Markdown files generated by classScanner first.');
        return;
      }
      try {
        const emptyMessage = 'classScanner: no Markdown file generated by classScanner was found in the folders of the workspace.';
        await regenerateMarkdownOfResources(workspaceFolders, regenerationServices, emptyMessage);
      } catch (error) {
        void vscode.window.showErrorMessage(`classScanner: the Markdown files could not be generated again. ${String(error)}`);
      }
    }),
    // From the editor to the diagram: shows the class under the cursor (spec §4.6).
    vscode.commands.registerCommand('classScanner.showInDiagram', () => {
      const editor = vscode.window.activeTextEditor;
      if (editor === undefined || editor.document.uri.scheme !== 'file') {
        void vscode.window.showInformationMessage('classScanner: open a C++ file and place the cursor in a class first.');
        return;
      }
      const filePath = editor.document.uri.fsPath;
      const line = editor.selection.active.line + 1;
      // The diagram used last comes first: a file can be part of several diagrams.
      const candidates = [activePanel, ...panels.values()].filter((panel): panel is DiagramPanel => panel !== undefined);
      const isShown = candidates.some((panel) => panel.revealSource(filePath, line));
      if (!isShown) {
        const reason = panels.size === 0 ? 'scan the folder of this file first.' : 'this file is not part of an open diagram.';
        void vscode.window.showInformationMessage(`classScanner: ${reason}`);
      }
    }),
    // Restores the diagrams that were open when VS Code was closed: they are scanned again (spec §2.1).
    vscode.window.registerWebviewPanelSerializer(DIAGRAM_VIEW_TYPE, {
      async deserializeWebviewPanel(webviewPanel: vscode.WebviewPanel, state: PersistedPanelState | undefined) {
        if (state?.folder === undefined) {
          webviewPanel.dispose();
          return;
        }
        const target: ScanTarget = { folder: state.folder, depth: state.depth ?? -1 };
        const panel = new DiagramPanel(webviewPanel, target, services);
        panels.set(panelKey(target.folder), panel);
        await panel.scan();
      },
    }),
  );

  return {
    onDiagramShown: diagramShown.event,
    onWebviewError: webviewError.event,
    scanFolder: (folder, depth) => openDiagram({ folder, depth }),
    exportActiveDiagram: (format, scope, scale, schemaDetail) => {
      if (activePanel === undefined) {
        return Promise.reject(new Error('No active diagram'));
      }
      return activePanel.requestExport(format, scope, scale, schemaDetail);
    },
    measureActiveDiagramPerformance: () => {
      if (activePanel === undefined) {
        return Promise.reject(new Error('No active diagram'));
      }
      return activePanel.measurePerformance();
    },
    exportActiveDiagramSources: (nodeIds, layout, targetPath) => {
      if (activePanel === undefined) {
        return Promise.reject(new Error('No active diagram'));
      }
      return activePanel.writeSourceArchive(nodeIds, layout, targetPath);
    },
    exportActiveDiagramSourceBundle: (nodeIds, targetPath) => {
      if (activePanel === undefined) {
        return Promise.reject(new Error('No active diagram'));
      }
      return activePanel.writeSourceBundle(nodeIds, targetPath);
    },
    previewActiveDiagramSourceBundle: (nodeIds, wanted) => {
      if (activePanel === undefined) {
        return Promise.reject(new Error('No active diagram'));
      }
      return activePanel.previewSourceBundle(nodeIds, wanted);
    },
    exportExplorerSourceBundle: (paths, targetFolder) =>
      writeMarkdownOfResources(paths.map((filePath) => vscode.Uri.file(filePath)), targetFolder, { extensionUri: context.extensionUri, output }),
    regenerateSourceBundles: (paths, withoutOpenDiagrams) =>
      regenerateExports(paths, withoutOpenDiagrams === true ? { ...regenerationServices, findDiagram: () => undefined } : regenerationServices),
    openActiveDiagramSource: (relativePath, line) => {
      if (activePanel === undefined) {
        return Promise.reject(new Error('No active diagram'));
      }
      return activePanel.openSourceFile(relativePath, line);
    },
    activeDiagramSelection: () => {
      if (activePanel === undefined) {
        return Promise.reject(new Error('No active diagram'));
      }
      return activePanel.requestSelection();
    },
    activeDiagramPreciseCalls: (classIds) => {
      if (activePanel === undefined) {
        return Promise.reject(new Error('No active diagram'));
      }
      return activePanel.collectPreciseCalls(classIds);
    },
  };
}

export function deactivate(): void {
  // Panels and workers are disposed through context.subscriptions and panel disposal.
}

/** Windows paths are case-insensitive, so the panel key ignores case there. */
function panelKey(folder: string): string {
  return process.platform === 'win32' ? folder.toLowerCase() : folder;
}

async function pickFolder(): Promise<string | undefined> {
  const selection = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    canSelectMany: false,
    defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
    openLabel: 'Scan Folder',
  });
  return selection?.[0]?.fsPath;
}

/** Asks for the scan depth, prefilled with the depth of the diagram or the last value used (spec §2.2). */
async function askDepth(context: vscode.ExtensionContext, currentDepth: number | undefined): Promise<number | undefined> {
  const lastDepth = currentDepth ?? context.globalState.get<number>(LAST_DEPTH_KEY) ?? readSettings().maxDepth;
  const answer = await vscode.window.showInputBox({
    title: 'Scan depth',
    prompt: '0 scans only the files in the folder, N goes N levels of subfolders deep, -1 is unlimited.',
    value: String(lastDepth),
    validateInput: (value) => (/^-?\d+$/.test(value.trim()) && Number(value) >= -1 ? undefined : 'Enter -1 or a positive whole number.'),
  });
  if (answer === undefined) {
    return undefined;
  }
  const depth = Number(answer.trim());
  await context.globalState.update(LAST_DEPTH_KEY, depth);
  return depth;
}

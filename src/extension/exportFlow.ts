// The "Export Diagram" command flow (spec §4.7): choose what to export, let
// the webview produce it, then save it where the user wants (or copy it).

import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import { ExportFormat, ExportScope } from '../shared/messages';
import { SchemaDetail, SchemaMemberLevel } from '../shared/savedState';
import { DiagramPanel } from './diagramPanel';

/** An entry of the list of exports. A separator, which only titles a group of entries, has nothing to run. */
interface ExportChoice extends vscode.QuickPickItem {
  run?: (panel: DiagramPanel) => Promise<void>;
}

/**
 * The exports, in groups, each entry named after what it produces. The exports of source files
 * are built by the host itself (sourceExportFlow.ts); the others by the webview.
 */
const EXPORT_CHOICES: ExportChoice[] = [
  separator('Markdown for an LLM'),
  {
    label: 'Generate Markdown files from the selected classes',
    description: 'Their sources and headers, in full',
    run: async (panel) => panel.exportSources(await panel.requestSelection(), 'markdown'),
  },
  {
    label: 'Generate Markdown files from a saved list of files',
    description: 'The files of an earlier generation, as they are now',
    run: (panel) => panel.exportSavedSourceList(),
  },
  separator('Archive'),
  {
    label: 'Export the sources and headers of the selected classes as a .zip',
    run: async (panel) => panel.exportSources(await panel.requestSelection(), 'zip'),
  },
  separator('Schema for an LLM'),
  { label: 'Schema of the selected classes', description: 'Compact text', run: (panel) => exportSchema(panel, 'selection') },
  { label: 'Schema of the visible classes', description: 'Compact text', run: (panel) => exportSchema(panel, 'diagram') },
  separator('Image'),
  { label: 'PNG: current view', run: (panel) => exportImage(panel, 'png', 'view') },
  { label: 'PNG: whole diagram', run: (panel) => exportImage(panel, 'png', 'diagram') },
  { label: 'SVG: whole diagram', description: 'Selectable text', run: (panel) => exportImage(panel, 'svg', 'diagram') },
  { label: 'SVG: selected classes', description: 'Selectable text', run: (panel) => exportImage(panel, 'svg', 'selection') },
];

function separator(label: string): ExportChoice {
  return { label, kind: vscode.QuickPickItemKind.Separator };
}

const SCALE_CHOICES = ['1', '2', '4'];

export async function runExportFlow(panel: DiagramPanel): Promise<void> {
  const choice = await vscode.window.showQuickPick(EXPORT_CHOICES, { title: 'Export Diagram' });
  if (choice?.run !== undefined) {
    await choice.run(panel);
  }
}

async function exportImage(panel: DiagramPanel, format: ExportFormat, scope: ExportScope): Promise<void> {
  let scale = 1;
  if (format === 'png') {
    const scaleText = await vscode.window.showQuickPick(SCALE_CHOICES, { title: 'Scale factor of the image' });
    if (scaleText === undefined) {
      return;
    }
    scale = Number(scaleText);
  }
  const data = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'classScanner: rendering the export...' },
    () => panel.requestExport(format, scope, scale),
  );
  const content = format === 'png' ? Buffer.from(data, 'base64') : Buffer.from(data, 'utf8');
  const filters: Record<string, string[]> = format === 'png' ? { 'PNG image': ['png'] } : { 'SVG image': ['svg'] };
  await saveToFile(panel, content, `${path.basename(panel.folder)}-classes.${format}`, filters);
}

async function exportSchema(panel: DiagramPanel, scope: ExportScope): Promise<void> {
  const destination = await vscode.window.showQuickPick(['Copy to the clipboard', 'Save as a Markdown file'], {
    title: 'Schema for an LLM',
  });
  if (destination === undefined) {
    return;
  }
  const schemaDetail = await askSchemaDetail();
  if (schemaDetail === undefined) {
    return;
  }
  const text = await panel.requestExport('schema', scope, 1, schemaDetail);
  if (destination.startsWith('Copy')) {
    await vscode.env.clipboard.writeText(text);
    void vscode.window.showInformationMessage('classScanner: schema copied to the clipboard.');
    return;
  }
  // A Markdown code block keeps the indentation when the file is shown or pasted elsewhere.
  const markdown = '```text\n' + text + '```\n';
  await saveToFile(panel, Buffer.from(markdown, 'utf8'), `${path.basename(panel.folder)}-schema.md`, { Markdown: ['md'] });
}

interface MemberLevelChoice extends vscode.QuickPickItem {
  members: SchemaMemberLevel;
}

const MEMBER_LEVEL_CHOICES: MemberLevelChoice[] = [
  { label: 'All members', members: 'all' },
  { label: 'Without private members', description: 'Shorter', members: 'nonPrivate' },
  { label: 'Public members only', description: 'Shorter', members: 'public' },
  { label: 'Classes and relations only', description: 'Shortest', members: 'none' },
];

/** Asks how much detail the schema contains: less detail makes a shorter prompt (spec §4.7). */
async function askSchemaDetail(): Promise<SchemaDetail | undefined> {
  const level = await vscode.window.showQuickPick(MEMBER_LEVEL_CHOICES, { title: 'Schema for an LLM: members to list' });
  if (level === undefined) {
    return undefined;
  }
  const locations = await vscode.window.showQuickPick(['With file locations', 'Without file locations'], {
    title: 'Schema for an LLM: file and line of each class',
  });
  if (locations === undefined) {
    return undefined;
  }
  return { members: level.members, includeLocations: locations.startsWith('With file') };
}

async function saveToFile(panel: DiagramPanel, content: Buffer, defaultName: string, filters: Record<string, string[]>): Promise<void> {
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? panel.folder;
  const target = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(path.join(workspaceFolder, defaultName)),
    filters,
  });
  if (target === undefined) {
    return;
  }
  await writeFile(target.fsPath, content);
  void vscode.window.showInformationMessage(`classScanner: exported to ${target.fsPath}`);
}

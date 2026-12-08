// The "Export Diagram" command flow (spec §4.7): choose what to export, let
// the webview produce it, then save it where the user wants (or copy it).

import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import { ExportFormat, ExportScope } from '../shared/messages';
import { SchemaDetail, SchemaMemberLevel } from '../shared/savedState';
import { DiagramPanel } from './diagramPanel';

/**
 * `sources` and `savedSources` are the exports of source files, which the host builds itself
 * (sourceExportFlow.ts): those of the selected classes, and those of a list saved by an earlier export.
 */
interface ExportChoice extends vscode.QuickPickItem {
  format: ExportFormat | 'sources' | 'savedSources';
  scope: ExportScope;
}

const EXPORT_CHOICES: ExportChoice[] = [
  { label: 'PNG: current view', format: 'png', scope: 'view' },
  { label: 'PNG: whole diagram', format: 'png', scope: 'diagram' },
  { label: 'SVG: whole diagram', description: 'Selectable text', format: 'svg', scope: 'diagram' },
  { label: 'SVG: selected classes', description: 'Selectable text', format: 'svg', scope: 'selection' },
  { label: 'Schema for an LLM: selected classes', description: 'Compact text', format: 'schema', scope: 'selection' },
  { label: 'Schema for an LLM: visible classes', description: 'Compact text', format: 'schema', scope: 'diagram' },
  { label: 'Sources of the selected classes', description: 'A .zip archive, or Markdown for an LLM', format: 'sources', scope: 'selection' },
  { label: 'Sources as Markdown: a saved list of files', description: 'The files of an earlier export, as they are now', format: 'savedSources', scope: 'selection' },
];

const SCALE_CHOICES = ['1', '2', '4'];

export async function runExportFlow(panel: DiagramPanel): Promise<void> {
  const choice = await vscode.window.showQuickPick(EXPORT_CHOICES, { title: 'Export Diagram' });
  if (choice === undefined) {
    return;
  }
  if (choice.format === 'sources') {
    await panel.exportSources(await panel.requestSelection());
  } else if (choice.format === 'savedSources') {
    await panel.exportSavedSourceList();
  } else if (choice.format === 'schema') {
    await exportSchema(panel, choice.scope);
  } else {
    await exportImage(panel, choice.format, choice.scope);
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

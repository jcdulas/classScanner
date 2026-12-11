// What the extension host asks the user for the isolations of a diagram (spec §4.6): the name
// of an isolation to save, the saved isolation to show again, to rename or to delete, and the
// Markdown files whose classes to isolate. The webview holds the isolation itself.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import { IsolationSnapshot, SavedIsolation } from '../shared/savedState';
import { IsolationStore, MAX_SAVED_ISOLATIONS } from './isolationStore';
import { countOf } from './sourceBundleFile';

/** Asks for the name of the isolation, then saves it for the scanned folder. */
export async function saveIsolation(scannedFolder: string, snapshot: IsolationSnapshot, suggestedName: string): Promise<void> {
  const name = await askIsolationName('Save the isolation', suggestedName);
  if (name === undefined) {
    return;
  }
  await new IsolationStore(scannedFolder).save({ ...snapshot, name, savedAt: new Date().toISOString() });
  void vscode.window.showInformationMessage(`classScanner: isolation "${name}" saved (${countOf(snapshot.classIds.length, 'class')}).`);
}

/** What the user asked for in the list of saved isolations. */
interface IsolationAction {
  kind: 'load' | 'rename' | 'delete';
  isolation: SavedIsolation;
}

interface IsolationItem extends vscode.QuickPickItem {
  isolation: SavedIsolation;
}

/** The buttons at the end of each line of the list. */
const RENAME_BUTTON: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('edit'), tooltip: 'Rename' };
const DELETE_BUTTON: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('trash'), tooltip: 'Delete' };

/**
 * Lets the user choose one of the isolations saved for the scanned folder. The list also
 * renames and deletes them, with a button on each line; it is then shown again.
 */
export async function chooseSavedIsolation(scannedFolder: string): Promise<SavedIsolation | undefined> {
  const store = new IsolationStore(scannedFolder);
  let isolations = await store.read();
  if (isolations.length === 0) {
    void vscode.window.showInformationMessage(
      'classScanner: no isolation is saved for this folder yet. Isolate a class, then right-click the diagram and choose "Save isolation".',
    );
    return undefined;
  }
  while (isolations.length > 0) {
    const action = await pickIsolationAction(isolations);
    if (action === undefined) {
      return undefined;
    }
    if (action.kind === 'load') {
      return action.isolation;
    }
    if (action.kind === 'rename') {
      const newName = await askIsolationName('Rename the isolation', action.isolation.name);
      if (newName !== undefined && newName !== action.isolation.name) {
        await store.rename(action.isolation.name, newName);
      }
    } else if (await confirmsDeletion(action.isolation)) {
      await store.remove(action.isolation.name);
    }
    isolations = await store.read();
  }
  return undefined;
}

/** Shows the list of the saved isolations: Enter loads one, the buttons of a line rename or delete it. */
function pickIsolationAction(isolations: SavedIsolation[]): Promise<IsolationAction | undefined> {
  return new Promise((resolve) => {
    const quickPick = vscode.window.createQuickPick<IsolationItem>();
    let action: IsolationAction | undefined;
    quickPick.title = 'Load a saved isolation';
    quickPick.placeholder = 'Enter shows the isolation. The buttons at the end of a line rename or delete it.';
    quickPick.items = isolations.map((isolation) => ({
      label: isolation.name,
      description: `${countOf(isolation.classIds.length, 'class')}, saved on ${isolation.savedAt.slice(0, 10)}`,
      buttons: [RENAME_BUTTON, DELETE_BUTTON],
      isolation,
    }));
    quickPick.onDidTriggerItemButton((event) => {
      action = { kind: event.button === RENAME_BUTTON ? 'rename' : 'delete', isolation: event.item.isolation };
      quickPick.hide();
    });
    quickPick.onDidAccept(() => {
      const chosen = quickPick.selectedItems[0];
      if (chosen !== undefined) {
        action = { kind: 'load', isolation: chosen.isolation };
        quickPick.hide();
      }
    });
    quickPick.onDidHide(() => {
      quickPick.dispose();
      resolve(action);
    });
    quickPick.show();
  });
}

/** A deleted isolation cannot be brought back: the user confirms. */
async function confirmsDeletion(isolation: SavedIsolation): Promise<boolean> {
  const answer = await vscode.window.showWarningMessage(`Delete the saved isolation "${isolation.name}"?`, { modal: true }, 'Delete');
  return answer === 'Delete';
}

/** Asks for the name of an isolation. Undefined when the user gave none. */
async function askIsolationName(title: string, suggestedName: string): Promise<string | undefined> {
  const answer = await vscode.window.showInputBox({
    title,
    prompt: `Name of the isolation. An isolation saved under the same name is replaced; the last ${MAX_SAVED_ISOLATIONS} are kept.`,
    value: suggestedName,
    validateInput: (value) => (value.trim() === '' ? 'Enter a name.' : undefined),
  });
  return answer?.trim();
}

/**
 * The texts of Markdown files: those given by their URIs, which were dropped on the diagram, or
 * without URIs those that the user chooses in a dialog. Undefined when the user chose nothing.
 */
export async function readMarkdownFiles(uris: string[] | undefined, dialogFolder: string): Promise<string[] | undefined> {
  const chosen = uris === undefined ? await askMarkdownFiles(dialogFolder) : uris.map((uri) => vscode.Uri.parse(uri));
  if (chosen === undefined) {
    return undefined;
  }
  // The URIs come from the webview: only local Markdown files are read.
  const markdownFiles = chosen.filter((uri) => uri.scheme === 'file' && path.extname(uri.fsPath).toLowerCase() === '.md');
  return Promise.all(markdownFiles.map((uri) => readFile(uri.fsPath, 'utf8')));
}

function askMarkdownFiles(dialogFolder: string): Thenable<vscode.Uri[] | undefined> {
  return vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: true,
    defaultUri: vscode.Uri.file(dialogFolder),
    filters: { Markdown: ['md'] },
    title: 'Markdown files generated by classScanner, whose classes to isolate',
    openLabel: 'Isolate their classes',
  });
}

// Integration tests, run inside a real VS Code by scripts/runIntegrationTests.mjs.
//
// They open the diagram of the fixture project, wait until the webview
// reports that the cards are on screen, and export images of the result to
// out/integration/ so that the rendering can be checked by eye.

import assert from 'node:assert/strict';
import { unzipSync } from 'fflate';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import type { ClassScannerApi } from '../../src/extension/extension';
import { StateStore } from '../../src/extension/stateStore';
import { ALL_RELATION_KINDS } from '../../src/shared/graphModel';
import { createDefaultState } from '../../src/shared/savedState';

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const OUTPUT_FOLDER = path.join(PROJECT_ROOT, 'out', 'integration');

export async function run(): Promise<void> {
  assert.equal(path.relative(path.join(OUTPUT_FOLDER, 'home'), homedir()), '', 'Use an isolated home for integration diagrams');
  const extension = vscode.extensions.getExtension<ClassScannerApi>('jcdulas.class-scanner');
  assert.ok(extension, 'The extension is installed');
  const api = await extension.activate();
  const webviewErrors: string[] = [];
  api.onWebviewError((message) => webviewErrors.push(message));
  await mkdir(OUTPUT_FOLDER, { recursive: true });

  await testFixtureProject(api);
  await testRescanOnSave(api);
  await testSyntheticProjectIfPresent(api);
  // Last, because it opens text editors next to the diagrams, which would change the frame times measured above.
  await testPairedFolders(api);
  await testPreciseCalls(api);

  assert.deepEqual(webviewErrors, [], 'The webview reported no error');
  console.log(`Integration tests passed on VS Code ${vscode.version}.`);
}

async function testFixtureProject(api: ClassScannerApi): Promise<void> {
  const folder = path.join(PROJECT_ROOT, 'test', 'fixtures', 'project');
  // A saved arrangement with every relation kind active and one card pinned to full:
  // it is loaded by the first scan, which also tests the persistence.
  const stateStore = new StateStore(folder);
  await stateStore.write(
    { ...createDefaultState(), activeRelations: [...ALL_RELATION_KINDS], displayModes: { 'geo::Scene': 'full' } },
    -1,
  );

  const shown = waitForEvent(api.onDiagramShown, 60_000);
  await api.scanFolder(folder, -1);
  const info = await shown;
  // 12 classes, minus the forward-declared `Canvas`, hidden by default.
  assert.equal(info.visibleNodeCount, 11);

  // Showing the diagram places the camera, which is saved one second later.
  await delay(2000);
  const saved = await stateStore.read();
  assert.ok(saved?.camera !== undefined, 'The camera was saved');
  assert.ok(Object.keys(saved?.positions.grouped ?? {}).length >= 11, 'The positions were saved');
  assert.equal(saved?.displayModes['geo::Scene'], 'full');

  await savePng(api, 'view', 1, 'fixture-view.png');
  await savePng(api, 'diagram', 1, 'fixture-diagram.png');
  const svg = await api.exportActiveDiagram('svg', 'diagram', 1);
  assert.match(svg, /<svg[^>]+>/);
  assert.match(svg, /Scene/);
  await writeFile(path.join(OUTPUT_FOLDER, 'fixture-diagram.svg'), svg);

  const schema = await api.exportActiveDiagram('schema', 'diagram', 1);
  assert.match(schema, /abstract class Shape/);
  assert.match(schema, /geo::Scene o-- geo::Layer \[\*\]/);
  await writeFile(path.join(OUTPUT_FOLDER, 'fixture-schema.txt'), schema);
  // The lightest schema: no members, no file locations.
  const lightSchema = await api.exportActiveDiagram('schema', 'diagram', 1, { members: 'none', includeLocations: false });
  assert.match(lightSchema, /\n  abstract class Shape\n/);
  assert.doesNotMatch(lightSchema, /shape\.h|origin: Point/);
  assert.ok(lightSchema.length < schema.length, 'The light schema is shorter');

  // Scene is declared in include/geometry/scene.h and its methods are defined in src/scene.cpp.
  for (const [layout, expectedNames] of [
    ['tree', ['include/geometry/scene.h', 'src/scene.cpp']],
    ['flat', ['scene.h', 'scene.cpp']],
  ] as const) {
    const zipPath = path.join(OUTPUT_FOLDER, `fixture-sources-${layout}.zip`);
    const fileCount = await api.exportActiveDiagramSources(['geo::Scene'], layout, zipPath);
    assert.equal(fileCount, 2);
    assert.deepEqual(Object.keys(unzipSync(await readFile(zipPath))).sort(), [...expectedNames].sort());
  }
  // The same two files as Markdown for a language model: listed with their class, and complete.
  const bundlePath = path.join(OUTPUT_FOLDER, 'fixture-sources.md');
  const bundle = await api.exportActiveDiagramSourceBundle(['geo::Scene'], bundlePath);
  assert.deepEqual(bundle.partPaths, [bundlePath]);
  assert.equal(bundle.exportedFileCount, 2);
  const bundleText = await readFile(bundlePath, 'utf8');
  // Paths are absolute and written with `/`, also on Windows, where the drive letter is in upper case.
  const rootPath = folder.split(path.sep).join('/').replace(/^[a-z]:/, (drive) => drive.toUpperCase());
  const sceneClass = `geo::Scene (class): ${rootPath}/include/geometry/scene.h line 10; methods defined in ${rootPath}/src/scene.cpp\n`;
  assert.ok(bundleText.includes(sceneClass), 'The Markdown export lists the class with the absolute paths of its files');
  assert.ok(bundleText.includes(`<document>\n<source>${rootPath}/src/scene.cpp</source>\n`), 'The document of a file starts with its absolute path');
  // For git patches, the path is relative to the root of the repository of this project, or to the scanned folder without git.
  const hasPatchPath = ['test/fixtures/project/src/scene.cpp', 'src/scene.cpp'].some((patchPath) => bundleText.includes(`<patch_path>${patchPath}</patch_path>\n`));
  assert.ok(hasPatchPath, 'The document of a file gives its path for patches');
  const sceneSource = await readFile(path.join(folder, 'src', 'scene.cpp'), 'utf8');
  assert.ok(bundleText.includes(`<document_content>\n${sceneSource}</document_content>\n`), 'The Markdown export has the whole source file, unchanged');

  // An export made from the diagram starts with what the diagram knows about its classes.
  assert.ok(bundleText.includes('<class_schema>\n') && bundleText.includes('\n  class Scene'), 'The Markdown export has the schema of its classes');
  assert.ok(bundleText.includes('<class_interface>\n') && bundleText.includes('used by the rest of the code'), 'The Markdown export has the interface of its classes');
  assert.ok(bundleText.indexOf('<class_interface>') < bundleText.indexOf('<documents>'), 'The schema and the interface come before the source files');

  // The preview of that export is a list of VS Code with every file checked: Enter confirms it.
  // The schema and the interface are not checked, so that an export is its source files alone...
  const preview = api.previewActiveDiagramSourceBundle(['geo::Scene']);
  await delay(1000);
  await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
  const choice = await preview;
  assert.deepEqual(Array.from(choice?.paths ?? []).sort(), ['include/geometry/scene.h', 'src/scene.cpp']);
  assert.equal(choice?.context, undefined, 'The schema and the interface start unchecked');
  assert.deepEqual(choice?.contextChoice, { schema: false, interfaceText: false });
  // ... unless the user checked them in the previous export: here the interface.
  const previewAgain = api.previewActiveDiagramSourceBundle(['geo::Scene'], { schema: false, interfaceText: true });
  await delay(1000);
  await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
  const choiceAgain = await previewAgain;
  assert.equal(choiceAgain?.context?.schema, undefined);
  assert.ok(choiceAgain?.context?.interfaceText?.includes('used by the rest of the code'), 'The interface starts checked when the previous export had it');
  assert.deepEqual(choiceAgain?.contextChoice, { schema: false, interfaceText: true });

  // The same export from the explorer, without the diagram: a folder and a file of another folder.
  // The Markdown file takes the name of its folder, and lists the classes read from the files.
  const explorerFolder = path.join(OUTPUT_FOLDER, 'explorer-sources');
  await mkdir(explorerFolder, { recursive: true });
  const explorerBundle = await api.exportExplorerSourceBundle([path.join(folder, 'src'), path.join(folder, 'include', 'geometry', 'scene.h')], explorerFolder);
  assert.deepEqual(explorerBundle.partPaths, [path.join(explorerFolder, 'explorer-sources.md')]);
  assert.equal(explorerBundle.exportedFileCount, 3);
  const explorerText = await readFile(explorerBundle.partPaths[0], 'utf8');
  assert.ok(explorerText.includes(sceneClass), 'The export from the explorer lists the classes of its files');
  assert.ok(explorerText.includes(`<source>${rootPath}/src/renderer.h</source>`), 'A chosen folder gives all its source files');
  assert.ok(explorerText.includes('from files and folders chosen in the explorer of VS Code'), 'The export says where its files were chosen');
  assert.ok(!explorerText.includes('<class_schema>'), 'An export from the explorer has no schema: no diagram was asked');

  // Both exports are generated again in place, from their Markdown files alone: a folder, and one Markdown file.
  await writeFile(explorerBundle.partPaths[0], explorerText.replace('int shapeCount', 'int oldShapeCount'));
  const regenerated = await api.regenerateSourceBundles([explorerFolder, bundlePath]);
  assert.deepEqual(regenerated.map((regeneratedExport) => regeneratedExport.firstPartPath).sort(), [explorerBundle.partPaths[0], bundlePath].sort());
  for (const regeneratedExport of regenerated) {
    assert.equal(regeneratedExport.failure, undefined);
    assert.equal(regeneratedExport.lostContext, false);
    assert.deepEqual(regeneratedExport.missingFiles, []);
  }
  const explorerAgain = await readFile(explorerBundle.partPaths[0], 'utf8');
  assert.equal(explorerAgain, explorerText, 'The export of the explorer is generated again as it was, with the files as they are');
  // The diagram of these files is open: the schema and the interface are written again.
  const bundleAgain = await readFile(bundlePath, 'utf8');
  assert.equal(bundleAgain, bundleText, 'The export of the diagram is generated again with its schema and its interface');

  // The same without the diagram: the export tells which folder to scan and with which options
  // the schema was written, so the two texts come back as the diagram wrote them.
  assert.match(bundleText.split('\n')[1], /^<!-- classScanner class context: \{"scanFolder":.*"scanDepth":-1.*"relationKinds":\[.*\]\}\} -->$/);
  await writeFile(bundlePath, bundleText.replace('int shapeCount', 'int oldShapeCount').replace('geo::Scene o-- geo::Layer [*]', 'an old relation'));
  const withoutDiagram = await api.regenerateSourceBundles([bundlePath], true);
  assert.equal(withoutDiagram.length, 1);
  assert.equal(withoutDiagram[0].failure, undefined);
  assert.equal(withoutDiagram[0].lostContext, false, 'The schema and the interface do not need the diagram to be open');
  assert.equal(await readFile(bundlePath, 'utf8'), bundleText, 'The scan of the folder gives the texts that the diagram gave');

  // A folder is searched with its subfolders: both exports are found from the folder above them.
  const fromParentFolder = await api.regenerateSourceBundles([OUTPUT_FOLDER], true);
  const foundPaths = fromParentFolder.map((regeneratedExport) => regeneratedExport.firstPartPath);
  assert.ok(foundPaths.includes(bundlePath) && foundPaths.includes(explorerBundle.partPaths[0]), 'The exports of the subfolders are generated again too');
  assert.ok(fromParentFolder.every((regeneratedExport) => regeneratedExport.failure === undefined && !regeneratedExport.lostContext));
  assert.equal(await readFile(bundlePath, 'utf8'), bundleText);
  console.log(`Fixture project shown, layout in ${Math.round(info.layoutDurationMs)} ms.`);
}

/** Saving a C++ file of the scanned folder scans it again and shows the diagram again (spec §2.1). */
async function testRescanOnSave(api: ClassScannerApi): Promise<void> {
  const file = vscode.Uri.file(path.join(PROJECT_ROOT, 'test', 'fixtures', 'project', 'top.hpp'));
  const document = await vscode.workspace.openTextDocument(file);
  const originalText = document.getText();
  const replaceContent = async (target: vscode.TextDocument, text: string) => {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(target.uri, new vscode.Range(0, 0, target.lineCount, 0), text);
    await vscode.workspace.applyEdit(edit);
    assert.ok(await target.save());
  };
  const excluded = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(path.dirname(file.fsPath), 'build', 'generated.h')));
  const originalExcluded = excluded.getText();
  let scanCount = 0;
  const listener = api.onDiagramShown(() => scanCount++);
  try {
    await replaceContent(excluded, originalExcluded + '\n// save in an excluded folder\n');
    await delay(3000);
    assert.equal(scanCount, 0, 'Saving an excluded source does not rescan the diagram');
  } finally {
    listener.dispose();
    await replaceContent(excluded, originalExcluded);
  }
  const shown = waitForEvent(api.onDiagramShown, 30_000);
  try {
    await replaceContent(document, originalText + 'class AddedBySave {};\n');
    const info = await shown;
    // The new class is in the diagram: 11 visible classes became 12.
    assert.equal(info.visibleNodeCount, 12);
  } finally {
    const restored = waitForEvent(api.onDiagramShown, 30_000);
    await replaceContent(document, originalText);
    await restored;
  }
  console.log('Rescan on save: the diagram followed a saved file.');
}

/**
 * A folder under `src` is scanned together with its counterpart under `inc` (spec §2.2), and
 * the files opened from the diagram all go to one editor column (spec §4.6).
 */
async function testPairedFolders(api: ClassScannerApi): Promise<void> {
  const pairedProject = path.join(PROJECT_ROOT, 'test', 'fixtures', 'paired');
  const shown = waitForEvent(api.onDiagramShown, 60_000);
  await api.scanFolder(path.join(pairedProject, 'src', 'core'), -1);
  const info = await shown;
  // Engine and Timer are declared in inc/core: the scan of src/core alone would find no class.
  assert.equal(info.visibleNodeCount, 2);

  const zipPath = path.join(OUTPUT_FOLDER, 'paired-sources.zip');
  await api.exportActiveDiagramSources(['app::Engine'], 'tree', zipPath);
  assert.deepEqual(Object.keys(unzipSync(await readFile(zipPath))).sort(), ['inc/core/engine.h', 'src/core/engine.cpp']);

  // The first opening gives the focus to the new editor. The second one must reuse that
  // editor instead of opening the file again beside it.
  const header = path.join(pairedProject, 'inc', 'core', 'engine.h');
  await api.openActiveDiagramSource('inc/core/engine.h', 8);
  const groupCount = vscode.window.tabGroups.all.length;
  await api.openActiveDiagramSource('inc/core/engine.h', 11);
  assert.equal(countTabsShowing(header), 1, 'The header is open in one editor only');
  assert.equal(vscode.window.activeTextEditor?.selection.active.line, 10, 'The editor moved to the requested line');
  // The source file of the class goes to the same column as its header.
  await api.openActiveDiagramSource('src/core/engine.cpp', 7);
  assert.equal(countTabsShowing(path.join(pairedProject, 'src', 'core', 'engine.cpp')), 1);
  assert.equal(vscode.window.tabGroups.all.length, groupCount, 'No editor column was added');

  // The editor column is now moved to the left of the diagram, which leaves no column on the
  // right of the diagram: files must open in that column, not in a new one.
  await vscode.commands.executeCommand('workbench.action.moveActiveEditorGroupLeft');
  // The diagram learns its new column from an event of VS Code.
  await delay(500);
  const codeColumn = columnsShowing(path.join(pairedProject, 'src', 'core', 'engine.cpp'))[0];
  await api.openActiveDiagramSource('inc/core/util.h', 1);
  assert.deepEqual(columnsShowing(path.join(pairedProject, 'inc', 'core', 'util.h')), [codeColumn], 'The file opened in the existing editor column');
  await api.openActiveDiagramSource('src/core/util.cpp', 1);
  assert.deepEqual(columnsShowing(path.join(pairedProject, 'src', 'core', 'util.cpp')), [codeColumn]);
  assert.equal(vscode.window.tabGroups.all.length, groupCount, 'No editor column was added on the right of the diagram');
  console.log('Paired folders: src/core was scanned with inc/core, and files open in a single editor column.');

  // From the editor to the diagram: the class of the line under the cursor is selected (spec §4.6).
  const sourceDocument = await vscode.workspace.openTextDocument(path.join(pairedProject, 'src', 'core', 'engine.cpp'));
  const insideRun = new vscode.Position(9, 2); // Line 10, in the code of Engine::run.
  await vscode.window.showTextDocument(sourceDocument, { selection: new vscode.Range(insideRun, insideRun) });
  await vscode.commands.executeCommand('classScanner.showInDiagram');
  await delay(1000);
  assert.deepEqual(await api.activeDiagramSelection(), ['app::Engine'], 'The class under the cursor is selected in the diagram');
  console.log('Show Class in Diagram: the class under the cursor of the editor was selected.');
}

/**
 * The calls found by the C++ language extension (spec §3.3), on a fixture whose calls the scan
 * cannot follow. Without another extension, a stand-in answers like Microsoft C/C++ does; when
 * the tests are started with `--extensions-dir`, the real extension answers.
 */
async function testPreciseCalls(api: ClassScannerApi): Promise<void> {
  const folder = path.join(PROJECT_ROOT, 'test', 'fixtures', 'precise');
  const usesRealExtension = process.env.CLASSSCANNER_REAL_CPP_EXTENSION === '1';
  const standIn = usesRealExtension ? undefined : vscode.languages.registerCallHierarchyProvider({ pattern: '**/*.{cpp,h}' }, new StandInCallHierarchy(folder));
  const shown = waitForEvent(api.onDiagramShown, 60_000);
  await api.scanFolder(folder, -1);
  await shown;

  const started = Date.now();
  const result = await api.activeDiagramPreciseCalls(['Job', 'Task']);
  standIn?.dispose();
  const described = result.calls
    .map((call) => `${call.direction} ${call.classId}::${call.method} ${call.other.name} @${call.file}:${call.line}`)
    .sort();
  // Files of the graph, in order: main.cpp (0), tools.cpp (1), tools.h (2).
  assert.deepEqual(described, ['incoming Job::run main @0:6', 'incoming Job::run work @1:14', 'incoming Task::run work @1:16']);
  assert.equal(result.askedMethodCount, 2);
  assert.equal(result.unansweredMethodCount, 0);
  const who = usesRealExtension ? 'the installed C++ extension' : 'a stand-in for the C++ extension';
  console.log(`Calls on what a lambda returns: found by ${who} in ${Date.now() - started} ms for 2 methods.`);
}

/** Answers the call hierarchy requests about the `precise` fixture as Microsoft C/C++ 1.35 does. */
class StandInCallHierarchy implements vscode.CallHierarchyProvider {
  constructor(private readonly folder: string) {}

  /** A function of the fixture: its name, and the 1-based lines that it covers. */
  private item(fileName: string, name: string, firstLine: number, lastLine: number): vscode.CallHierarchyItem {
    const range = new vscode.Range(firstLine - 1, 0, lastLine - 1, 1);
    return new vscode.CallHierarchyItem(vscode.SymbolKind.Function, `${name}()`, fileName, vscode.Uri.file(path.join(this.folder, fileName)), range, range);
  }

  prepareCallHierarchy(document: vscode.TextDocument, position: vscode.Position): vscode.CallHierarchyItem | undefined {
    const line = position.line + 1;
    if (path.basename(document.uri.fsPath) !== 'tools.cpp' || (line !== 3 && line !== 5)) {
      return undefined;
    }
    return this.item('tools.cpp', 'run', line, line);
  }

  provideCallHierarchyIncomingCalls(item: vscode.CallHierarchyItem): vscode.CallHierarchyIncomingCall[] {
    const site = (line: number) => [new vscode.Range(line - 1, 2, line - 1, 5)];
    const work = this.item('tools.cpp', 'work', 11, 17);
    if (item.range.start.line + 1 === 3) {
      return [new vscode.CallHierarchyIncomingCall(work, site(14)), new vscode.CallHierarchyIncomingCall(this.item('main.cpp', 'main', 3, 8), site(6))];
    }
    return [new vscode.CallHierarchyIncomingCall(work, site(16))];
  }

  provideCallHierarchyOutgoingCalls(): vscode.CallHierarchyOutgoingCall[] {
    return [];
  }
}

function countTabsShowing(filePath: string): number {
  return columnsShowing(filePath).length;
}

/** The editor columns that have a tab for the file. */
function columnsShowing(filePath: string): vscode.ViewColumn[] {
  const columns: vscode.ViewColumn[] = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (tab.input instanceof vscode.TabInputText && tab.input.uri.fsPath.toLowerCase() === filePath.toLowerCase()) {
        columns.push(group.viewColumn);
      }
    }
  }
  return columns;
}

async function testSyntheticProjectIfPresent(api: ClassScannerApi): Promise<void> {
  const folder = path.join(PROJECT_ROOT, 'test', 'synthetic-project');
  try {
    await vscode.workspace.fs.stat(vscode.Uri.file(folder));
  } catch {
    console.log('Synthetic project not generated: skipped (npm run generate:synthetic).');
    return;
  }
  // The worst case: every relation kind active (about 24 000 edges in the synthetic project).
  await new StateStore(folder).write({ ...createDefaultState(), activeRelations: [...ALL_RELATION_KINDS] }, -1);
  const start = Date.now();
  const shown = waitForEvent(api.onDiagramShown, 120_000);
  await api.scanFolder(folder, -1);
  const info = await shown;
  console.log(
    `Synthetic project: ${info.visibleNodeCount} classes shown ${Date.now() - start} ms after the scan started ` +
      `(layout ${Math.round(info.layoutDurationMs)} ms).`,
  );
  assert.equal(info.visibleNodeCount, 1500);
  await savePng(api, 'view', 1, 'synthetic-view.png');

  for (const statistics of await api.measureActiveDiagramPerformance()) {
    if (statistics.level.startsWith('toggle')) {
      console.log(`Relation ${statistics.level}: ${statistics.averageFrameMs.toFixed(0)} ms until drawn (target: under 100 ms).`);
      continue;
    }
    const framesPerSecond = 1000 / statistics.averageFrameMs;
    console.log(
      `Panning at ${statistics.level} level: ${framesPerSecond.toFixed(0)} frames/s on average, ` +
        `95% of frames under ${statistics.percentile95FrameMs.toFixed(1)} ms (target: 60 frames/s).`,
    );
  }
}

async function savePng(api: ClassScannerApi, scope: 'view' | 'diagram', scale: number, fileName: string): Promise<void> {
  const base64 = await api.exportActiveDiagram('png', scope, scale);
  assert.ok(base64.length > 1000, `The ${scope} PNG is not empty`);
  await writeFile(path.join(OUTPUT_FOLDER, fileName), Buffer.from(base64, 'base64'));
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function waitForEvent<T>(event: vscode.Event<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs} ms`)), timeoutMs);
    const subscription = event((value) => {
      clearTimeout(timer);
      subscription.dispose();
      resolve(value);
    });
  });
}

// Tests of what surrounds the isolations and the Markdown exports that are made without the
// diagram (spec §4.6, §4.7): the saved isolations, the classes of Markdown files of sources,
// the files chosen in the explorer of VS Code, and the preview of the size of an export.

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { describeExport, groupBundleParts } from '../../src/extension/bundleRegeneration';
import { commonFolder, listExplorerFiles } from '../../src/extension/explorerFiles';
import { findExportsOnDisk } from '../../src/extension/exportsOnDisk';
import { IsolationStore, MAX_SAVED_ISOLATIONS } from '../../src/extension/isolationStore';
import { ContextTooLargeError, buildSourceBundle, firstPartPath } from '../../src/extension/sourceBundle';
import { buildBundleParts, contextFitsInPart, describeBundleSize, measureBundleParts, readBundleSources, writeBundleParts } from '../../src/extension/sourceBundleWriter';
import { documentsOfBundle, rootOfBundle } from '../../src/shared/bundleDocuments';
import { ALL_RELATION_KINDS } from '../../src/shared/graphModel';
import { SavedIsolation } from '../../src/shared/savedState';
import { estimateSchemaTokens, estimateSourceTokens } from '../../src/shared/tokenEstimate';
import { buildClassContext, orderedRelationKinds } from '../../src/webview/export/classContext';
import { classesOfBundleDocuments } from '../../src/webview/model/bundleClasses';
import { FIXTURES_DIRECTORY, scanTestFolder } from './testHelpers';

const PROJECT = path.join(FIXTURES_DIRECTORY, 'project');
const DISCOVERY = { maxDepth: -1, extensions: ['.cpp', '.hpp', '.h'], exclude: ['**/build/**'] };

let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(path.join(tmpdir(), 'classscanner-isolation-'));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

/** The absolute paths of the source files that Markdown files of sources hold. */
function sourcePathsOf(parts: string[]): string[] {
  return parts.flatMap(documentsOfBundle).map((document) => document.sourcePath);
}

function savedIsolation(name: string): SavedIsolation {
  return { name, savedAt: '2026-12-11T10:00:00.000Z', classIds: ['geo::Scene', 'geo::Layer'], removedIds: [] };
}

describe('saved isolations', () => {
  it('keeps the isolations of a folder in the personal directory, the most recent first', async () => {
    const home = path.join(folder, 'home');
    const scannedFolder = path.join(folder, 'project');
    const store = new IsolationStore(scannedFolder, home);
    expect(await store.read()).toEqual([]);

    const arrangement = { layout: 'grouped' as const, grouping: 'namespace' as const, positions: { 'geo::Scene': { x: 10, y: 20 } } };
    const rendering = { ...savedIsolation('rendering'), arrangement };
    await store.save(rendering);
    await store.save(savedIsolation('network'));
    expect(await new IsolationStore(scannedFolder, home).read()).toEqual([savedIsolation('network'), rendering]);

    // The same name again: the isolation is replaced, and becomes the most recent.
    const renderingAgain = { ...savedIsolation('rendering'), classIds: ['geo::Scene'] };
    await store.save(renderingAgain);
    expect(await store.read()).toEqual([renderingAgain, savedIsolation('network')]);

    const savedNames = await readdir(path.join(home, '.classscanner'));
    expect(savedNames).toHaveLength(1);
    expect(savedNames[0]).toMatch(/^project-[0-9a-f]{8}\.isolations\.json$/);
    expect(await new IsolationStore(path.join(folder, 'other'), home).read()).toEqual([]);
  });

  it('keeps the last 10 isolations only', async () => {
    const store = new IsolationStore(path.join(folder, 'project'), path.join(folder, 'home'));
    for (let index = 1; index <= MAX_SAVED_ISOLATIONS + 2; index++) {
      await store.save(savedIsolation(`isolation ${index}`));
    }
    const names = (await store.read()).map((isolation) => isolation.name);
    expect(names).toHaveLength(10);
    expect(names[0]).toBe('isolation 12');
    expect(names[9]).toBe('isolation 3');
  });

  it('renames an isolation at its place, and deletes one', async () => {
    const store = new IsolationStore(path.join(folder, 'project'), path.join(folder, 'home'));
    for (const name of ['first', 'second', 'third']) {
      await store.save(savedIsolation(name));
    }
    await store.rename('second', 'middle');
    expect((await store.read()).map((isolation) => isolation.name)).toEqual(['third', 'middle', 'first']);
    // A name that is already taken: the renamed isolation replaces the one that had it.
    await store.rename('first', 'third');
    expect((await store.read()).map((isolation) => isolation.name)).toEqual(['middle', 'third']);
    await store.remove('middle');
    await store.remove('not saved');
    expect((await store.read()).map((isolation) => isolation.name)).toEqual(['third']);
  });
});

describe('classes of Markdown files of sources', () => {
  it('finds the classes that the source files of a Markdown file declare or implement', async () => {
    const { graph } = await scanTestFolder(PROJECT);
    // Only the source file of Scene: the class is declared in a header that is not exported.
    const sources = await readBundleSources(PROJECT, ['src/scene.cpp', 'include/geometry/shape.h'], graph);
    const parts = buildBundleParts(sources, undefined, { exportDate: '2026-12-11' });
    const documents = parts.flatMap(documentsOfBundle);
    expect(documents.map((document) => document.sourcePath.split('/').pop())).toEqual(['shape.h', 'scene.cpp']);
    expect(documents[1].patchPath.endsWith('src/scene.cpp')).toBe(true);
    expect(rootOfBundle(parts[0])).toBe(PROJECT.split(path.sep).join('/').replace(/^[a-z]:/, (drive) => drive.toUpperCase()));

    const found = classesOfBundleDocuments(graph, documents);
    expect(found.matchedBy).toBe('absolutePath');
    expect(found.classIds).toContain('geo::Scene');
    expect(found.classIds).toContain('geo::Shape');
    expect(found.classIds).not.toContain('geo::Layer');
    // The same Markdown file with Windows line endings, and a root written the Windows way.
    expect(documentsOfBundle(parts[0].replace(/\n/g, '\r\n'))).toEqual(documents);
    const windowsGraph = { ...graph, root: 'c:\\Work\\Project' };
    const sceneDocument = { sourcePath: 'C:/work/project/src/scene.cpp', patchPath: 'src/scene.cpp' };
    const sceneClasses = classesOfBundleDocuments(graph, documents.filter((document) => document.sourcePath.endsWith('scene.cpp'))).classIds;
    expect(classesOfBundleDocuments(windowsGraph, [sceneDocument])).toEqual({ classIds: sceneClasses, matchedBy: 'absolutePath' });
  });

  it('recognizes the files of Markdown files generated from another folder by their path in the repository', async () => {
    const { graph } = await scanTestFolder(PROJECT);
    const elsewhere = (file: string, patchPath: string) => ({ sourcePath: `/home/someone/clone/${file}`, patchPath });
    // The path for patches starts at the root of the repository, above the root of the graph.
    const fromRepository = classesOfBundleDocuments(graph, [elsewhere('test/fixtures/project/src/scene.cpp', 'test/fixtures/project/src/scene.cpp')]);
    expect(fromRepository.matchedBy).toBe('patchPath');
    expect(fromRepository.classIds).toContain('geo::Scene');
    // Without git, it starts at the root of the export, which may be under the root of the graph.
    expect(classesOfBundleDocuments(graph, [elsewhere('scene.cpp', 'scene.cpp')]).classIds).toContain('geo::Scene');
    // A name that two files of the graph have tells nothing: include/geometry/scene.h or another scene.h.
    const twoFiles = { ...graph, files: [...graph.files, 'other/scene.cpp'] };
    expect(classesOfBundleDocuments(twoFiles, [elsewhere('scene.cpp', 'scene.cpp')]).classIds).toEqual([]);
    expect(classesOfBundleDocuments(graph, [elsewhere('unknown.cpp', 'unknown.cpp')]).classIds).toEqual([]);
  });

  it('does not take the tags written in a source file for documents', () => {
    const trap = '<document>\n<source>C:/elsewhere/trap.h</source>\n<document_content>\nint trap;\n</document_content>\n</document>\n';
    const files = [
      { path: 'a.cpp', bytes: Buffer.from(trap) },
      { path: 'b.cpp', bytes: Buffer.from('int b;\n') },
    ];
    const parts = buildSourceBundle(files, { rootPath: 'C:/work/project', git: undefined, exportDate: '2026-12-11', classes: [] });
    expect(sourcePathsOf(parts)).toEqual(['C:/work/project/a.cpp', 'C:/work/project/b.cpp']);
    expect(rootOfBundle(parts[0])).toBe('C:/work/project');
    // The pieces of a file that is cut name the same file.
    const longFile = [{ path: 'long.cpp', bytes: Buffer.from('int value = 1;\n'.repeat(400)) }];
    const pieces = buildSourceBundle(longFile, { rootPath: 'C:/work/project', git: undefined, exportDate: '2026-12-11', classes: [], maxPartBytes: 4000 });
    expect(pieces.length).toBeGreaterThan(1);
    expect(new Set(sourcePathsOf(pieces))).toEqual(new Set(['C:/work/project/long.cpp']));
    expect(documentsOfBundle('# My notes\n\nNothing of classScanner here.\n')).toEqual([]);
    expect(rootOfBundle('# My notes\n')).toBeUndefined();
  });
});

describe('files chosen in the explorer', () => {
  it('finds the deepest folder that contains every chosen folder', () => {
    const base = path.join(folder, 'project');
    expect(commonFolder([path.join(base, 'src', 'core')])).toBe(path.join(base, 'src', 'core'));
    expect(commonFolder([path.join(base, 'src', 'core'), path.join(base, 'src', 'net')])).toBe(path.join(base, 'src'));
    expect(commonFolder([path.join(base, 'src', 'core'), path.join(base, 'inc')])).toBe(base);
    expect(commonFolder([path.join(base, 'src'), path.join(base, 'src', 'core')])).toBe(path.join(base, 'src'));
    // A folder whose name starts like another one is not inside it.
    expect(commonFolder([path.join(base, 'src'), path.join(base, 'src-test')])).toBe(base);
    expect(commonFolder([])).toBeUndefined();
  });

  it('lists a chosen folder as a scan would, and takes a chosen file as it is', async () => {
    const oneFolder = await listExplorerFiles([], [path.join(PROJECT, 'src')], DISCOVERY);
    expect(oneFolder?.root).toBe(path.join(PROJECT, 'src'));
    expect(oneFolder?.files).toContain('scene.cpp');

    // A file of another folder moves the root up; a file that is also in a chosen folder comes once.
    const notes = path.join(folder, 'notes.txt');
    await writeFile(notes, 'not C++\n');
    const header = path.join(PROJECT, 'include', 'geometry', 'scene.h');
    const mixed = await listExplorerFiles([header, path.join(PROJECT, 'src', 'scene.cpp')], [path.join(PROJECT, 'src')], DISCOVERY);
    expect(mixed?.root).toBe(PROJECT);
    expect(mixed?.files).toContain('include/geometry/scene.h');
    expect(mixed?.files.filter((file) => file === 'src/scene.cpp')).toHaveLength(1);
    expect(mixed?.files).toEqual([...(mixed?.files ?? [])].sort());

    // Files that a scan would not read are exported when they are chosen by hand, and only then.
    const byHand = await listExplorerFiles([notes], [], DISCOVERY);
    expect(byHand).toEqual({ root: folder, files: ['notes.txt'] });
    const wholeProject = await listExplorerFiles([], [PROJECT], DISCOVERY);
    expect(wholeProject?.files.some((file) => file.startsWith('build/'))).toBe(false);
  });
});

describe('preview and folder of a Markdown export', () => {
  it('measures the export of the checked files only, and writes what was measured', async () => {
    const root = path.join(folder, 'project');
    await mkdir(root);
    for (const name of ['a.cpp', 'b.cpp', 'c.cpp']) {
      await writeFile(path.join(root, name), `// ${name}\n` + 'int value = 1;\n'.repeat(200));
    }
    const sources = await readBundleSources(root, ['a.cpp', 'b.cpp', 'c.cpp', 'deleted.cpp'], undefined);
    expect(sources.missingFiles).toEqual(['deleted.cpp']);
    const options = { exportDate: '2026-12-11', origin: 'explorer' as const, maxPartBytes: 8400 };

    const all = measureBundleParts(buildBundleParts(sources, undefined, options));
    const two = measureBundleParts(buildBundleParts(sources, new Set(['a.cpp', 'c.cpp']), options));
    expect(all.partCount).toBe(3);
    expect(two.partCount).toBe(2);
    expect(two.byteCount).toBeLessThan(all.byteCount);
    expect(describeBundleSize({ partCount: 2, byteCount: 143_000, tokenCount: 35_700 })).toBe('143 KB, about 35,700 tokens, in 2 Markdown files');
    expect(describeBundleSize({ partCount: 1, byteCount: 812, tokenCount: 203 })).toBe('812 B, about 203 tokens, in 1 Markdown file');
    // With a budget of tokens, the size is compared with it.
    expect(describeBundleSize({ partCount: 2, byteCount: 143_000, tokenCount: 35_700 }, 150_000)).toBe('143 KB, about 35,700 tokens (24% of 150,000), in 2 Markdown files');
    expect(describeBundleSize({ partCount: 3, byteCount: 650_000, tokenCount: 162_300 }, 150_000)).toBe(
      '650 KB, about 162,300 tokens (12,300 over the budget of 150,000), in 3 Markdown files',
    );
    // Source code counts about four characters for a token, a schema fewer (src/shared/tokenEstimate.ts).
    expect(estimateSourceTokens(4000)).toBe(1000);
    expect(estimateSchemaTokens(3300)).toBe(1000);

    // The Markdown files take the name of the folder that they are written in.
    const target = path.join(folder, 'engine-context');
    await mkdir(target);
    expect(firstPartPath(target)).toBe(path.join(target, 'engine-context.md'));
    const parts = buildBundleParts(sources, new Set(['a.cpp', 'c.cpp']), options);
    const written = await writeBundleParts(parts, firstPartPath(target));
    expect((await readdir(target)).sort()).toEqual(['engine-context-2.md', 'engine-context.md']);
    const text = await readFile(written.partPaths[0], 'utf8');
    expect(Buffer.byteLength(text) + Buffer.byteLength(await readFile(written.partPaths[1], 'utf8'))).toBe(two.byteCount);
    expect(text).toContain('from files and folders chosen in the explorer of VS Code.');
    expect(text).toContain('1 source file of the project');
    expect(text).not.toContain('b.cpp');
  });
});

describe('schema and interface of the classes in a Markdown export', () => {
  const OPTIONS = { rootPath: 'C:/work/project', git: undefined, exportDate: '2026-12-11', classes: [] };
  const files = ['a.cpp', 'b.cpp', 'c.cpp'].map((name) => ({ path: name, bytes: Buffer.from(`// ${name}\n` + 'int value = 1;\n'.repeat(200)) }));
  const context = { schema: 'namespace app\n  class Engine\n', interfaceText: 'used by the rest of the code: 1 of 1 class\n' };

  it('writes them at the top of the first Markdown file only, and tells how to read them', () => {
    const parts = buildSourceBundle(files, { ...OPTIONS, context, maxPartBytes: 9000 });
    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0]).toContain('<class_schema>\nnamespace app\n  class Engine\n</class_schema>\n<class_interface>\nused by the rest of the code: 1 of 1 class\n</class_interface>\n<documents>\n');
    expect(parts[0]).toContain('- <class_schema> describes the classes of the whole export');
    expect(parts[0]).toContain('- <class_interface> lists what crosses the border of the export');
    for (const part of parts.slice(1)) {
      expect(part).not.toContain('class_schema');
      expect(part).not.toContain('class_interface');
    }
    for (const part of parts) {
      expect(Buffer.byteLength(part)).toBeLessThanOrEqual(9000);
    }
    // The source files are still found, and an export tells what it was made of.
    expect(sourcePathsOf(parts)).toEqual(['C:/work/project/a.cpp', 'C:/work/project/b.cpp', 'C:/work/project/c.cpp']);
    expect(describeExport(parts)).toEqual({ root: 'C:/work/project', files: ['a.cpp', 'b.cpp', 'c.cpp'], origin: 'diagram', hadSchema: true, hadInterface: true });

    // One of the two texts alone, and none: the export says what it has.
    const schemaOnly = buildSourceBundle(files, { ...OPTIONS, context: { schema: context.schema }, origin: 'explorer' });
    expect(schemaOnly[0]).not.toContain('class_interface');
    expect(describeExport(schemaOnly)).toMatchObject({ origin: 'explorer', hadSchema: true, hadInterface: false });
    expect(describeExport(buildSourceBundle(files, OPTIONS))).toMatchObject({ hadSchema: false, hadInterface: false });
    expect(describeExport(['# My notes\n'])).toBeUndefined();
  });

  it('records what they were written from, so that the export can be generated again with the same texts', () => {
    const source = { scanFolder: 'C:/work/project/src', scanDepth: 2, options: { detail: { members: 'public' as const, includeLocations: false }, relationKinds: ['inherit' as const, 'compose' as const] } };
    const parts = buildSourceBundle(files, { ...OPTIONS, context: { ...context, source }, maxPartBytes: 9000 });
    // On the second line of the first Markdown file only, after the marker of an export.
    expect(parts[0].split('\n')[1]).toBe(`<!-- classScanner class context: ${JSON.stringify(source)} -->`);
    expect(parts[1]).not.toContain('classScanner class context');
    expect(describeExport(parts)?.contextSource).toEqual(source);
    // Nothing is recorded for an export without these texts, and a line that cannot be read is ignored.
    expect(buildSourceBundle(files, { ...OPTIONS, context: { source } })[0]).not.toContain('classScanner class context');
    expect(describeExport(buildSourceBundle(files, { ...OPTIONS, context }))?.contextSource).toBeUndefined();
    const damaged = parts.map((part) => part.replace('"scanDepth":2', '"scanDepth":'));
    expect(describeExport(damaged)).toMatchObject({ hadSchema: true, hadInterface: true });
    expect(describeExport(damaged)?.contextSource).toBeUndefined();
  });

  it('writes the two texts from a graph alone, with the options that are given', async () => {
    const { graph } = await scanTestFolder(PROJECT);
    const detail = { members: 'all' as const, includeLocations: true };
    const withRelations = buildClassContext(graph, ['geo::Scene', 'gone::Class'], 'project', { detail, relationKinds: orderedRelationKinds(ALL_RELATION_KINDS) });
    expect(withRelations.schema).toContain('geo::Scene o-- geo::Layer [*]');
    expect(withRelations.interfaceText).toContain('# Interface of 1 class of project with the rest of the code');
    // The same classes with other options: another schema, the same interface, which lists every relation.
    const light = buildClassContext(graph, ['geo::Scene'], 'project', { detail: { members: 'none', includeLocations: false }, relationKinds: [] });
    expect(light.schema).not.toContain('geo::Scene o-- geo::Layer');
    expect(light.schema).not.toContain('shapes: ShapeList');
    expect(light.schema.length).toBeLessThan(withRelations.schema.length);
    expect(light.interfaceText).toBe(withRelations.interfaceText);
    expect(light.options.relationKinds).toEqual([]);
    expect(buildClassContext(graph, ['gone::Class'], 'project', light.options)).toMatchObject({ schema: '', interfaceText: '' });
    // The kinds are written in the order of the model, whatever the order they were switched on in.
    expect(orderedRelationKinds(['compose', 'inherit'])).toEqual(['inherit', 'compose']);
  });

  it('counts their size, and refuses them when they leave too little room for source files', () => {
    const without = measureBundleParts(buildSourceBundle(files, OPTIONS));
    const withContext = measureBundleParts(buildSourceBundle(files, { ...OPTIONS, context }), context);
    expect(withContext.byteCount).toBeGreaterThan(without.byteCount + context.schema.length + context.interfaceText.length);
    expect(withContext.tokenCount).toBeGreaterThan(without.tokenCount);

    const largeContext = { schema: 'class Engine\n'.repeat(400) };
    expect(contextFitsInPart(largeContext, 20_000)).toBe(true);
    expect(contextFitsInPart(largeContext, 9000)).toBe(false);
    expect(() => buildSourceBundle(files, { ...OPTIONS, context: largeContext, maxPartBytes: 9000 })).toThrow(ContextTooLargeError);
  });
});

describe('exports found on disk', () => {
  it('groups the Markdown files of a folder into exports, each with its parts in order', () => {
    const groups = groupBundleParts(['engine-10.md', 'engine-2.md', 'engine.md', 'network.md', 'notes-2.md', 'engine-3.md']);
    expect(Array.from(groups.keys())).toEqual(['engine.md', 'network.md', 'notes-2.md']);
    expect(groups.get('engine.md')).toEqual(['engine.md', 'engine-2.md', 'engine-3.md', 'engine-10.md']);
    // Without a first part, a numbered file is an export of its own: an export in a folder named `notes-2`.
    expect(groups.get('notes-2.md')).toEqual(['notes-2.md']);
  });

  it('finds the exports of a folder and of its subfolders, and the export of one of its Markdown files', async () => {
    const part = buildSourceBundle([{ path: 'a.cpp', bytes: Buffer.from('int a;\n') }], { rootPath: 'C:/work/project', git: undefined, exportDate: '2026-12-11', classes: [] })[0];
    const write = async (relativePath: string, content: string) => {
      const filePath = path.join(folder, ...relativePath.split('/'));
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, content);
      return filePath;
    };
    const engine = await write('contexts/engine/engine.md', part);
    const engineSecond = await write('contexts/engine/engine-2.md', part);
    const network = await write('contexts/deep/in/the/tree/network.md', part);
    const loose = await write('contexts/loose.md', part);
    // Not exports: notes of the user, and what a package manager keeps.
    await write('contexts/notes.md', '# My notes\n');
    await write('contexts/engine/readme.md', '');
    await write('contexts/node_modules/package/package.md', part);

    const contexts = path.join(folder, 'contexts');
    expect(await findExportsOnDisk([contexts], [])).toEqual([[network], [engine, engineSecond], [loose]]);
    expect(await findExportsOnDisk([path.join(contexts, 'engine')], [])).toEqual([[engine, engineSecond]]);
    // A Markdown file stands for its whole export, whichever part it is, and not for the exports of the folders beside it.
    expect(await findExportsOnDisk([], [engineSecond])).toEqual([[engine, engineSecond]]);
    expect(await findExportsOnDisk([], [loose])).toEqual([[loose]]);
    expect(await findExportsOnDisk([], [path.join(contexts, 'notes.md')])).toEqual([]);
    // An export that is reached twice is generated again once.
    expect(await findExportsOnDisk([contexts, path.join(contexts, 'engine')], [engine, loose])).toEqual([[network], [engine, engineSecond], [loose]]);
  });
});

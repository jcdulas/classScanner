// Tests of the export of sources as Markdown files for a language model (spec §4.7): what
// the files say, that every source file comes out of them unchanged, how they are split, and
// the saved lists of files.

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_PART_BYTES, buildSourceBundle, partFileName } from '../../src/extension/sourceBundle';
import { ADDED_LINE_BREAK_NOTE, BundleSourceFile } from '../../src/extension/sourceBundleFile';
import { BUNDLE_MARKER, BundleClass, classesOfFiles } from '../../src/extension/sourceBundleIndex';
import { writeSourceBundle } from '../../src/extension/sourceBundleWriter';
import { SourceListStore } from '../../src/extension/sourceListStore';
import { FIXTURES_DIRECTORY, scanTestFolder } from './testHelpers';

/** What a decoder writes in place of bytes that are not a character: a character cut in two would give it. */
const REPLACEMENT_CHARACTER = String.fromCharCode(0xfffd);
const BACKSLASH = String.fromCharCode(92);

const ROOT = 'C:/work/project';
const OPTIONS = { rootPath: ROOT, git: undefined, exportDate: '2026-12-08', classes: [] };
/** The root folder is the folder `project` of a repository in `C:/work`. */
const GIT = { rootPath: 'C:/work', branch: 'main', commit: 'abc1234', rootInRepository: 'project' };

/** True when git can be run: the test of a real repository is skipped without it. */
function isGitAvailable(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function sourceFile(filePath: string, content: string | Buffer): BundleSourceFile {
  return { path: filePath, bytes: typeof content === 'string' ? Buffer.from(content, 'utf8') : content };
}

/**
 * Writes the files of a bundle back, by their absolute path, following only what a part tells
 * a reader to do: the content of a file is the code block of its section, without the line
 * break before the closing fence when the section says that it was added, in the encoding of
 * the section, and the pieces of a file are put end to end.
 */
function restoreFiles(parts: string[]): Map<string, Buffer> {
  const chunksByPath = new Map<string, Buffer[]>();
  for (const part of parts) {
    const lines = part.split('\n');
    let lineIndex = 0;
    while (lineIndex < lines.length) {
      const heading = /^## File: `(.+?)`/.exec(lines[lineIndex]);
      lineIndex++;
      if (heading === null) {
        continue;
      }
      let encoding: BufferEncoding = 'utf8';
      let hasAddedLineBreak = false;
      while (!lines[lineIndex].startsWith('```')) {
        if (lines[lineIndex].includes('ISO-8859-1')) {
          encoding = 'latin1';
        }
        if (lines[lineIndex] === `- ${ADDED_LINE_BREAK_NOTE}`) {
          hasAddedLineBreak = true;
        }
        lineIndex++;
      }
      const fence = /^`+/.exec(lines[lineIndex])![0];
      const contentLines: string[] = [];
      for (lineIndex++; lines[lineIndex] !== fence; lineIndex++) {
        contentLines.push(lines[lineIndex]);
      }
      // Each line of the block had a line break, the last one included.
      const block = contentLines.map((line) => `${line}\n`).join('');
      const content = hasAddedLineBreak ? block.slice(0, -1) : block;
      chunksByPath.set(heading[1], [...(chunksByPath.get(heading[1]) ?? []), Buffer.from(content, encoding)]);
    }
  }
  return new Map(Array.from(chunksByPath, ([filePath, chunks]) => [filePath, Buffer.concat(chunks)]));
}

function expectRestored(parts: string[], files: BundleSourceFile[]): void {
  const restored = restoreFiles(parts);
  expect(Array.from(restored.keys()).sort()).toEqual(files.map((file) => `${ROOT}/${file.path}`).sort());
  for (const file of files) {
    expect(restored.get(`${ROOT}/${file.path}`)?.equals(Buffer.from(file.bytes)), `${file.path} is restored unchanged`).toBe(true);
  }
}

function expectUnderMaximumSize(parts: string[], maxPartBytes: number): void {
  for (const part of parts) {
    expect(Buffer.byteLength(part)).toBeLessThanOrEqual(maxPartBytes);
  }
}

/** The lines of the tree of a part: the code block that follows the "Files" heading. */
function treeOf(part: string): string[] {
  const start = part.indexOf('```text\n') + '```text\n'.length;
  return part.slice(start, part.indexOf('\n```\n', start)).split('\n');
}

/** The paths in the headings of the file sections of a part. */
function sectionPathsOf(part: string): string[] {
  const headings = part.split('\n').filter((line) => line.startsWith('## File: `'));
  return headings.map((heading) => /^## File: `(.+?)`/.exec(heading)![1]);
}

describe('Markdown export of sources', () => {
  const files = [
    sourceFile('src/core/engine.cpp', '#include "engine.h"\n\nvoid Engine::run() {\n}\n'),
    sourceFile('inc/core/engine.h', 'class Engine {\npublic:\n  void run();\n};\n'),
    sourceFile('inc/core-test/mock.h', 'struct Mock {};\n'),
    sourceFile('main.cpp', 'int main() {\n  return 0;\n}\n'),
  ];

  it('starts with what a language model needs: how to read it, the tree with sizes, the classes', () => {
    const classes = [{ id: 'Engine', kind: 'class', file: 'inc/core/engine.h', line: 1, definitionFiles: ['src/core/engine.cpp'] }];
    const parts = buildSourceBundle(files, { ...OPTIONS, classes });
    expect(parts).toHaveLength(1);
    const text = parts[0];
    expect(text.startsWith(`${BUNDLE_MARKER}\n# Sources of \`project\`\n\nThis document gives a language model`)).toBe(true);
    expect(text).toContain('the source code that it has to analyze and to change: 4 C++ source files of the project `project`, unchanged (127 B, 12 lines, about 32 tokens)');
    expect(text).toContain('exported on 2026-12-08');
    expect(text).toContain('## How to read this export');
    expect(text).not.toContain('part 1 of');
    expect(treeOf(text)).toEqual([
      'C:/work/project/',
      '├── inc/',
      '│   ├── core-test/',
      '│   │   └── mock.h (16 B, 1 line)',
      '│   └── core/',
      '│       └── engine.h (40 B, 4 lines)',
      '├── main.cpp (27 B, 3 lines)',
      '└── src/',
      '    └── core/',
      '        └── engine.cpp (44 B, 4 lines)',
    ]);
    expect(text).toContain(
      '- `Engine` (class): `C:/work/project/inc/core/engine.h` line 1; methods defined in `C:/work/project/src/core/engine.cpp`',
    );
  });

  it('tells how to answer: paths for patches relative to the git repository, and patches that can be applied', () => {
    const withGit = buildSourceBundle(files, { ...OPTIONS, git: GIT })[0];
    expect(withGit).toContain('## How to answer');
    expect(withGit).toContain('The paths for patches are relative to the root of the git repository, `C:/work` (branch `main`, commit `abc1234`).');
    expect(withGit).toContain('`diff --git a/<path> b/<path>`, `--- a/<path>` and `+++ b/<path>`');
    expect(withGit).toContain('applied by hand with `git apply --recount --ignore-whitespace`');
    const section = ['## File: `C:/work/project/main.cpp`', '', '- Path for patches: `project/main.cpp`', '- 27 bytes, 3 lines, UTF-8, LF line endings', '', '```cpp', 'int main() {'];
    expect(withGit).toContain(section.join('\n'));
    // No branch is checked out.
    const withoutBranch = buildSourceBundle(files, { ...OPTIONS, git: { ...GIT, branch: undefined } })[0];
    expect(withoutBranch).toContain('`C:/work` (commit `abc1234`).');
    // Outside a repository, the paths are relative to the root folder.
    const withoutGit = buildSourceBundle(files, OPTIONS)[0];
    expect(withoutGit).toContain('No git repository was found: the paths for patches are relative to the root folder of the project, `C:/work/project`.');
    expect(withoutGit).toContain('- Path for patches: `main.cpp`');
  });

  it('writes a header and its source file one after the other, each under its absolute path', () => {
    const text = buildSourceBundle(files, OPTIONS)[0];
    expect(sectionPathsOf(text)).toEqual([
      'C:/work/project/inc/core/engine.h',
      'C:/work/project/src/core/engine.cpp',
      'C:/work/project/inc/core-test/mock.h',
      'C:/work/project/main.cpp',
    ]);
    expect(text.endsWith('int main() {\n  return 0;\n}\n```\n')).toBe(true);
  });

  it('gives every file back unchanged, whatever its content', () => {
    const difficultFiles = [
      sourceFile('plain.cpp', 'int a;\n'),
      sourceFile('windows.cpp', '// Windows\r\nint a;\r\n\r\n'),
      sourceFile('mixed.cpp', 'int a;\r\nint b;\nint c;'),
      sourceFile('no_final_line_break.h', '#pragma once\nint a;'),
      sourceFile('empty.h', ''),
      sourceFile('only_line_breaks.h', '\n\n\n'),
      sourceFile('markdown.h', '/* ```cpp\nint a;\n```\n and ````` five */\n## File: `fake.h`\n'),
      sourceFile('latin1.cpp', Buffer.from([0x2f, 0x2f, 0x20, 0xe9, 0x74, 0xe9, 0x20, 0x80, 0x0a])),
      sourceFile('byte_order_mark.cpp', Buffer.from([0xef, 0xbb, 0xbf, 0x69, 0x6e, 0x74, 0x20, 0x61, 0x3b, 0x0a])),
      sourceFile('unicode.cpp', 'const char* text = "日本語 😀";\n\ttabs and trailing spaces   \n'),
      sourceFile('legacy.c', 'int old_style(void) { return 0; }\r'),
    ];
    const parts = buildSourceBundle(difficultFiles, OPTIONS);
    expectRestored(parts, difficultFiles);
    const text = parts[0];
    expect(text).toContain('- 9 bytes, 1 line, ISO-8859-1, LF line endings');
    expect(text).toContain('- 21 bytes, 3 lines, UTF-8, mixed LF and CRLF line endings');
    expect(text).toContain('- 0 bytes, 0 lines, UTF-8, no line break');
    expect(text).toContain('- The file starts with a byte order mark (U+FEFF), kept at the start of its content.');
    // The fence is longer than the five backticks of the file, and C files are marked as C.
    expect(text).toContain('\n``````cpp\n/* ```cpp\n');
    expect(text).toContain('\n```c\nint old_style');
  });

  describe('split into several Markdown files', () => {
    const line = (index: number) => `int value_${String(index).padStart(4, '0')} = ${index};\n`;
    const modulePath = (index: number) => `src/module_${String(index).padStart(2, '0')}/file.cpp`;
    const manyFiles = Array.from({ length: 30 }, (_unused, index) =>
      sourceFile(modulePath(index), Array.from({ length: 20 + index }, (_line, lineIndex) => line(lineIndex)).join('')),
    );
    const maxPartBytes = 8000;
    /** Room for the index and three files of 1000 bytes, not four. */
    const PAIR_PART_BYTES = 7000;

    it('keeps every Markdown file under the maximum size, and still gives every file back', () => {
      const parts = buildSourceBundle(manyFiles, { ...OPTIONS, maxPartBytes });
      expect(parts.length).toBeGreaterThan(3);
      expectUnderMaximumSize(parts, maxPartBytes);
      expectRestored(parts, manyFiles);
      expect(partFileName('sources.md', 1)).toBe('sources.md');
      expect(partFileName('sources.md', 2)).toBe('sources-2.md');
    });

    it('describes in each Markdown file the files that it holds, and no other', () => {
      // Each file declares a class whose methods are defined in the next file.
      const classes: BundleClass[] = manyFiles.map((file, index) => ({
        id: `Module${index}`,
        kind: 'class',
        file: file.path,
        line: 1,
        definitionFiles: index + 1 < manyFiles.length ? [manyFiles[index + 1].path] : [],
      }));
      const parts = buildSourceBundle(manyFiles, { ...OPTIONS, classes, maxPartBytes });
      let nextFile = 0;
      parts.forEach((part, partIndex) => {
        expect(part.startsWith(`${BUNDLE_MARKER}\n# Sources of \`project\`: part ${partIndex + 1} of ${parts.length}\n`)).toBe(true);
        expect(part).toContain(`This Markdown file is part ${partIndex + 1} of an export in ${parts.length} parts. It only describes the files that it holds`);
        const heldPaths = sectionPathsOf(part);
        const heldFiles = manyFiles.slice(nextFile, nextFile + heldPaths.length);
        expect(heldPaths).toEqual(heldFiles.map((file) => `${ROOT}/${file.path}`));
        // The introduction counts these files, and the tree has one line for each of them.
        const lineCount = heldFiles.reduce((total, _file, index) => total + 20 + nextFile + index, 0);
        const fileCount = `${heldFiles.length} C++ source file${heldFiles.length === 1 ? '' : 's'}`;
        expect(part).toContain(`${fileCount} of the project \`project\`, unchanged (`);
        expect(part).toContain(`, ${lineCount} lines, about `);
        const treeFolders = treeOf(part).filter((treeLine) => treeLine.includes('module_')).map((treeLine) => /module_\d+/.exec(treeLine)![0]);
        expect(treeFolders).toEqual(heldFiles.map((file) => file.path.split('/')[1]));
        // The classes are those of these files; the file of their methods is named when the part holds it.
        const classLines = part.split('\n').filter((textLine) => textLine.startsWith('- `Module'));
        expect(classLines).toEqual(
          heldFiles.map((file, index) => {
            const declaration = `- \`Module${nextFile + index}\` (class): \`${ROOT}/${file.path}\` line 1`;
            return index + 1 < heldFiles.length ? `${declaration}; methods defined in \`${ROOT}/${heldFiles[index + 1].path}\`` : declaration;
          }),
        );
        nextFile += heldPaths.length;
      });
      expect(nextFile).toBe(manyFiles.length);
    });

    it('keeps a header and its source file in the same Markdown file', () => {
      const body = line(0).repeat(50);
      const pairs = ['a', 'b', 'c'].flatMap((name) => [sourceFile(`inc/${name}.h`, body), sourceFile(`src/${name}.cpp`, body)]);
      // A method of `a` is defined in another file than `a.cpp`: the class tells that they go together.
      const extra = sourceFile('src/a_helpers.cpp', body);
      const classes = [{ id: 'A', kind: 'class', file: 'inc/a.h', line: 1, definitionFiles: ['src/a.cpp', 'src/a_helpers.cpp'] }];
      const parts = buildSourceBundle([...pairs, extra], { ...OPTIONS, classes, maxPartBytes: PAIR_PART_BYTES });
      expectUnderMaximumSize(parts, PAIR_PART_BYTES);
      expectRestored(parts, [...pairs, extra]);
      // In the order of the paths, the three headers would fill the first file.
      expect(parts.map((part) => sectionPathsOf(part).map((sectionPath) => sectionPath.slice(ROOT.length + 1)))).toEqual([
        ['inc/a.h', 'src/a.cpp', 'src/a_helpers.cpp'],
        ['inc/b.h', 'src/b.cpp'],
        ['inc/c.h', 'src/c.cpp'],
      ]);
      expect(parts[0]).toContain('- `A` (class): `C:/work/project/inc/a.h` line 1; methods defined in `C:/work/project/src/a.cpp`, `C:/work/project/src/a_helpers.cpp`');
    });

    it('cuts a file that is larger than a Markdown file into pieces, at the end of a line', () => {
      const large = sourceFile('data/table.h', Array.from({ length: 700 }, (_unused, index) => line(index)).join(''));
      const small = sourceFile('data/user.cpp', '#include "table.h"\n');
      const classes = [{ id: 'Table', kind: 'struct', file: 'data/table.h', line: 650, definitionFiles: [] }];
      const parts = buildSourceBundle([small, large], { ...OPTIONS, classes, maxPartBytes });
      expect(parts.length).toBeGreaterThan(2);
      expectUnderMaximumSize(parts, maxPartBytes);
      expectRestored(parts, [small, large]);
      // No piece ends inside a line, so no line break had to be added.
      expect(parts.join('')).not.toContain(ADDED_LINE_BREAK_NOTE);

      // Each part holds one piece, and says which one in its introduction, its tree and its section.
      let nextLine = 1;
      parts.forEach((part, partIndex) => {
        const pieceTitle = `piece ${partIndex + 1} of ${parts.length}`;
        expect(part).toContain(`## File: \`C:/work/project/data/table.h\` (${pieceTitle})`);
        expect(part).toContain('1 piece of a larger file of the project `project`');
        const treeLine = treeOf(part).find((candidate) => candidate.includes('table.h ('))!;
        const lines = new RegExp(`table\\.h \\(${pieceTitle}: [\\d.]+ KB, lines (\\d+) to (\\d+)\\)$`).exec(treeLine)!;
        expect(Number(lines[1])).toBe(nextLine);
        expect(part).toContain(`- Piece ${partIndex + 1} of ${parts.length}, lines ${lines[1]} to ${lines[2]}: the blocks of the pieces put end to end give the file.`);
        // The class declared at line 650 is listed by the part that holds that line, and only by it.
        const holdsDeclaration = Number(lines[1]) <= 650 && Number(lines[2]) >= 650;
        expect(part.includes('- `Table` (struct): `C:/work/project/data/table.h` line 650')).toBe(holdsDeclaration);
        nextLine = Number(lines[2]) + 1;
      });
      expect(nextLine).toBe(701);
      // The small file follows the last piece, in the last part only.
      expect(parts.filter((part) => part.includes('user.cpp'))).toEqual([parts[parts.length - 1]]);
      expect(parts[parts.length - 1]).toContain('1 C++ source file and 1 piece of a larger file of the project');
    });

    it('cuts a single line that is longer than a Markdown file, without cutting a character', () => {
      const longLine = sourceFile('data/blob.h', `const char* blob = "${'é😀x'.repeat(4000)}";\nint after;\n`);
      const parts = buildSourceBundle([longLine], { ...OPTIONS, maxPartBytes });
      expect(parts.length).toBeGreaterThan(3);
      expectUnderMaximumSize(parts, maxPartBytes);
      expectRestored(parts, [longLine]);
      expect(parts[0]).toContain(ADDED_LINE_BREAK_NOTE);
      expect(parts.join('')).not.toContain(REPLACEMENT_CHARACTER);
    });

    it('puts many small files in as many Markdown files as their indexes and their sections need', () => {
      const smallFiles = Array.from({ length: 200 }, (_unused, index) => sourceFile(`folder_${index}/file_${index}.h`, 'int a;\n'));
      const parts = buildSourceBundle(smallFiles, { ...OPTIONS, maxPartBytes });
      expect(parts.length).toBeGreaterThan(5);
      expectUnderMaximumSize(parts, maxPartBytes);
      expectRestored(parts, smallFiles);
      const treeFileCount = parts.reduce((total, part) => total + treeOf(part).filter((treeLine) => treeLine.includes('.h (')).length, 0);
      expect(treeFileCount).toBe(200);
    });

    it('uses parts of 250 KB by default', () => {
      const big = Array.from({ length: 4 }, (_unused, index) => sourceFile(`big_${index}.cpp`, line(index).repeat(4500)));
      const parts = buildSourceBundle(big, OPTIONS);
      expect(MAX_PART_BYTES).toBe(250_000);
      expect(parts).toHaveLength(2);
      expectUnderMaximumSize(parts, MAX_PART_BYTES);
      expectRestored(parts, big);
    });

    it('refuses a maximum size that is too small for the index of a file', () => {
      expect(() => buildSourceBundle(manyFiles, { ...OPTIONS, maxPartBytes: 1000 })).toThrow(
        'The maximum size of a Markdown file is too small for src/module_00/file.cpp.',
      );
    });
  });

  it('refuses an empty list of files', () => {
    expect(() => buildSourceBundle([], OPTIONS)).toThrow('No file to export.');
  });

  it('lists the classes that the exported files declare, without the classes declared elsewhere', async () => {
    const { graph } = await scanTestFolder(path.join(FIXTURES_DIRECTORY, 'project'));
    const classes = classesOfFiles(graph, ['include/geometry/scene.h', 'src/scene.cpp']);
    expect(classes.map((bundleClass) => bundleClass.id)).toEqual(['geo::Layer', 'geo::Scene', 'geo::Scene::Statistics']);
    expect(classes[1]).toMatchObject({ kind: 'class', file: 'include/geometry/scene.h', definitionFiles: ['src/scene.cpp'] });
    // Without the .cpp file in the export, the index does not send the reader to it.
    expect(classesOfFiles(graph, ['include/geometry/scene.h'])[1].definitionFiles).toEqual([]);
  });
});

describe('Markdown files and saved lists on disk', () => {
  let folder: string;

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'classscanner-bundle-'));
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it('writes the files of the fixture project, with absolute paths that use /, and gives them back unchanged', async () => {
    const root = path.join(FIXTURES_DIRECTORY, 'project');
    const rootPath = root.split(path.sep).join('/').replace(/^[a-z]:/, (drive) => drive.toUpperCase());
    expect(rootPath).toMatch(/^([A-Z]:)?[/]/);
    const { graph } = await scanTestFolder(root);
    const files = ['include/geometry/scene.h', 'src/scene.cpp'];
    const targetPath = path.join(folder, 'scene.md');
    const result = await writeSourceBundle({ root, files, graph, targetPath, exportDate: '2026-12-08' });
    expect(result).toMatchObject({ partPaths: [targetPath], exportedFileCount: 2, missingFiles: [], removedPartCount: 0 });
    const text = await readFile(targetPath, 'utf8');
    expect(result.byteCount).toBe(Buffer.byteLength(text));
    expect(treeOf(text)[0]).toBe(`${rootPath}/`);
    expect(sectionPathsOf(text)).toEqual([`${rootPath}/include/geometry/scene.h`, `${rootPath}/src/scene.cpp`]);
    expect(text).toContain(`- \`geo::Scene\` (class): \`${rootPath}/include/geometry/scene.h\` line 10; methods defined in \`${rootPath}/src/scene.cpp\``);
    // No path is written the Windows way.
    const outsideCode = text.split('\n').filter((textLine) => textLine.startsWith('#') || textLine.startsWith('- ') || textLine.includes('── '));
    expect(outsideCode.filter((textLine) => textLine.includes(BACKSLASH))).toEqual([]);
    const restored = restoreFiles([text]);
    for (const file of files) {
      expect(restored.get(`${rootPath}/${file}`)?.equals(await readFile(path.join(root, file))), file).toBe(true);
    }
  });

  it('leaves out the files that do not exist any more, and deletes the parts left by a longer export', async () => {
    const root = path.join(folder, 'project');
    await mkdir(root);
    const content = 'int value = 1;\n'.repeat(200);
    for (const name of ['a.cpp', 'b.cpp', 'c.cpp']) {
      await writeFile(path.join(root, name), content);
    }
    const targetPath = path.join(folder, 'out.md');
    const request = { root, files: ['a.cpp', 'b.cpp', 'c.cpp', 'deleted.cpp'], graph: undefined, targetPath, exportDate: '2026-12-08' };
    // A part of 7500 bytes holds the index and one file of 3000 bytes, not two.
    const first = await writeSourceBundle({ ...request, maxPartBytes: 7500 });
    expect(first.partPaths.map((partPath) => path.basename(partPath))).toEqual(['out.md', 'out-2.md', 'out-3.md']);
    expect(first.missingFiles).toEqual(['deleted.cpp']);
    expect(first.exportedFileCount).toBe(3);

    // A file of the user that only looks like a part by its name is not touched.
    await writeFile(path.join(folder, 'out-4.md'), '# My notes\n');
    const second = await writeSourceBundle({ ...request, maxPartBytes: 20000 });
    expect(second.partPaths.map((partPath) => path.basename(partPath))).toEqual(['out.md']);
    expect(second.removedPartCount).toBe(2);
    expect((await readdir(folder)).sort()).toEqual(['out-4.md', 'out.md', 'project']);
  });

  it.skipIf(!isGitAvailable())('gives paths that a patch can use, in a folder of a git repository', async () => {
    const repository = path.join(folder, 'repository');
    const root = path.join(repository, 'lib');
    await mkdir(root, { recursive: true });
    const git = (...gitArguments: string[]) =>
      execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...gitArguments], {
        cwd: repository,
        stdio: 'pipe',
      });
    await writeFile(path.join(root, 'engine.h'), '// Engine\n\n\n\nclass Engine {\npublic:\n  void run();\n  void stop();\n};\n');
    git('init', '--initial-branch=main');
    git('add', '.');
    git('commit', '-m', 'first');
    const commit = git('rev-parse', '--short', 'HEAD').toString().trim();

    const targetPath = path.join(folder, 'engine.md');
    await writeSourceBundle({ root, files: ['engine.h'], graph: undefined, targetPath, exportDate: '2026-12-08' });
    const text = await readFile(targetPath, 'utf8');
    expect(text).toMatch(/The paths for patches are relative to the root of the git repository, `[^`]+[/]repository` \(branch `main`, commit `([0-9a-f]+)`\)\./);
    expect(text).toContain(`commit \`${commit}\``);
    expect(text).toContain('- Path for patches: `lib/engine.h`');

    // A patch written as the export asks, with the wrong numbers that a model may give: its
    // changes are found by their unchanged lines.
    const patch = [
      'diff --git a/lib/engine.h b/lib/engine.h',
      '--- a/lib/engine.h',
      '+++ b/lib/engine.h',
      '@@ -2,9 +2,9 @@',
      ' class Engine {',
      ' public:',
      '-  void run();',
      '+  void run(int steps);',
      '   void stop();',
      ' };',
      '',
    ];
    await writeFile(path.join(folder, 'change.patch'), patch.join('\n'));
    git('apply', '--recount', '--ignore-whitespace', path.join(folder, 'change.patch'));
    expect(await readFile(path.join(root, 'engine.h'), 'utf8')).toBe('// Engine\n\n\n\nclass Engine {\npublic:\n  void run(int steps);\n  void stop();\n};\n');
  });

  it('fails when none of the files exists any more', async () => {
    const request = { root: folder, files: ['gone.cpp'], graph: undefined, targetPath: path.join(folder, 'out.md'), exportDate: '2026-12-08' };
    await expect(writeSourceBundle(request)).rejects.toThrow('None of the 1 files exists any more');
    expect(await readdir(folder)).toEqual([]);
  });

  it('saves the lists of files in the personal directory, the most recent first, one per Markdown file', async () => {
    const home = path.join(folder, 'home');
    const scannedFolder = path.join(folder, 'project');
    const store = new SourceListStore(scannedFolder, home);
    expect(await store.read()).toEqual([]);

    const engine = { targetPath: path.join(folder, 'engine.md'), savedAt: '2026-12-08T10:00:00.000Z', root: scannedFolder, files: ['engine.h', 'engine.cpp'] };
    const network = { targetPath: path.join(folder, 'network.md'), savedAt: '2026-12-08T11:00:00.000Z', root: scannedFolder, files: ['socket.h'] };
    await store.save(engine);
    await store.save(network);
    expect(await new SourceListStore(scannedFolder, home).read()).toEqual([network, engine]);

    // The same Markdown file again: its list is replaced, and becomes the most recent.
    const engineAgain = { ...engine, savedAt: '2026-12-09T09:00:00.000Z', files: ['engine.h'] };
    await store.save(engineAgain);
    expect(await store.read()).toEqual([engineAgain, network]);

    // Beside the arrangement of the same folder, and apart from the lists of other folders.
    const savedNames = await readdir(path.join(home, '.classscanner'));
    expect(savedNames).toHaveLength(1);
    expect(savedNames[0]).toMatch(/^project-[0-9a-f]{8}\.exports\.json$/);
    expect(await new SourceListStore(path.join(folder, 'other'), home).read()).toEqual([]);
  });
});

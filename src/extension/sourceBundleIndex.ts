// The start of each part of a source bundle (sourceBundle.ts): its title and its index. The
// index is what a language model reads first: how to read the part, how to answer about it
// (the bundles are made to analyze code and to get git patches), the tree of its files with
// their sizes, and where their classes are.
//
// A part only describes the files that it holds, so that it can be given to a model alone,
// without the other parts.

import path from 'node:path';
import { Graph } from '../shared/graphModel';
import { FileSection, absolutePathOf, countOf } from './sourceBundleFile';

/** First line of every part. The writer only removes files that start with it. */
export const BUNDLE_MARKER = '<!-- classScanner source bundle -->';

/** A class declared in a file of the bundle. */
export interface BundleClass {
  /** Qualified name. */
  id: string;
  kind: string;
  /** Path of the file that declares it, relative to the root, and the 1-based line of the declaration. */
  file: string;
  line: number;
  /** Paths, relative to the root, of the other files that define its methods. */
  definitionFiles: string[];
}

/** The git repository of the files, which the paths for patches are relative to. */
export interface BundleRepository {
  /** Absolute path of the root of the repository, with `/` on every system. */
  rootPath: string;
  /** Undefined when no branch is checked out. */
  branch: string | undefined;
  /** Short hash of the commit that was checked out when the files were exported. */
  commit: string;
}

export interface PartContent {
  /** Absolute path of the root folder of the files, with `/` on every system. */
  rootPath: string;
  /** Undefined when the files are not in a git repository: paths for patches are then relative to `rootPath`. */
  repository: BundleRepository | undefined;
  /** For example `2026-12-08`. */
  exportDate: string;
  /** 1-based. */
  partNumber: number;
  partCount: number;
  /** The sections of the part, in order. */
  sections: FileSection[];
  /** The classes of every file of the bundle, by the path of the file that declares them. */
  classesByFile: Map<string, BundleClass[]>;
}

/** The classes of the graph that the given files declare, sorted by name. */
export function classesOfFiles(graph: Graph, filePaths: string[]): BundleClass[] {
  const wanted = new Set(filePaths);
  const classes: BundleClass[] = [];
  for (const node of graph.nodes) {
    const file = graph.files[node.file];
    // An external class is only named in the files: its declaration is somewhere else.
    if (node.isExternal || !wanted.has(file)) {
      continue;
    }
    const definitionFiles = (node.definitionFiles ?? []).map((index) => graph.files[index]).filter((definitionFile) => wanted.has(definitionFile));
    classes.push({ id: node.id, kind: node.kind, file, line: node.line, definitionFiles });
  }
  return classes.sort((first, second) => (first.id < second.id ? -1 : first.id > second.id ? 1 : 0));
}

/** Everything that comes before the sections of a part. It ends with a line break. */
export function renderPartIndex(content: PartContent): string {
  const hasSeveralParts = content.partCount > 1;
  const position = hasSeveralParts ? `: part ${content.partNumber} of ${content.partCount}` : '';
  const lines = [BUNDLE_MARKER, `# Sources of \`${projectNameOf(content.rootPath)}\`${position}`, '', introduction(content)];
  if (hasSeveralParts) {
    lines.push(
      '',
      `This Markdown file is part ${content.partNumber} of an export in ${content.partCount} parts. ` +
        'It only describes the files that it holds: the other parts hold other files of the project.',
    );
  }
  lines.push('', '## How to read this export', '', ...READING_RULES);
  lines.push('', '## How to answer', '', ...answerRules(content));
  lines.push('', '## Files', '', 'The first line is the root folder of the project. Each file is followed by its size and its number of lines.', '');
  lines.push('```text', ...fileTreeLines(content), '```', '');
  const classes = classesOfPart(content);
  if (classes.length > 0) {
    lines.push('## Classes', '', 'The classes that these files declare, each with the line of its declaration:', '');
    lines.push(...classes.map((bundleClass) => classLine(bundleClass, content.rootPath)), '');
  }
  return lines.join('\n');
}

function introduction(content: PartContent): string {
  const wholeFileCount = content.sections.filter((section) => section.piece === undefined).length;
  const pieceCount = content.sections.length - wholeFileCount;
  const held: string[] = [];
  if (wholeFileCount > 0) {
    held.push(countOf(wholeFileCount, 'C++ source file'));
  }
  if (pieceCount > 0) {
    held.push(`${countOf(pieceCount, 'piece')} of ${pieceCount === 1 ? 'a larger file' : 'larger files'}`);
  }
  const byteCount = sum(content.sections.map(byteCountOf));
  const lineCount = sum(content.sections.map(lineCountOf));
  // About one token for four characters, as for the schema (spec §4.7).
  const tokenCount = Math.round(sum(content.sections.map((section) => (section.piece ?? section.file).text.length)) / 4);
  return (
    `This document gives a language model the source code that it has to analyze and to change: ${held.join(' and ')} ` +
    `of the project \`${projectNameOf(content.rootPath)}\`, unchanged (${formatSize(byteCount)}, ${countOf(lineCount, 'line')}, about ${tokenCount} tokens). ` +
    `It was exported on ${content.exportDate} by classScanner, a VS Code extension, from classes selected in a class diagram.`
  );
}

const READING_RULES = [
  '- Each source file has a section that starts with the heading `## File:` and its absolute path, written with `/` on every system, Windows included.',
  '- The code block of a section is the content of the file, character for character: nothing is added, removed, escaped or reformatted. ' +
    'Its fence has more than three backticks when the file itself has three backticks in a row.',
  '- The list above the block gives the path of the file for patches, its size, its encoding and its line endings. ' +
    'When that list says that the block does not end with a line break in the file, the line break before the closing fence is not part of the file.',
  '- A file too large for one Markdown file is cut into pieces ("piece 1 of 3"), in parts that follow each other: the blocks of the pieces put end to end give the file. ' +
    'The section of a piece gives its lines in the file.',
];

/**
 * How the model must name code and write changes. The bundles are used to get git patches
 * that a person applies by hand: what makes a patch apply is said here, once, in each part.
 */
function answerRules(content: PartContent): string[] {
  const repository = content.repository;
  let patchBase = `No git repository was found: the paths for patches are relative to the root folder of the project, \`${content.rootPath}\`.`;
  if (repository !== undefined) {
    const branch = repository.branch === undefined ? '' : `branch \`${repository.branch}\`, `;
    patchBase = `The paths for patches are relative to the root of the git repository, \`${repository.rootPath}\` (${branch}commit \`${repository.commit}\`).`;
  }
  return [
    '- Name a file by its path for patches, and a place in it by its class or its function, with a quote of the lines concerned. ' +
      'The lines of the code blocks are not numbered: do not rely on counting them.',
    '- Write every change of the code as a git patch in unified diff format, in a `diff` code block. For each file, write the lines ' +
      '`diff --git a/<path> b/<path>`, `--- a/<path>` and `+++ b/<path>`, where `<path>` is its path for patches. ' +
      patchBase,
    '- In a patch, copy the unchanged lines and the removed lines exactly from the code block, with their spaces and their tabs, ' +
      'and keep three unchanged lines before and after each change. Do not reformat, re-indent or move code that the change does not need.',
    '- The patch is applied by hand with `git apply --recount --ignore-whitespace`, which finds each change by its unchanged lines: ' +
      'they matter more than the numbers of the `@@` lines, which can be approximate. ' +
      'Write the lines of a patch with plain line endings, whatever the line endings of the file.',
    '- Only change files whose content is given. When a change needs a file that is not given, name that file and what is needed from it instead of guessing its content.',
  ];
}

/** The size, in the file, of what a section holds: the file or one piece of it. */
function byteCountOf(section: FileSection): number {
  return section.piece === undefined ? section.file.byteCount : section.piece.byteCount;
}

function lineCountOf(section: FileSection): number {
  return section.piece === undefined ? section.file.lineCount : section.piece.lastLine - section.piece.firstLine + 1;
}

/**
 * The classes declared in what the part holds: for a piece of a file, those declared in the
 * lines of the piece. The files that define their methods are only named when they are in the part.
 */
function classesOfPart(content: PartContent): BundleClass[] {
  const pathsOfPart = new Set(content.sections.map((section) => section.file.path));
  const classes: BundleClass[] = [];
  for (const section of content.sections) {
    const piece = section.piece;
    for (const bundleClass of content.classesByFile.get(section.file.path) ?? []) {
      if (piece === undefined || (bundleClass.line >= piece.firstLine && bundleClass.line <= piece.lastLine)) {
        classes.push({ ...bundleClass, definitionFiles: bundleClass.definitionFiles.filter((file) => pathsOfPart.has(file)) });
      }
    }
  }
  return classes;
}

function classLine(bundleClass: BundleClass, rootPath: string): string {
  const definitions = bundleClass.definitionFiles.map((file) => `\`${absolutePathOf(rootPath, file)}\``).join(', ');
  const methods = definitions === '' ? '' : `; methods defined in ${definitions}`;
  return `- \`${bundleClass.id}\` (${bundleClass.kind}): \`${absolutePathOf(rootPath, bundleClass.file)}\` line ${bundleClass.line}${methods}`;
}

/** The name of the root folder, for the title: `project` for `C:/work/project`. */
function projectNameOf(rootPath: string): string {
  return path.posix.basename(rootPath) || rootPath;
}

/** A folder or a file of the tree. Only a folder has children. */
interface TreeEntry {
  label: string;
  children?: TreeEntry[];
}

/** The tree of the files of the part, drawn like the `tree` command does, each folder sorted by name. */
function fileTreeLines(content: PartContent): string[] {
  const root: TreeEntry = { label: content.rootPath.endsWith('/') ? content.rootPath : `${content.rootPath}/`, children: [] };
  for (const section of content.sections) {
    const segments = section.file.path.split('/');
    const fileName = segments.pop() ?? section.file.path;
    let folder = root;
    for (const segment of segments) {
      folder = childFolder(folder, `${segment}/`);
    }
    folder.children?.push({ label: `${fileName} (${sectionDetails(section)})` });
  }
  const lines = [root.label];
  appendTreeLines(root.children ?? [], '', lines);
  return lines;
}

/** The folder with this label in `parent`, created when it is not there yet. */
function childFolder(parent: TreeEntry, label: string): TreeEntry {
  const children = parent.children ?? [];
  const existing = children.find((child) => child.children !== undefined && child.label === label);
  if (existing !== undefined) {
    return existing;
  }
  const folder: TreeEntry = { label, children: [] };
  children.push(folder);
  return folder;
}

function sectionDetails(section: FileSection): string {
  const piece = section.piece;
  if (piece === undefined) {
    return `${formatSize(section.file.byteCount)}, ${countOf(section.file.lineCount, 'line')}`;
  }
  return `piece ${piece.number} of ${piece.count}: ${formatSize(piece.byteCount)}, lines ${piece.firstLine} to ${piece.lastLine}`;
}

function appendTreeLines(entries: TreeEntry[], prefix: string, lines: string[]): void {
  const sorted = [...entries].sort((first, second) => (first.label < second.label ? -1 : first.label > second.label ? 1 : 0));
  sorted.forEach((entry, index) => {
    const isLast = index === sorted.length - 1;
    lines.push(`${prefix}${isLast ? '└── ' : '├── '}${entry.label}`);
    if (entry.children !== undefined) {
      appendTreeLines(entry.children, prefix + (isLast ? '    ' : '│   '), lines);
    }
  });
}

/** A size for a reader: `812 B`, `1.2 KB`, `3.4 MB`, with 1 KB = 1000 bytes. */
export function formatSize(byteCount: number): string {
  if (byteCount < 1000) {
    return `${byteCount} B`;
  }
  if (byteCount < 1_000_000) {
    return `${trimmedDecimal(byteCount / 1000)} KB`;
  }
  return `${trimmedDecimal(byteCount / 1_000_000)} MB`;
}

/** One decimal, without a useless `.0`: `1.2`, `250`. */
function trimmedDecimal(value: number): string {
  return value.toFixed(1).replace(/\.0$/, '');
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

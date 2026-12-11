// Reads source files and writes them as a source bundle: one or several Markdown files for a
// language model (sourceBundle.ts, spec §4.7).
//
// The work is in three steps, so that the user can be shown what an export will hold before
// anything is written (sourceBundlePreview.ts): the files are read once, the texts of the
// Markdown files are built from all of them or from some of them, then these texts are written.

import { readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Graph } from '../shared/graphModel';
import { estimateSchemaTokens, estimateSourceTokens } from '../shared/tokenEstimate';
import { findGitRepository } from './gitRepository';
import { BundleGitLocation, buildSourceBundle, contextBytesOf, partFileName } from './sourceBundle';
import { BundleSourceFile } from './sourceBundleFile';
import { BUNDLE_MARKER, BundleContext, BundleOrigin, classesOfFiles, formatSize } from './sourceBundleIndex';

export interface BundleRequest {
  /** Absolute path of the folder that `files` are relative to. */
  root: string;
  /** Paths relative to `root`, with `/`. */
  files: string[];
  /** The graph that tells which classes the files declare, when it has the same root. */
  graph: Graph | undefined;
  /** Path of the first Markdown file. The next ones are written beside it (`name-2.md`). */
  targetPath: string;
  /** For example `2026-12-08`. */
  exportDate: string;
  /** How the files were chosen; from a diagram when it is left out. */
  origin?: BundleOrigin;
  /** The schema and the interface of the classes, for the top of the first Markdown file. */
  context?: BundleContext;
  /** The largest size of a Markdown file in bytes: see `BundleOptions.maxPartBytes`. */
  maxPartBytes?: number;
}

export interface BundleResult {
  /** The Markdown files that were written, in order. */
  partPaths: string[];
  /** Their total size in bytes. */
  byteCount: number;
  /** An estimate of their size in tokens (src/shared/tokenEstimate.ts). */
  tokenCount: number;
  exportedFileCount: number;
  /** The files of the request that do not exist any more. */
  missingFiles: string[];
  /** Parts of an earlier, longer export with the same name, which were deleted. */
  removedPartCount: number;
}

/** The files of an export once they are read, with what a bundle says about where they are. */
export interface BundleSources {
  /** Absolute path of the folder that the paths of the files are relative to. */
  root: string;
  /** The files that exist, with their content, in the order of the request. */
  sourceFiles: BundleSourceFile[];
  /** The files of the request that do not exist any more. */
  missingFiles: string[];
  /** Undefined when the files are not in a git repository. */
  git: BundleGitLocation | undefined;
  /** The graph that tells which classes the files declare, when there is one. */
  graph: Graph | undefined;
}

/** What the texts of a bundle depend on, beside its files. */
export interface BundleContentOptions {
  /** For example `2026-12-08`. */
  exportDate: string;
  origin?: BundleOrigin;
  context?: BundleContext;
  maxPartBytes?: number;
}

/** The size of the Markdown files of a bundle. */
export interface BundleSize {
  /** Number of Markdown files. */
  partCount: number;
  byteCount: number;
  /** An estimate of the size in tokens (src/shared/tokenEstimate.ts). */
  tokenCount: number;
}

export async function writeSourceBundle(request: BundleRequest): Promise<BundleResult> {
  const sources = await readBundleSources(request.root, request.files, request.graph);
  if (sources.sourceFiles.length === 0) {
    throw new Error(`None of the ${request.files.length} files exists any more in ${request.root}.`);
  }
  const parts = buildBundleParts(sources, undefined, request);
  const written = await writeBundleParts(parts, request.targetPath);
  const size = measureBundleParts(parts, request.context);
  return {
    partPaths: written.partPaths,
    byteCount: size.byteCount,
    tokenCount: size.tokenCount,
    exportedFileCount: sources.sourceFiles.length,
    missingFiles: sources.missingFiles,
    removedPartCount: written.removedPartCount,
  };
}

/** Reads the files of an export, and finds the git repository that they are in. `files` are relative to `root`. */
export async function readBundleSources(root: string, files: string[], graph: Graph | undefined): Promise<BundleSources> {
  const sourceFiles: BundleSourceFile[] = [];
  const missingFiles: string[] = [];
  for (const relativePath of files) {
    const bytes = await readIfExists(path.join(root, relativePath));
    if (bytes === undefined) {
      missingFiles.push(relativePath);
    } else {
      sourceFiles.push({ path: relativePath, bytes });
    }
  }
  return { root, sourceFiles, missingFiles, git: await findGitLocation(root), graph };
}

/**
 * The texts of the Markdown files of a bundle, in order. `chosenPaths` are the files to put in
 * it, among those that were read; all of them when it is left out.
 */
export function buildBundleParts(sources: BundleSources, chosenPaths: ReadonlySet<string> | undefined, options: BundleContentOptions): string[] {
  const sourceFiles = chosenPaths === undefined ? sources.sourceFiles : sources.sourceFiles.filter((file) => chosenPaths.has(file.path));
  const exportedPaths = sourceFiles.map((file) => file.path);
  return buildSourceBundle(sourceFiles, {
    rootPath: portablePath(sources.root),
    git: sources.git,
    exportDate: options.exportDate,
    origin: options.origin,
    context: options.context,
    classes: sources.graph === undefined ? [] : classesOfFiles(sources.graph, exportedPaths),
    maxPartBytes: options.maxPartBytes,
  });
}

/**
 * The size of the Markdown files of a bundle. `context` is the schema and the interface that
 * were written in them: their characters count for more tokens than those of source files.
 */
export function measureBundleParts(parts: string[], context?: BundleContext): BundleSize {
  const characterCount = parts.reduce((total, part) => total + part.length, 0);
  const contextCharacterCount = (context?.schema?.length ?? 0) + (context?.interfaceText?.length ?? 0);
  return {
    partCount: parts.length,
    byteCount: parts.reduce((total, part) => total + Buffer.byteLength(part), 0),
    tokenCount: estimateSourceTokens(characterCount - contextCharacterCount) + estimateSchemaTokens(contextCharacterCount),
  };
}

/**
 * The size of a bundle for a reader: `143 KB, about 35,700 tokens, in 2 Markdown files`.
 * With a budget of tokens (the setting classScanner.markdownTokenBudget; 0 for none), the
 * tokens are compared with it: `about 35,700 tokens (24% of 150,000)`, or
 * `about 162,300 tokens (12,300 over the budget of 150,000)`.
 */
export function describeBundleSize(size: BundleSize, tokenBudget = 0): string {
  let tokens = `about ${formatCount(size.tokenCount)} tokens`;
  if (tokenBudget > 0 && size.tokenCount > tokenBudget) {
    tokens += ` (${formatCount(size.tokenCount - tokenBudget)} over the budget of ${formatCount(tokenBudget)})`;
  } else if (tokenBudget > 0) {
    tokens += ` (${Math.round((size.tokenCount / tokenBudget) * 100)}% of ${formatCount(tokenBudget)})`;
  }
  return `${formatSize(size.byteCount)}, ${tokens}, in ${size.partCount} Markdown ${size.partCount === 1 ? 'file' : 'files'}`;
}

/** A whole number with its thousands apart: `35,700`. */
export function formatCount(count: number): string {
  return count.toLocaleString('en-US');
}

/** True when the schema and the interface leave room for source files in the first Markdown file (see `ContextTooLargeError`). */
export function contextFitsInPart(context: BundleContext | undefined, maxPartBytes: number): boolean {
  return contextBytesOf(context) <= maxPartBytes / 2;
}

/**
 * Writes the Markdown files of a bundle: the first one at `targetPath`, the next ones beside
 * it. Then deletes the files that an earlier, longer export left after them.
 */
export async function writeBundleParts(parts: string[], targetPath: string): Promise<{ partPaths: string[]; removedPartCount: number }> {
  const partPaths = parts.map((_part, index) => partPath(targetPath, index + 1));
  for (let index = 0; index < parts.length; index++) {
    await writeFile(partPaths[index], parts[index], 'utf8');
  }
  return { partPaths, removedPartCount: await removeLeftoverParts(targetPath, parts.length) };
}

/**
 * An absolute path as the bundle writes it: with `/` on every system, and on Windows with the
 * letter of the drive in upper case (`C:/work/project`), which VS Code gives in lower case.
 */
export function portablePath(folderPath: string): string {
  const withSlashes = path.resolve(folderPath).split(path.sep).join('/');
  return withSlashes.replace(/^[a-z]:/, (drive) => drive.toUpperCase());
}

/** The git repository that contains the root folder of the files, and where that folder is in it. */
async function findGitLocation(root: string): Promise<BundleGitLocation | undefined> {
  const repository = await findGitRepository(root);
  if (repository === undefined) {
    return undefined;
  }
  // `path.relative` compares as the system does: on Windows it ignores the case, which git and VS Code may write differently.
  const rootInRepository = path.relative(repository.rootPath, root);
  if (rootInRepository.startsWith('..') || path.isAbsolute(rootInRepository)) {
    return undefined;
  }
  return {
    rootPath: portablePath(repository.rootPath),
    branch: repository.branch,
    commit: repository.commit,
    rootInRepository: rootInRepository.split(path.sep).join('/'),
  };
}

function partPath(targetPath: string, partNumber: number): string {
  return path.join(path.dirname(targetPath), partFileName(path.basename(targetPath), partNumber));
}

/**
 * Deletes the parts that an earlier export left after the last part of this one: given to a
 * language model with the new parts, they would add old code to it. Only the files that follow
 * the new parts without a gap and that start with the marker of a bundle are deleted.
 */
async function removeLeftoverParts(targetPath: string, partCount: number): Promise<number> {
  let removedCount = 0;
  for (let partNumber = partCount + 1; ; partNumber++) {
    const leftoverPath = partPath(targetPath, partNumber);
    const content = await readIfExists(leftoverPath);
    if (content === undefined || !content.toString('utf8').startsWith(BUNDLE_MARKER)) {
      return removedCount;
    }
    await unlink(leftoverPath);
    removedCount++;
  }
}

/** The bytes of a file, or undefined when there is no such file. */
async function readIfExists(filePath: string): Promise<Buffer | undefined> {
  try {
    return await readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

// Reads source files and writes them as a source bundle: one or several Markdown files for a
// language model (sourceBundle.ts, spec §4.7).

import { readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Graph } from '../shared/graphModel';
import { findGitRepository } from './gitRepository';
import { BundleGitLocation, buildSourceBundle, partFileName } from './sourceBundle';
import { BundleSourceFile } from './sourceBundleFile';
import { BUNDLE_MARKER, classesOfFiles } from './sourceBundleIndex';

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
  /** Only for tests: see `BundleOptions.maxPartBytes`. */
  maxPartBytes?: number;
}

export interface BundleResult {
  /** The Markdown files that were written, in order. */
  partPaths: string[];
  /** Their total size in bytes. */
  byteCount: number;
  /** Their total size in characters, for an estimate in tokens. */
  characterCount: number;
  exportedFileCount: number;
  /** The files of the request that do not exist any more. */
  missingFiles: string[];
  /** Parts of an earlier, longer export with the same name, which were deleted. */
  removedPartCount: number;
}

export async function writeSourceBundle(request: BundleRequest): Promise<BundleResult> {
  const sourceFiles: BundleSourceFile[] = [];
  const missingFiles: string[] = [];
  for (const relativePath of request.files) {
    const bytes = await readIfExists(path.join(request.root, relativePath));
    if (bytes === undefined) {
      missingFiles.push(relativePath);
    } else {
      sourceFiles.push({ path: relativePath, bytes });
    }
  }
  if (sourceFiles.length === 0) {
    throw new Error(`None of the ${request.files.length} files exists any more in ${request.root}.`);
  }
  const exportedPaths = sourceFiles.map((file) => file.path);
  const parts = buildSourceBundle(sourceFiles, {
    rootPath: portablePath(request.root),
    git: await findGitLocation(request.root),
    exportDate: request.exportDate,
    classes: request.graph === undefined ? [] : classesOfFiles(request.graph, exportedPaths),
    maxPartBytes: request.maxPartBytes,
  });
  const partPaths = parts.map((_part, index) => partPath(request.targetPath, index + 1));
  for (let index = 0; index < parts.length; index++) {
    await writeFile(partPaths[index], parts[index], 'utf8');
  }
  return {
    partPaths,
    byteCount: parts.reduce((total, part) => total + Buffer.byteLength(part), 0),
    characterCount: parts.reduce((total, part) => total + part.length, 0),
    exportedFileCount: sourceFiles.length,
    missingFiles,
    removedPartCount: await removeLeftoverParts(request.targetPath, parts.length),
  };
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

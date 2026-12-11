// Finds the classes of the diagram that Markdown files of sources are about (spec §4.6): the
// Markdown files that classScanner generates for a language model name the source files that
// they hold (src/shared/bundleDocuments.ts), and the graph tells which classes these files
// declare or implement.

import { BundleDocument } from '../../shared/bundleDocuments';
import { Graph } from '../../shared/graphModel';

/** The classes of some documents, and how their files were recognized in the graph. */
export interface BundleClasses {
  /** In the order of the graph. */
  classIds: string[];
  /**
   * `absolutePath`: the usual case. `patchPath`: no file of the graph has the absolute path of a
   * document, so the Markdown files come from another folder or another machine, and the files
   * were recognized by their path in the repository.
   */
  matchedBy: 'absolutePath' | 'patchPath';
}

/**
 * The classes of the graph that the source files of the documents declare or implement.
 * Forward-declared classes, which have no code in the scanned files, are left out.
 */
export function classesOfBundleDocuments(graph: Graph, documents: BundleDocument[]): BundleClasses {
  const byAbsolutePath = classesOfFiles(graph, filesWithAbsolutePaths(graph, documents));
  if (byAbsolutePath.length > 0) {
    return { classIds: byAbsolutePath, matchedBy: 'absolutePath' };
  }
  return { classIds: classesOfFiles(graph, filesWithPatchPaths(graph, documents)), matchedBy: 'patchPath' };
}

/** For each file of the graph, whether a document has its absolute path. */
function filesWithAbsolutePaths(graph: Graph, documents: BundleDocument[]): boolean[] {
  const wanted = new Set(documents.map((document) => comparablePath(document.sourcePath)));
  const root = graph.root.replace(/[\\/]+$/, '');
  return graph.files.map((relativePath) => wanted.has(comparablePath(`${root}/${relativePath}`)));
}

/**
 * For each file of the graph, whether a document has its path for patches. The two paths do
 * not start at the same folder: the path for patches starts at the root of the git repository,
 * which is usually above the root of the graph (`project/src/engine.cpp` for `src/engine.cpp`),
 * and without git at the root of the export, which may be under it. So a document is a file
 * when one path ends with the other, at a folder. A document that fits several files this way
 * (`engine.cpp` in two folders) is left out: nothing tells which one it is.
 */
function filesWithPatchPaths(graph: Graph, documents: BundleDocument[]): boolean[] {
  const isWanted = graph.files.map(() => false);
  const patchPaths = new Set(documents.map((document) => document.patchPath).filter((patchPath) => patchPath !== ''));
  for (const patchPath of patchPaths) {
    const matches: number[] = [];
    graph.files.forEach((relativePath, index) => {
      if (endsWithPath(patchPath, relativePath) || endsWithPath(relativePath, patchPath)) {
        matches.push(index);
      }
    });
    if (matches.length === 1) {
      isWanted[matches[0]] = true;
    }
  }
  return isWanted;
}

/** True when `longPath` is `shortPath`, or ends with it after a folder. Both are written with `/`. */
function endsWithPath(longPath: string, shortPath: string): boolean {
  return longPath === shortPath || longPath.endsWith(`/${shortPath}`);
}

function classesOfFiles(graph: Graph, isWanted: boolean[]): string[] {
  const classIds: string[] = [];
  for (const node of graph.nodes) {
    const files = [node.file, ...(node.definitionFiles ?? [])];
    if (!node.isExternal && files.some((file) => isWanted[file])) {
      classIds.push(node.id);
    }
  }
  return classIds;
}

/**
 * A path in a form that compares equal for the same file: with `/`, and without case on
 * Windows, which is known by the letter of the drive. VS Code and the Markdown files do not
 * write that letter in the same case.
 */
function comparablePath(filePath: string): string {
  const withSlashes = filePath.replace(/\\/g, '/');
  return /^[a-zA-Z]:/.test(withSlashes) ? withSlashes.toLowerCase() : withSlashes;
}

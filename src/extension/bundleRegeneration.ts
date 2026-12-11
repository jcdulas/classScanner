// Finds what a Markdown export of sources was made of, from its Markdown files alone, so that
// it can be generated again in place with the files as they are now (spec §4.7). The Markdown
// files name their source files (src/shared/bundleDocuments.ts): nothing else has to be kept.
//
// This module only reads texts and names: regenerateFlow.ts reads and writes the files.

import { documentsOfBundle, rootOfBundle } from '../shared/bundleDocuments';
import { BundleOrigin, ContextSource, INTERFACE_TAG, SCHEMA_TAG, contextSourceOfBundle, originOfBundle } from './sourceBundleIndex';

/** What an export on disk was made of. */
export interface ExportDescription {
  /** Absolute path of the root folder of its source files, written with `/`. */
  root: string;
  /** Paths of its source files relative to `root`, with `/`, each once, in the order of the Markdown files. */
  files: string[];
  origin: BundleOrigin;
  /** Whether its first Markdown file holds the schema, and the interface, of its classes. */
  hadSchema: boolean;
  hadInterface: boolean;
  /** What these two texts were written from; undefined for an export without them, or made before this was recorded. */
  contextSource?: ContextSource;
}

/**
 * Groups the Markdown files of one folder into exports. `bundleNames` are the names of the
 * files that are parts of exports. Returns, for the name of each first part (`engine.md`), the
 * names of its parts in order (`engine.md`, `engine-2.md`, `engine-3.md`).
 */
export function groupBundleParts(bundleNames: string[]): Map<string, string[]> {
  const names = new Set(bundleNames);
  const numberedParts = new Map<string, { name: string; number: number }[]>();
  const firstNames: string[] = [];
  for (const name of bundleNames) {
    // `engine-2.md` is a part of `engine.md` when that file is an export too; else it is an export of its own.
    const numbered = /^(.*)-(\d+)(\.md)$/i.exec(name);
    const firstName = numbered === null ? undefined : `${numbered[1]}${numbered[3]}`;
    if (numbered !== null && firstName !== undefined && names.has(firstName) && Number(numbered[2]) >= 2) {
      numberedParts.set(firstName, [...(numberedParts.get(firstName) ?? []), { name, number: Number(numbered[2]) }]);
    } else {
      firstNames.push(name);
    }
  }
  const groups = new Map<string, string[]>();
  for (const firstName of firstNames.sort()) {
    const nextParts = (numberedParts.get(firstName) ?? []).sort((first, second) => first.number - second.number);
    groups.set(firstName, [firstName, ...nextParts.map((part) => part.name)]);
  }
  return groups;
}

/** What the export with these Markdown files, given in order, was made of. Undefined when they name no source file. */
export function describeExport(partTexts: string[]): ExportDescription | undefined {
  const root = partTexts.length === 0 ? undefined : rootOfBundle(partTexts[0]);
  if (root === undefined) {
    return undefined;
  }
  const prefix = root.endsWith('/') ? root : `${root}/`;
  const files = new Set<string>();
  for (const text of partTexts) {
    for (const document of documentsOfBundle(text)) {
      if (document.sourcePath.startsWith(prefix)) {
        files.add(document.sourcePath.slice(prefix.length));
      }
    }
  }
  if (files.size === 0) {
    return undefined;
  }
  // The two texts of the diagram are in the first part, before its documents, each tag on a line of its own.
  const documentsStart = partTexts[0].indexOf('\n<documents>\n');
  const frame = documentsStart < 0 ? partTexts[0] : partTexts[0].slice(0, documentsStart);
  const description: ExportDescription = {
    root,
    files: Array.from(files),
    origin: originOfBundle(frame),
    hadSchema: frame.includes(`\n<${SCHEMA_TAG}>\n`),
    hadInterface: frame.includes(`\n<${INTERFACE_TAG}>\n`),
  };
  const contextSource = contextSourceOfBundle(frame);
  if (contextSource !== undefined) {
    description.contextSource = contextSource;
  }
  return description;
}

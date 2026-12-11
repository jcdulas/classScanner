// Builds a source bundle: source files put one after the other in Markdown files, to give
// them to a language model that analyzes the code and writes git patches (spec §4.7).
//
// A bundle has one part per Markdown file. A part is structured with tags, the way Claude
// reads long documents best. It starts with a description of the files that it holds (how to
// read it, their tree with their sizes, their classes); then come the documents of these
// files, each with the complete, unchanged content of a file (sourceBundleFile.ts). The texts
// around the documents are the frame of the part (sourceBundleIndex.ts). The files that go together, such as a header and its source file,
// follow each other (sourceBundleOrder.ts). A part never exceeds a size, 250 KB by default, so
// a bundle has as many parts as it needs. A part describes nothing of the other parts: it can
// be used alone.
//
// This module only builds texts: sourceBundleWriter.ts reads and writes the files.

import path from 'node:path';
import { BundleSourceFile, FileSection, absolutePathOf, describeFile, longestPieceOf, renderFileSections } from './sourceBundleFile';
import { BundleClass, BundleContext, BundleOrigin, BundleRepository, PartContent, PartFrame, formatSize, renderPartFrame } from './sourceBundleIndex';
import { FileLink, groupRelatedFiles } from './sourceBundleOrder';

/** The largest Markdown file that the tools that receive the export accept: 250 KB. */
export const MAX_PART_BYTES = 250_000;

/**
 * Part numbers used to measure a frame before the number of parts is known: no frame has
 * longer ones, so the real frame is never larger than the measured one.
 */
const LONGEST_PART_NUMBER = 9999;

/**
 * Room left free when the largest section of a file is computed. The frame of a part gives
 * totals (size, lines, tokens) whose number of digits is only known once the file is cut.
 */
const FRAME_MARGIN_BYTES = 64;

/** The git repository of the files, and where their root folder is in it. */
export interface BundleGitLocation extends BundleRepository {
  /** Path of the root folder of the files relative to the root of the repository, with `/`; empty when they are the same folder. */
  rootInRepository: string;
}

export interface BundleOptions {
  /** Absolute path of the root folder of the files, with `/` on every system: the bundle writes absolute paths. */
  rootPath: string;
  /** Undefined when the files are not in a git repository. */
  git: BundleGitLocation | undefined;
  /** For example `2026-12-08`. */
  exportDate: string;
  /** How the files were chosen; from a diagram when it is left out. */
  origin?: BundleOrigin;
  /** The classes that the files declare, to list them and to keep their files together. */
  classes: BundleClass[];
  /** The schema and the interface of the classes, written at the top of the first part; none when it is left out. */
  context?: BundleContext;
  /** The largest size of a part in bytes; `MAX_PART_BYTES` when it is left out. */
  maxPartBytes?: number;
}

/** Thrown when the schema and the interface leave too little room for source files in the first part. */
export class ContextTooLargeError extends Error {
  constructor(contextBytes: number, maxPartBytes: number) {
    super(
      `The schema and the interface of the classes take ${formatSize(contextBytes)}, more than half of a Markdown file of ${formatSize(maxPartBytes)}: leave one of them out.`,
    );
    this.name = 'ContextTooLargeError';
  }
}

/** The size of the schema and of the interface of the classes, without the tags around them. */
export function contextBytesOf(context: BundleContext | undefined): number {
  const texts = [context?.schema, context?.interfaceText].filter((text): text is string => text !== undefined);
  return texts.reduce((total, text) => total + Buffer.byteLength(text), 0);
}

/** The name of a part: the first one has the name of the export, the next ones add their number (`sources-2.md`). */
export function partFileName(firstFileName: string, partNumber: number): string {
  if (partNumber === 1) {
    return firstFileName;
  }
  const { name, ext } = path.parse(firstFileName);
  return `${name}-${partNumber}${ext}`;
}

/**
 * The path of the first Markdown file of an export written in a folder. The files take the name
 * of their folder (`engine-context/engine-context.md`, then `engine-context-2.md`): each export
 * has its folder, and the files of two exports can still be attached to the same question.
 */
export function firstPartPath(folder: string): string {
  // The root of a drive has no name.
  const name = path.basename(path.resolve(folder)) || 'sources';
  return path.join(folder, `${name}.md`);
}

/** The texts of the Markdown files of the bundle, in order. */
export function buildSourceBundle(sourceFiles: BundleSourceFile[], options: BundleOptions): string[] {
  if (sourceFiles.length === 0) {
    throw new Error('No file to export.');
  }
  const maxPartBytes = options.maxPartBytes ?? MAX_PART_BYTES;
  const hasContext = options.context?.schema !== undefined || options.context?.interfaceText !== undefined;
  // The first part must keep room for source files: a file is never cut to make room for what describes it.
  if (contextBytesOf(options.context) > maxPartBytes / 2) {
    throw new ContextTooLargeError(contextBytesOf(options.context), maxPartBytes);
  }
  const classesByFile = new Map<string, BundleClass[]>();
  for (const bundleClass of options.classes) {
    classesByFile.set(bundleClass.file, [...(classesByFile.get(bundleClass.file) ?? []), bundleClass]);
  }
  /**
   * The frame of a part that holds these sections, with the given place among the parts.
   * `isFirstPart` is apart from the number because a frame is also measured with the longest
   * numbers: only the first part holds the schema and the interface.
   */
  const frameOf = (sections: FileSection[], partNumber: number, partCount: number, isFirstPart: boolean): PartFrame => {
    const content: PartContent = {
      rootPath: options.rootPath,
      repository: options.git,
      exportDate: options.exportDate,
      origin: options.origin ?? 'diagram',
      partNumber,
      partCount,
      sections,
      classesByFile,
      context: isFirstPart ? options.context : undefined,
    };
    return renderPartFrame(content);
  };
  const longestFrameBytes = (sections: FileSection[], isFirstPart: boolean) => {
    const frame = frameOf(sections, LONGEST_PART_NUMBER, LONGEST_PART_NUMBER, isFirstPart);
    return Buffer.byteLength(frame.start) + Buffer.byteLength(frame.end);
  };
  /** Whether a part can hold these sections, with the frame that it then has. */
  const fitsInPart = (sections: FileSection[], isFirstPart: boolean) => longestFrameBytes(sections, isFirstPart) + sectionBytes(sections) <= maxPartBytes;

  const sectionsOf = (sourceFile: BundleSourceFile): FileSection[] => {
    const file = describeFile(sourceFile, { absolutePath: absolutePathOf(options.rootPath, sourceFile.path), patchPath: patchPathOf(sourceFile.path, options) });
    // The largest section of a file is what a part can hold inside the frame of that file alone.
    // A file that has to be cut is cut for the first part, the one with the least room: its
    // pieces then fit in any part.
    const frameAlone = longestFrameBytes([{ file, piece: longestPieceOf(file), text: '' }], hasContext);
    return renderFileSections(file, maxPartBytes - frameAlone - FRAME_MARGIN_BYTES);
  };

  // The file that declares a class goes with the files that define its methods.
  const classLinks = options.classes.flatMap((bundleClass) => bundleClass.definitionFiles.map((file): FileLink => [bundleClass.file, file]));
  const sourceFileByPath = new Map(sourceFiles.map((file) => [file.path, file]));
  const groups = groupRelatedFiles(Array.from(sourceFileByPath.keys()), classLinks);

  const parts: FileSection[][] = [[]];
  for (const group of groups) {
    const groupSections = group.flatMap((filePath) => {
      const sourceFile = sourceFileByPath.get(filePath);
      return sourceFile === undefined ? [] : sectionsOf(sourceFile);
    });
    // The files of a group stay in one part when they can: the group starts the next part
    // when the current one has no room for all of it.
    if (parts[parts.length - 1].length > 0 && !fitsInPart([...parts[parts.length - 1], ...groupSections], parts.length === 1)) {
      parts.push([]);
    }
    // A group that is larger than a part goes on in the next parts, section by section.
    for (const section of groupSections) {
      const currentPart = parts[parts.length - 1];
      if (currentPart.length > 0 && !fitsInPart([...currentPart, section], parts.length === 1)) {
        parts.push([section]);
      } else {
        currentPart.push(section);
      }
    }
  }

  return parts.map((partSections, partIndex) => {
    const frame = frameOf(partSections, partIndex + 1, parts.length, partIndex === 0);
    const text = frame.start + partSections.map((section) => section.text).join('') + frame.end;
    if (Buffer.byteLength(text) > maxPartBytes) {
      // Cannot happen: the parts were filled with a frame at least as long as this one.
      throw new Error(`Part ${partIndex + 1} of the export is larger than ${maxPartBytes} bytes.`);
    }
    return text;
  });
}

/** The path that names a file in a git patch: relative to the root of the repository, or to the root folder without a repository. */
function patchPathOf(relativePath: string, options: BundleOptions): string {
  const rootInRepository = options.git?.rootInRepository ?? '';
  return rootInRepository === '' ? relativePath : `${rootInRepository}/${relativePath}`;
}

function sectionBytes(sections: FileSection[]): number {
  return sections.reduce((total, section) => total + Buffer.byteLength(section.text), 0);
}

// One source file inside a source bundle (sourceBundle.ts): what is said about it, and its
// content, in a `<document>` tag.
//
// The content must come out of the Markdown file exactly as it went in (spec §4.7). Three
// things need care:
//   - the encoding: a file that is not valid UTF-8 is read as ISO-8859-1, where each byte is
//     the character with the same number, so that no byte is lost;
//   - the tag around the content, whose closing tag must not be in the file;
//   - the end of the file: the closing tag needs a line of its own, so a line break is added
//     after a content that does not end with one, and the document says so.

import { isUtf8 } from 'node:buffer';

/** A file to put in a bundle: its path relative to the root of the project, with `/`, and its bytes. */
export interface BundleSourceFile {
  path: string;
  bytes: Uint8Array;
}

/** A file of a bundle with its text and what its section says about it. */
export interface DescribedFile {
  /** Relative to the root of the project, with `/`. */
  path: string;
  /** Absolute, with `/` on every system: the `<source>` of its document. */
  absolutePath: string;
  /** The path to name the file with in a git patch: relative to the root of the git repository, with `/`. */
  patchPath: string;
  text: string;
  encoding: 'UTF-8' | 'ISO-8859-1';
  byteCount: number;
  lineCount: number;
  /** For example `LF line endings`. */
  lineEndings: string;
}

/** The two paths that a bundle writes for a file, both with `/`. */
export interface FilePaths {
  absolutePath: string;
  patchPath: string;
}

/** Written in the document of a content whose last line break is not in the file. */
export const ADDED_LINE_BREAK_NOTE =
  'The content does not end with a line break in the file: the line break before the closing tag was added.';

const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);

/** Below this room for the content of a piece, a part is too small to hold anything useful. */
const MINIMUM_PIECE_BYTES = 16;

export function describeFile(file: BundleSourceFile, paths: FilePaths): DescribedFile {
  const bytes = Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength);
  const { text, encoding } = decodeFile(file);
  const lineBreakCount = countOccurrences(text, '\n');
  const endsInsideLine = text !== '' && !text.endsWith('\n');
  return {
    path: file.path,
    absolutePath: paths.absolutePath,
    patchPath: paths.patchPath,
    text,
    encoding,
    byteCount: bytes.length,
    lineCount: lineBreakCount + (endsInsideLine ? 1 : 0),
    lineEndings: describeLineEndings(lineBreakCount, countOccurrences(text, '\r\n')),
  };
}

/** The number of characters of a file as a bundle writes it, for an estimate of its size in tokens. */
export function characterCountOf(file: BundleSourceFile): number {
  return decodeFile(file).text.length;
}

/** The text of a file: UTF-8 when its bytes are valid UTF-8, else ISO-8859-1, which loses no byte. */
function decodeFile(file: BundleSourceFile): { text: string; encoding: 'UTF-8' | 'ISO-8859-1' } {
  const bytes = Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength);
  const encoding = isUtf8(bytes) ? 'UTF-8' : 'ISO-8859-1';
  return { text: bytes.toString(encoding === 'UTF-8' ? 'utf8' : 'latin1'), encoding };
}

/**
 * The Markdown sections of a file, each of at most `maxSectionBytes` bytes: one section with the
 * whole file, or one section per piece when the file is too large for a part.
 */
export function renderFileSections(file: DescribedFile, maxSectionBytes: number): FileSection[] {
  const wholeFile = renderSection(file, undefined);
  if (Buffer.byteLength(wholeFile) <= maxSectionBytes) {
    return [{ file, text: wholeFile }];
  }
  // The room left for the content of a piece: a section with the longest numbers it can have
  // and no content, and the line break that may be added before the closing tag.
  const maxPieceBytes = maxSectionBytes - Buffer.byteLength(renderSection(file, longestPieceOf(file))) - 1;
  if (maxPieceBytes < MINIMUM_PIECE_BYTES) {
    throw new Error(`The maximum size of a Markdown file is too small for ${file.path}.`);
  }
  const texts = cutIntoPieces(file.text, maxPieceBytes);
  const sections: FileSection[] = [];
  let firstLine = 1;
  texts.forEach((text, index) => {
    const lineBreakCount = countOccurrences(text, '\n');
    // A piece that ends inside a line shares that line with the next piece.
    const lastLine = firstLine + lineBreakCount - (text.endsWith('\n') ? 1 : 0);
    const byteCount = Buffer.byteLength(text, file.encoding === 'UTF-8' ? 'utf8' : 'latin1');
    const piece: FilePiece = { text, number: index + 1, count: texts.length, firstLine, lastLine, byteCount };
    sections.push({ file, piece, text: renderSection(file, piece) });
    firstLine += lineBreakCount;
  });
  return sections;
}

/** A part of the text of a file that is too large for one Markdown file. */
export interface FilePiece {
  text: string;
  /** 1-based. */
  number: number;
  count: number;
  firstLine: number;
  lastLine: number;
  /** Size of the piece in the file. */
  byteCount: number;
}

/** The Markdown section of a file, or of one piece of a file that is too large for one Markdown file. */
export interface FileSection {
  file: DescribedFile;
  /** Undefined when the section holds the whole file. */
  piece?: FilePiece;
  /** Its `<document>` tag, which ends with a line break. */
  text: string;
}

/**
 * A piece without content whose numbers are as long as those of a piece of the file can be.
 * It is used to measure the room that the texts about a piece take, before the file is cut.
 */
export function longestPieceOf(file: DescribedFile): FilePiece {
  return { text: '', number: 9999, count: 9999, firstLine: file.lineCount, lastLine: file.lineCount, byteCount: file.byteCount };
}

/**
 * The `<document>` of a file or of a piece. The tags are those that Anthropic recommends to
 * give long documents to Claude: `<source>` for where a document comes from and
 * `<document_content>` for its text. They are delimiters for a model, not XML for a parser:
 * the content is written as it is, without entities, so that it stays the text of the file.
 */
function renderSection(file: DescribedFile, piece: FilePiece | undefined): string {
  const text = piece === undefined ? file.text : piece.text;
  const lines = [
    '<document>',
    `<source>${file.absolutePath}</source>`,
    `<patch_path>${file.patchPath}</patch_path>`,
    `<size>${countOf(file.byteCount, 'byte')}, ${countOf(file.lineCount, 'line')}</size>`,
    `<encoding>${file.encoding}, ${file.lineEndings}</encoding>`,
  ];
  if (piece !== undefined) {
    lines.push(`<piece>${piece.number} of ${piece.count}: lines ${piece.firstLine} to ${piece.lastLine} of the file</piece>`);
  }
  if (file.text.startsWith(BYTE_ORDER_MARK)) {
    lines.push('<note>The file starts with a byte order mark (U+FEFF), kept at the start of its content.</note>');
  }
  if (!text.endsWith('\n')) {
    lines.push(`<note>${ADDED_LINE_BREAK_NOTE}</note>`);
  }
  const tag = contentTagFor(file.text);
  lines.push(`<${tag}>`, `${text.endsWith('\n') ? text : `${text}\n`}</${tag}>`, '</document>', '');
  return lines.join('\n');
}

/**
 * The name of the tag around the content of a file: `document_content`, with a number at its
 * end when the file itself contains the closing tag, which would end the content too early.
 */
function contentTagFor(text: string): string {
  let tag = 'document_content';
  for (let suffix = 2; text.includes(`</${tag}>`); suffix++) {
    tag = `document_content_${suffix}`;
  }
  return tag;
}

function describeLineEndings(lineBreakCount: number, windowsLineBreakCount: number): string {
  if (lineBreakCount === 0) {
    return 'no line break';
  }
  if (windowsLineBreakCount === 0) {
    return 'LF line endings';
  }
  return windowsLineBreakCount === lineBreakCount ? 'CRLF line endings' : 'mixed LF and CRLF line endings';
}

/**
 * Cuts a text into pieces of at most `maxBytes` bytes of UTF-8. The pieces put end to end give
 * the text back. A piece ends after a line break, unless a single line is longer than a piece.
 */
function cutIntoPieces(text: string, maxBytes: number): string[] {
  const pieces: string[] = [];
  let piece = '';
  let pieceBytes = 0;
  for (const line of splitAfterLineBreaks(text)) {
    for (const fragment of cutLongLine(line, maxBytes)) {
      const fragmentBytes = Buffer.byteLength(fragment);
      if (pieceBytes + fragmentBytes > maxBytes && piece !== '') {
        pieces.push(piece);
        piece = '';
        pieceBytes = 0;
      }
      piece += fragment;
      pieceBytes += fragmentBytes;
    }
  }
  if (piece !== '') {
    pieces.push(piece);
  }
  return pieces;
}

/** The lines of a text, each with its line break. */
function splitAfterLineBreaks(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  while (start < text.length) {
    const lineBreak = text.indexOf('\n', start);
    const end = lineBreak < 0 ? text.length : lineBreak + 1;
    lines.push(text.slice(start, end));
    start = end;
  }
  return lines;
}

/** A line in fragments of at most `maxBytes` bytes of UTF-8: itself, unless it is longer than that. */
function cutLongLine(line: string, maxBytes: number): string[] {
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= maxBytes) {
    return [line];
  }
  const fragments: string[] = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + maxBytes, bytes.length);
    // A character of several bytes is never cut: in UTF-8 its bytes after the first one are
    // 10xxxxxx, so the cut moves back until it is in front of another kind of byte.
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) {
      end--;
    }
    fragments.push(bytes.toString('utf8', start, end));
    start = end;
  }
  return fragments;
}

/** The absolute path, with `/`, of a file given by its path relative to the root. */
export function absolutePathOf(rootPath: string, relativePath: string): string {
  // The root of a drive already ends with `/`.
  return rootPath.endsWith('/') ? rootPath + relativePath : `${rootPath}/${relativePath}`;
}

/** A number with its noun, in the plural unless there is one: `1 line`, `3 lines`. */
export function countOf(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function countOccurrences(text: string, searched: string): number {
  let count = 0;
  let position = text.indexOf(searched);
  while (position >= 0) {
    count++;
    position = text.indexOf(searched, position + searched.length);
  }
  return count;
}

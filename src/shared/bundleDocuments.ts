// Reads the Markdown files of sources that classScanner generates for a language model
// (spec §4.7), to know which source files they hold. Both sides need it: the webview isolates
// the classes of such files (spec §4.6), and the extension host generates them again.
//
// A Markdown file is read as its reading instructions tell: each source file is in a
// `<document>` tag that starts with `<source>`, its absolute path written with `/`, then
// `<patch_path>`, its path for git patches; its content is in a `<document_content>` tag. The
// content is skipped, so that a source file that itself contains these tags is not taken for
// a document.

/** A source file that a Markdown file of sources holds, whole or as one of its pieces. */
export interface BundleDocument {
  /** Absolute path of the file where the Markdown file was generated, written with `/`. */
  sourcePath: string;
  /** Path of the file relative to the root of its git repository, or of the export without git. */
  patchPath: string;
}

/** What a document starts with; the absolute path of the source file follows. */
const DOCUMENT_START = '<document>\n<source>';
const SOURCE_END = '</source>\n';
const PATCH_PATH_START = '<patch_path>';
const PATCH_PATH_END = '</patch_path>\n';
const FILE_TREE_START = '<file_tree>\n';

/** The documents of a Markdown file of sources, in order. Empty for any other text. A file cut into pieces comes once per piece. */
export function documentsOfBundle(markdown: string): BundleDocument[] {
  const text = withPlainLineEndings(markdown);
  const documents: BundleDocument[] = [];
  let position = 0;
  while (position < text.length) {
    const start = text.indexOf(DOCUMENT_START, position);
    if (start < 0) {
      break;
    }
    const pathStart = start + DOCUMENT_START.length;
    const pathEnd = text.indexOf(SOURCE_END, pathStart);
    if (pathEnd < 0) {
      break;
    }
    const afterSource = pathEnd + SOURCE_END.length;
    // The path for patches is on the line after the source.
    let patchPath = '';
    if (text.startsWith(PATCH_PATH_START, afterSource)) {
      const patchEnd = text.indexOf(PATCH_PATH_END, afterSource);
      patchPath = patchEnd < 0 ? '' : text.slice(afterSource + PATCH_PATH_START.length, patchEnd);
    }
    documents.push({ sourcePath: text.slice(pathStart, pathEnd), patchPath });
    position = endOfDocumentContent(text, pathEnd);
  }
  return documents;
}

/**
 * The root folder of the source files of a Markdown file of sources: the first line of its
 * tree of files, an absolute path written with `/`, without the `/` at its end. Undefined for
 * any other text.
 */
export function rootOfBundle(markdown: string): string | undefined {
  const text = withPlainLineEndings(markdown);
  const start = text.indexOf(FILE_TREE_START);
  if (start < 0) {
    return undefined;
  }
  const lineStart = start + FILE_TREE_START.length;
  const lineEnd = text.indexOf('\n', lineStart);
  const line = lineEnd < 0 ? '' : text.slice(lineStart, lineEnd);
  if (!line.endsWith('/')) {
    return undefined;
  }
  // The root of a drive or of the file system keeps its `/`: `C:/`, `/`.
  const withoutSlash = line.slice(0, -1);
  return withoutSlash === '' || withoutSlash.endsWith(':') ? line : withoutSlash;
}

/** A tool may have changed the line endings of the Markdown file on its way. */
function withPlainLineEndings(markdown: string): string {
  return markdown.replace(/\r\n/g, '\n');
}

/**
 * The position after the content of the document whose `<source>` ends at `from`. The tag of
 * the content ends with a number (`<document_content_2>`) when the source file contains its
 * closing tag, so the closing tag that is looked for is the one of the opening tag that was found.
 */
function endOfDocumentContent(text: string, from: number): number {
  const openingTag = /\n<(document_content(?:_\d+)?)>\n/g;
  openingTag.lastIndex = from;
  const opening = openingTag.exec(text);
  if (opening === null) {
    return text.length;
  }
  const closingTag = `\n</${opening[1]}>`;
  // The content ends with a line break, which is also the one in front of the closing tag: the
  // search starts on the last character of the opening line, for a content that is empty.
  const closing = text.indexOf(closingTag, opening.index + opening[0].length - 1);
  return closing < 0 ? text.length : closing + closingTag.length;
}

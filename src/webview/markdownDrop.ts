// Reads what was dropped on the diagram, to isolate the classes of dropped Markdown files
// (spec §4.6).
//
// A drop carries its files in one of two ways. Files dragged from the file manager of the
// system come as `File` objects, which the webview can read itself. Files dragged from the
// explorer of VS Code come as a list of URIs, which only the extension host can read.

/** The Markdown files of a drop, in one of the two forms. */
export interface DroppedMarkdown {
  /** Files that the webview can read. */
  files: File[];
  /** URIs of the files that the extension host has to read; empty when `files` is not. */
  uris: string[];
  /** True when the drop carried files, Markdown or not: tells a drop of other files from a drop of something else. */
  hasFiles: boolean;
}

/** The data types that VS Code gives to a drag of files of its explorer: a list of URIs, one per line, or as JSON. */
const URI_LIST_TYPE = 'text/uri-list';
const VSCODE_URI_LIST_TYPE = 'resourceurls';

export function droppedMarkdownOf(dataTransfer: DataTransfer): DroppedMarkdown {
  const allFiles = Array.from(dataTransfer.files);
  const files = allFiles.filter((file) => isMarkdownName(file.name));
  if (allFiles.length > 0) {
    return { files, uris: [], hasFiles: true };
  }
  const allUris = urisOf(dataTransfer);
  return { files: [], uris: allUris.filter(isMarkdownName), hasFiles: allUris.length > 0 };
}

function urisOf(dataTransfer: DataTransfer): string[] {
  // In a list of URIs, the lines that start with `#` are comments.
  const lines = dataTransfer.getData(URI_LIST_TYPE).split(/\r?\n/).map((line) => line.trim());
  const uris = lines.filter((line) => line !== '' && !line.startsWith('#'));
  if (uris.length > 0) {
    return uris;
  }
  try {
    const parsed: unknown = JSON.parse(dataTransfer.getData(VSCODE_URI_LIST_TYPE));
    return Array.isArray(parsed) ? parsed.filter((uri): uri is string => typeof uri === 'string') : [];
  } catch {
    return [];
  }
}

function isMarkdownName(name: string): boolean {
  return name.toLowerCase().endsWith('.md');
}

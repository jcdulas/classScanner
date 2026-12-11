// The preview of a Markdown export of sources (spec §4.7): before anything is written, a list of
// VS Code shows what the export will hold, all checked, with the size of the Markdown files
// and an estimate in tokens. Unchecking an entry leaves it out, and the size follows.
//
// The entries are the source files and, for an export made from a diagram, the two texts that
// the diagram can add about their classes: the schema and the interface. These two are not
// checked unless the user checked them in the previous export. Two buttons above the list
// check the headers only, and sort the files by size.
//
// The size is not estimated from the sizes of the files: the Markdown files are built again,
// in memory, each time the checked entries change (sourceBundleWriter.ts), so that the preview
// shows the size and the number of Markdown files that the export will really have.

import path from 'node:path';
import * as vscode from 'vscode';
import { estimateSchemaTokens, estimateSourceTokens } from '../shared/tokenEstimate';
import { MAX_PART_BYTES } from './sourceBundle';
import { BundleSourceFile, characterCountOf, countOf } from './sourceBundleFile';
import { BundleContext, formatSize } from './sourceBundleIndex';
import {
  BundleContentOptions,
  BundleSources,
  buildBundleParts,
  contextFitsInPart,
  describeBundleSize,
  formatCount,
  measureBundleParts,
} from './sourceBundleWriter';

/**
 * The size is computed this long after the last change of the checked files. Building the
 * Markdown files takes 20 ms for 100 source files but 320 ms for the 2000 files of the
 * synthetic project: without the delay, each check box of a large export would answer late.
 */
const SIZE_DELAY_MS = 150;

/** The files that "headers only" unchecks: those that hold the code of functions, not their declarations. */
const IMPLEMENTATION_EXTENSIONS = ['.c', '.cc', '.cpp', '.cxx', '.c++'];

/** Which of the two texts of the diagram the user wants at the top of an export. */
export interface ContextChoice {
  schema: boolean;
  interfaceText: boolean;
}

/** An export is made of its source files alone until the user asks for more. */
export const NO_CONTEXT_CHOICE: ContextChoice = { schema: false, interfaceText: false };

/** Keeps the choice of the user from one export to the next. */
export interface ContextChoiceMemory {
  read(): ContextChoice;
  save(choice: ContextChoice): Thenable<void>;
}

/** What the user left checked in the preview. */
export interface BundleChoice {
  /** Paths of the source files, relative to the root of the export. */
  paths: Set<string>;
  /** The schema and the interface that go in the export; undefined when there is none. */
  context: BundleContext | undefined;
  /** What to remember for the next export. */
  contextChoice: ContextChoice;
}

interface PreviewItem extends vscode.QuickPickItem {
  /** What the entry stands for. A separator only titles a group of entries. */
  role: 'file' | 'schema' | 'interface' | 'separator';
  /** For a file: its path relative to the root of the export, as in `BundleSourceFile`. */
  path: string;
  /** Size of what the entry adds to the export, to sort the files. */
  byteCount: number;
}

const HEADERS_ONLY_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon('filter'),
  tooltip: 'Headers only: uncheck the implementation files (.cpp, .cc, .cxx, .c)',
};
const SORT_BY_SIZE_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon('sort-precedence'),
  tooltip: 'Sort the files by size, the largest first',
};
const SORT_BY_PATH_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon('list-ordered'),
  tooltip: 'Sort the files by path',
};

/**
 * Lets the user check what to export among the files that were read and the context in
 * `options`. `tokenBudget` is compared with the size of the export; 0 for none. `wanted` tells
 * which texts of the context start checked: those of the previous export. Returns what was
 * left checked, or undefined when the user closed the list without confirming.
 */
export function chooseBundleContent(
  sources: BundleSources,
  options: BundleContentOptions,
  tokenBudget = 0,
  wanted: ContextChoice = NO_CONTEXT_CHOICE,
): Promise<BundleChoice | undefined> {
  return new Promise((resolve) => {
    const maxPartBytes = options.maxPartBytes ?? MAX_PART_BYTES;
    const quickPick = vscode.window.createQuickPick<PreviewItem>();
    const contextItems = contextItemsOf(options.context);
    let fileItems = sources.sourceFiles.map(fileItem);
    let isSortedBySize = false;
    let result: BundleChoice | undefined;
    quickPick.canSelectMany = true;
    // The user may look at a file in the editor before deciding: the list stays open meanwhile.
    quickPick.ignoreFocusOut = true;
    quickPick.placeholder = 'Uncheck what to leave out. Enter goes on to the folder of the Markdown files.';

    /** The texts that the user wanted and that started unchecked, for lack of room in a Markdown file. */
    const leftOutForSize = new Set<PreviewItem['role']>();
    /** What is checked now, as the export would take it. */
    const checkedChoice = (): BundleChoice => {
      const checked = quickPick.selectedItems;
      const hasSchema = checked.some((item) => item.role === 'schema');
      const hasInterface = checked.some((item) => item.role === 'interface');
      const context: BundleContext = { source: options.context?.source };
      if (hasSchema) {
        context.schema = options.context?.schema;
      }
      if (hasInterface) {
        context.interfaceText = options.context?.interfaceText;
      }
      // A text that this export could not offer, or could not hold, says nothing about what the user wants.
      const isOffered = (role: PreviewItem['role']) => contextItems.some((item) => item.role === role) && !leftOutForSize.has(role);
      return {
        paths: new Set(checked.filter((item) => item.role === 'file').map((item) => item.path)),
        context: hasSchema || hasInterface ? context : undefined,
        contextChoice: {
          schema: isOffered('schema') ? hasSchema : wanted.schema,
          interfaceText: isOffered('interface') ? hasInterface : wanted.interfaceText,
        },
      };
    };
    /** Why the checked entries cannot be exported as they are, or undefined when they can. */
    const problemOf = (choice: BundleChoice): string | undefined => {
      if (choice.paths.size === 0) {
        return 'no file is checked';
      }
      if (!contextFitsInPart(choice.context, maxPartBytes)) {
        return `the schema and the interface take more than half of a Markdown file of ${formatSize(maxPartBytes)}: uncheck one of them`;
      }
      return undefined;
    };
    const showSize = () => {
      const choice = checkedChoice();
      const problem = problemOf(choice);
      if (problem !== undefined) {
        quickPick.title = `Markdown for an LLM: ${problem}`;
        return;
      }
      const size = measureBundleParts(buildBundleParts(sources, choice.paths, { ...options, context: choice.context }), choice.context);
      const fileCount = sources.sourceFiles.length;
      const checkedFiles = choice.paths.size === fileCount ? countOf(fileCount, 'file') : `${choice.paths.size} of ${countOf(fileCount, 'file')}`;
      quickPick.title = `Markdown for an LLM: ${checkedFiles}, ${describeBundleSize(size, tokenBudget)}`;
    };
    let sizeTimer: NodeJS.Timeout | undefined;
    const showSizeSoon = () => {
      clearTimeout(sizeTimer);
      sizeTimer = setTimeout(showSize, SIZE_DELAY_MS);
    };
    /** Shows the entries in their current order, with the given ones checked. */
    const showItems = (checkedItems: readonly PreviewItem[]) => {
      const separator = (label: string): PreviewItem => ({ label, kind: vscode.QuickPickItemKind.Separator, role: 'separator', path: '', byteCount: 0 });
      const withTitles = contextItems.length === 0 ? fileItems : [separator('About the classes'), ...contextItems, separator('Source files'), ...fileItems];
      quickPick.items = withTitles;
      quickPick.selectedItems = withTitles.filter((item) => checkedItems.includes(item));
      quickPick.buttons = [HEADERS_ONLY_BUTTON, isSortedBySize ? SORT_BY_PATH_BUTTON : SORT_BY_SIZE_BUTTON];
    };

    // The schema and the interface start as in the previous export: unchecked the first time. One
    // that is too large for a Markdown file starts unchecked anyway: its entry still tells its size.
    const checkedContextItems: PreviewItem[] = [];
    let checkedContextBytes = 0;
    for (const item of contextItems) {
      const isWanted = item.role === 'schema' ? wanted.schema : wanted.interfaceText;
      if (isWanted && checkedContextBytes + item.byteCount <= maxPartBytes / 2) {
        checkedContextItems.push(item);
        checkedContextBytes += item.byteCount;
      } else if (isWanted) {
        leftOutForSize.add(item.role);
      }
    }
    showItems([...checkedContextItems, ...fileItems]);
    showSize();

    quickPick.onDidChangeSelection(showSizeSoon);
    quickPick.onDidTriggerButton((button) => {
      const checkedItems = quickPick.selectedItems;
      if (button === HEADERS_ONLY_BUTTON) {
        const isHeader = (item: PreviewItem) => !IMPLEMENTATION_EXTENSIONS.includes(path.extname(item.path).toLowerCase());
        showItems([...checkedItems.filter((item) => item.role !== 'file'), ...fileItems.filter(isHeader)]);
      } else {
        isSortedBySize = !isSortedBySize;
        const byPath = (first: PreviewItem, second: PreviewItem) => (first.path < second.path ? -1 : first.path > second.path ? 1 : 0);
        const bySize = (first: PreviewItem, second: PreviewItem) => second.byteCount - first.byteCount || byPath(first, second);
        fileItems = [...fileItems].sort(isSortedBySize ? bySize : byPath);
        showItems(checkedItems);
      }
      showSizeSoon();
    });
    quickPick.onDidAccept(() => {
      // Enter does nothing while the checked entries cannot be exported: the title says why.
      const choice = checkedChoice();
      if (problemOf(choice) === undefined) {
        result = choice;
        quickPick.hide();
      }
    });
    quickPick.onDidHide(() => {
      clearTimeout(sizeTimer);
      quickPick.dispose();
      resolve(result);
    });
    quickPick.show();
  });
}

function fileItem(file: BundleSourceFile): PreviewItem {
  const tokenCount = formatCount(estimateSourceTokens(characterCountOf(file)));
  return { label: file.path, description: `${formatSize(file.bytes.length)}, about ${tokenCount} tokens`, role: 'file', path: file.path, byteCount: file.bytes.length };
}

/** The entries of the schema and of the interface of the classes, for an export that has them. */
function contextItemsOf(context: BundleContext | undefined): PreviewItem[] {
  const items: PreviewItem[] = [];
  const sizeOf = (text: string) => `${formatSize(Buffer.byteLength(text))}, about ${formatCount(estimateSchemaTokens(text.length))} tokens`;
  if (context?.schema !== undefined) {
    items.push({
      label: 'Schema of the classes',
      description: sizeOf(context.schema),
      detail: 'Their bases, members and relations, as the "LLM schema" button copies them, with its options',
      role: 'schema',
      path: '',
      byteCount: Buffer.byteLength(context.schema),
    });
  }
  if (context?.interfaceText !== undefined) {
    items.push({
      label: 'Interface with the rest of the code',
      description: sizeOf(context.interfaceText),
      detail: 'What uses these classes outside these files, and what they use there: the code that the model does not see',
      role: 'interface',
      path: '',
      byteCount: Buffer.byteLength(context.interfaceText),
    });
  }
  return items;
}

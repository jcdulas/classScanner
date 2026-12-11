// Writes what a diagram tells about classes beside their source files, for the top of a
// Markdown export (spec §4.7): their schema for a language model (llmSchema.ts) and their
// interface with the rest of the code (interfaceText.ts).
//
// It only needs a graph, so it runs on both sides: the webview answers with it while a
// diagram is open, and the extension host calls it when an export is generated again without
// its diagram (src/extension/regenerateFlow.ts). It is the one module of the webview that the
// extension host imports: it must stay free of the DOM, like what it imports.

import { ALL_RELATION_KINDS, Graph } from '../../shared/graphModel';
import { ClassContext, ClassContextOptions } from '../../shared/messages';
import { PreciseCalls, createEmptyPreciseCalls } from '../model/preciseCalls';
import { computeSelectionInterface } from '../model/selectionInterface';
import { buildInterfaceText } from './interfaceText';
import { buildLlmSchema } from './llmSchema';

/**
 * The schema and the interface of the given classes. `projectName` is the name of the scanned
 * folder. `preciseCalls` are the calls that the C++ language extension found, when it was
 * asked in this diagram (spec §3.3). Both texts are empty when the graph has none of the classes.
 */
export function buildClassContext(
  graph: Graph,
  nodeIds: string[],
  projectName: string,
  options: ClassContextOptions,
  preciseCalls: PreciseCalls = createEmptyPreciseCalls(),
): ClassContext {
  const known = new Set(graph.nodes.map((node) => node.id));
  const knownIds = nodeIds.filter((id) => known.has(id));
  if (knownIds.length === 0) {
    return { schema: '', interfaceText: '', options };
  }
  const selection = new Set(knownIds);
  return {
    schema: buildLlmSchema(graph, knownIds, { projectName, relationKinds: new Set(options.relationKinds), detail: options.detail }),
    interfaceText: buildInterfaceText(graph, selection, computeSelectionInterface(graph, selection, preciseCalls), projectName),
    options,
  };
}

/** The name of a project in these texts: the last folder of the path that the user scanned. */
export function projectNameOf(scannedFolder: string): string {
  return scannedFolder.split(/[\\/]/).filter((part) => part !== '').pop() ?? scannedFolder;
}

/** Relation kinds in the order of the model, so that the same kinds are always written the same way. */
export function orderedRelationKinds(kinds: Iterable<string>): ClassContextOptions['relationKinds'] {
  const wanted = new Set(kinds);
  return ALL_RELATION_KINDS.filter((kind) => wanted.has(kind));
}

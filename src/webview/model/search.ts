// Search by name (spec §4.6): a case-insensitive substring match on the names of the
// classes, of the files that declare or implement them, and of their methods and attributes.
//
// The search box gives it the classes that the filters keep. While a class is isolated, it
// therefore also finds the classes outside the isolation: choosing one adds it to the isolation.

import { ClassNode, Graph, Member } from '../../shared/graphModel';

const MAX_CLASS_RESULTS = 20;
const MAX_FILE_RESULTS = 10;
const MAX_MEMBER_RESULTS = 30;

export interface SearchResult {
  key: string;
  kind: 'class' | 'file' | 'method' | 'attribute';
  name: string;
  /** Where the result is: the namespace of a class, the folder of a file, the class of a member. */
  context: string;
  /** The classes that choosing the result shows in the diagram: one class, or those of a file. */
  classIds: string[];
  /** The class of the result, or the class of its member. Not set for a file. */
  node?: ClassNode;
  /** Set when the result is a method or an attribute of `node`. */
  member?: Member;
  /** Index in Graph.files, when the result is a file. */
  file?: number;
}

/**
 * The classes, then the files, then the members, whose name contains `needle` (already in lower
 * case), among the classes of `searchedNodeIds`.
 */
export function findSearchResults(graph: Graph, searchedNodeIds: Set<string>, needle: string): SearchResult[] {
  const classes: SearchResult[] = [];
  const members: SearchResult[] = [];
  /** For each file, by its index in Graph.files, the classes that it declares or implements. */
  const classIdsByFile = new Map<number, string[]>();
  for (const node of graph.nodes) {
    if (!searchedNodeIds.has(node.id)) {
      continue;
    }
    if (node.id.toLowerCase().includes(needle)) {
      classes.push({ key: node.id, node, kind: 'class', name: node.name, context: node.namespace, classIds: [node.id] });
    }
    const addMembers = (list: Member[], kind: 'method' | 'attribute') => {
      for (const member of list) {
        if (member.name.toLowerCase().includes(needle)) {
          const key = `${node.id}|${kind}|${member.name}|${member.line}`;
          members.push({ key, node, member, kind, name: member.name, context: node.name, classIds: [node.id] });
        }
      }
    };
    addMembers(node.attributes, 'attribute');
    addMembers(node.methods, 'method');
    // A class belongs to its header and, when it has one, to the file that implements it.
    const filesOfClass = new Set([node.file, node.implementation?.file ?? node.file]);
    for (const file of filesOfClass) {
      classIdsByFile.set(file, [...(classIdsByFile.get(file) ?? []), node.id]);
    }
  }
  const files: SearchResult[] = [];
  for (const [file, classIds] of classIdsByFile) {
    const path = graph.files[file] ?? '';
    const name = path.slice(path.lastIndexOf('/') + 1);
    if (name.toLowerCase().includes(needle)) {
      const folder = path.slice(0, Math.max(0, path.lastIndexOf('/')));
      files.push({ key: `file|${path}`, kind: 'file', name, context: folder, classIds, file });
    }
  }
  // Names that start with the query come first, then shorter names.
  const byRelevance = (first: SearchResult, second: SearchResult) => {
    const firstStarts = first.name.toLowerCase().startsWith(needle) ? 0 : 1;
    const secondStarts = second.name.toLowerCase().startsWith(needle) ? 0 : 1;
    return firstStarts - secondStarts || first.name.length - second.name.length || first.key.localeCompare(second.key);
  };
  return [
    ...classes.sort(byRelevance).slice(0, MAX_CLASS_RESULTS),
    ...files.sort(byRelevance).slice(0, MAX_FILE_RESULTS),
    ...members.sort(byRelevance).slice(0, MAX_MEMBER_RESULTS),
  ];
}

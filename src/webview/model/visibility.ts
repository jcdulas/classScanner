// Decides which classes are shown, from the filters and the isolation mode (spec §4.6).
//
// An isolation shows a class and its neighbors up to some depth. It can then be changed
// by hand: extended by a level, given other classes, or relieved of some classes. The
// functions that make these changes return a new isolation and leave the given one as it
// is, which lets the store keep the previous one for "undo" and count what a change
// would show before making it.

import { ClassNode, Edge, Graph, RelationKind, isTemplate } from '../../shared/graphModel';
import { AddedClass, DiagramFilters, IsolationState, NeighborDirection } from '../../shared/savedState';
import { folderOf } from './groups';

/** Which relations lead from a class to its neighbors. */
export interface NeighborRules {
  activeRelations: Set<RelationKind>;
  direction: NeighborDirection;
}

/** For each class, the classes one step away from it. */
type NeighborMap = Map<string, string[]>;

export function computeVisibleNodeIds(graph: Graph, filters: DiagramFilters, isolation: IsolationState | null, rules: NeighborRules): Set<string> {
  const visible = new Set<string>();
  for (const node of graph.nodes) {
    if (passesFilters(node, filters, graph.files)) {
      visible.add(node.id);
    }
  }
  if (isolation === null) {
    return visible;
  }
  const isolated = findIsolatedNodeIds(isolation, graph.edges, rules);
  return new Set(Array.from(visible).filter((id) => isolated.has(id)));
}

/**
 * The classes of an isolation, whatever the filters: the neighborhood of the isolated class,
 * and the neighborhood of each class that was added afterwards, without the classes that
 * were removed. A removed class does not cut the neighborhood: what is reached through
 * it is still shown.
 */
export function findIsolatedNodeIds(isolation: IsolationState, edges: Edge[], rules: NeighborRules): Set<string> {
  const neighbors = buildNeighborMap(edges, rules);
  const isolated = reachFrom([isolation.nodeId], isolation.depth, neighbors);
  for (const added of isolation.addedClasses) {
    for (const id of reachFrom([added.nodeId], added.depth, neighbors)) {
      isolated.add(id);
    }
  }
  for (const id of isolation.removedIds) {
    isolated.delete(id);
  }
  return isolated;
}

/**
 * True when one more level of neighbors would reach classes that the isolation does not reach
 * yet. The filters are not looked at: a level may only add classes that a filter hides.
 */
export function canExtendIsolation(isolation: IsolationState, edges: Edge[], rules: NeighborRules): boolean {
  const reached = findIsolatedNodeIds(isolation, edges, rules);
  const reachedWithOneMoreLevel = findIsolatedNodeIds(extendedIsolation(isolation), edges, rules);
  return reachedWithOneMoreLevel.size > reached.size;
}

/** The isolation with one more level of neighbors around every class it grows from. */
export function extendedIsolation(isolation: IsolationState): IsolationState {
  const addedClasses = isolation.addedClasses.map((added) => ({ ...added, depth: added.depth + 1 }));
  return { ...isolation, depth: isolation.depth + 1, addedClasses };
}

/**
 * The isolation where each class of `ids` has at least `depth` levels of neighbors of its own:
 * 0 shows the class alone, 1 shows its direct neighbors too. A class that already has as many
 * levels is left as it is.
 */
export function isolationWithClasses(isolation: IsolationState, ids: string[], depth: number): IsolationState {
  const addedClasses: AddedClass[] = isolation.addedClasses.map((added) =>
    ids.includes(added.nodeId) ? { ...added, depth: Math.max(added.depth, depth) } : added,
  );
  for (const id of ids) {
    const isIsolatedClass = id === isolation.nodeId && isolation.depth >= depth;
    if (!isIsolatedClass && !addedClasses.some((added) => added.nodeId === id)) {
      addedClasses.push({ nodeId: id, depth });
    }
  }
  return { ...isolation, addedClasses };
}

/**
 * The isolation that shows exactly the given classes, each without its neighbors: the first
 * class is the isolated one, the others are added to it. Extending it afterwards shows one
 * more level of neighbors around each of them, as for any isolation.
 */
export function isolationOfClasses(classIds: string[], removedIds: string[], name?: string): IsolationState {
  const addedClasses: AddedClass[] = classIds.slice(1).map((nodeId) => ({ nodeId, depth: 0 }));
  const isolation: IsolationState = { nodeId: classIds[0], depth: 0, addedClasses, removedIds };
  if (name !== undefined) {
    isolation.name = name;
  }
  return isolation;
}

/** True for an isolation that shows chosen classes, not the neighborhood of one class. */
export function isIsolationOfClasses(isolation: IsolationState): boolean {
  return isolation.depth === 0 && isolation.addedClasses.length > 0;
}

/**
 * The "Show" filters of the side panel: entity kinds and forward-declared classes.
 * The layout leaves out the classes they hide, so changing them computes the layout again;
 * the namespace and folder filters only hide cards where they are (spec §4.4).
 */
export function passesEntityFilters(node: ClassNode, filters: DiagramFilters): boolean {
  if (node.isExternal && !filters.showExternal) {
    return false;
  }
  if (filters.hiddenEntityKinds.includes(node.kind)) {
    return false;
  }
  return !(filters.hiddenEntityKinds.includes('template') && isTemplate(node));
}

function passesFilters(node: ClassNode, filters: DiagramFilters, files: string[]): boolean {
  if (!passesEntityFilters(node, filters)) {
    return false;
  }
  if (filters.hiddenNamespaces.includes(node.namespace)) {
    return false;
  }
  const folder = folderOf(files[node.file] ?? '');
  return !filters.hiddenFolders.includes(folder);
}

/**
 * The classes reachable from one of `startIds` in at most `depth` steps, following
 * the active relations in the given direction. Includes `startIds` themselves.
 */
export function findNeighborhood(startIds: Iterable<string>, depth: number, edges: Edge[], rules: NeighborRules): Set<string> {
  return reachFrom(startIds, depth, buildNeighborMap(edges, rules));
}

/** A breadth-first walk: each step adds the neighbors of the classes reached at the step before. */
function reachFrom(startIds: Iterable<string>, depth: number, neighbors: NeighborMap): Set<string> {
  const reached = new Set<string>(startIds);
  let frontier = Array.from(reached);
  for (let step = 0; step < depth; step++) {
    const nextFrontier: string[] = [];
    for (const id of frontier) {
      for (const neighbor of neighbors.get(id) ?? []) {
        if (!reached.has(neighbor)) {
          reached.add(neighbor);
          nextFrontier.push(neighbor);
        }
      }
    }
    frontier = nextFrontier;
  }
  return reached;
}

function buildNeighborMap(edges: Edge[], rules: NeighborRules): NeighborMap {
  const neighbors: NeighborMap = new Map();
  const link = (from: string, to: string) => {
    const list = neighbors.get(from) ?? [];
    list.push(to);
    neighbors.set(from, list);
  };
  for (const edge of edges) {
    if (!rules.activeRelations.has(edge.kind)) {
      continue;
    }
    // The class at the origin of a relation uses the class at its end.
    if (rules.direction !== 'usedBy') {
      link(edge.from, edge.to);
    }
    if (rules.direction !== 'uses') {
      link(edge.to, edge.from);
    }
  }
  return neighbors;
}

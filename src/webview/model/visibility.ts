// Decides which classes are shown, from the filters and the isolation mode (spec §4.6).

import { ClassNode, Edge, Graph, RelationKind, isTemplate } from '../../shared/graphModel';
import { DiagramFilters } from '../../shared/savedState';
import { folderOf } from './groups';

export interface IsolationState {
  nodeId: string;
  /** Number of levels of neighbors shown around the class. It starts at the depth of the side panel and can grow. */
  depth: number;
  /** The classes that the user asked to see afterwards, with a search for example (spec §4.6). */
  addedClasses: AddedClass[];
  /** The classes that the user took out of the isolation: they stay hidden when it is extended. */
  removedIds: string[];
}

/**
 * A class added to an isolation. It comes alone, then gets one level of neighbors each time the
 * isolation is extended: `depthWhenAdded` says how many levels the isolation had then, and so
 * how many levels the class has now.
 */
export interface AddedClass {
  nodeId: string;
  depthWhenAdded: number;
}

export function computeVisibleNodeIds(
  graph: Graph,
  filters: DiagramFilters,
  isolation: IsolationState | null,
  activeRelations: Set<RelationKind>,
): Set<string> {
  const visible = new Set<string>();
  for (const node of graph.nodes) {
    if (passesFilters(node, filters, graph.files)) {
      visible.add(node.id);
    }
  }
  if (isolation === null) {
    return visible;
  }
  const isolated = findIsolatedNodeIds(isolation, graph.edges, activeRelations);
  return new Set(Array.from(visible).filter((id) => isolated.has(id)));
}

/**
 * The classes of an isolation, whatever the filters: the neighborhood of the isolated class,
 * and the smaller neighborhood of each class that was added afterwards, without the classes
 * that were removed. A removed class does not cut the neighborhood: what is reached through
 * it is still shown.
 */
export function findIsolatedNodeIds(isolation: IsolationState, edges: Edge[], activeRelations: Set<RelationKind>): Set<string> {
  const isolated = findNeighborhood([isolation.nodeId], isolation.depth, edges, activeRelations);
  for (const added of isolation.addedClasses) {
    // The depth of the side panel can set the isolation back below the depth it had then: the class stays, alone.
    const depth = Math.max(0, isolation.depth - added.depthWhenAdded);
    for (const id of findNeighborhood([added.nodeId], depth, edges, activeRelations)) {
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
export function canExtendIsolation(isolation: IsolationState, edges: Edge[], activeRelations: Set<RelationKind>): boolean {
  const reached = findIsolatedNodeIds(isolation, edges, activeRelations);
  const reachedWithOneMoreLevel = findIsolatedNodeIds({ ...isolation, depth: isolation.depth + 1 }, edges, activeRelations);
  return reachedWithOneMoreLevel.size > reached.size;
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
 * the active relations in both directions. Includes `startIds` themselves.
 */
export function findNeighborhood(
  startIds: Iterable<string>,
  depth: number,
  edges: Edge[],
  activeRelations: Set<RelationKind>,
): Set<string> {
  const neighbors = buildNeighborMap(edges, activeRelations);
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

function buildNeighborMap(edges: Edge[], activeRelations: Set<RelationKind>): Map<string, string[]> {
  const neighbors = new Map<string, string[]>();
  const link = (from: string, to: string) => {
    const list = neighbors.get(from) ?? [];
    list.push(to);
    neighbors.set(from, list);
  };
  for (const edge of edges) {
    if (activeRelations.has(edge.kind)) {
      link(edge.from, edge.to);
      link(edge.to, edge.from);
    }
  }
  return neighbors;
}

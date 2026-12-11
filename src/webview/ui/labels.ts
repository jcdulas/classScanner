// Text shown in the user interface for the values of the model.

import { RelationKind } from '../../shared/graphModel';
import { GroupingKind, IsolationState, LayoutKind } from '../../shared/savedState';
import { InterfaceUse } from '../model/selectionInterface';
import { isIsolationOfClasses } from '../model/visibility';

export const RELATION_LABELS: Record<RelationKind, string> = {
  inherit: 'Inheritance',
  compose: 'Composition',
  aggregate: 'Aggregation',
  depend: 'Dependency',
  include: 'Include',
  friend: 'Friend',
  nest: 'Nesting',
};

/** The kind of a use in the interface of a selection: a relation kind, or `Call of add()`. */
export function interfaceUseLabel(use: InterfaceUse): string {
  return use.kind === 'call' ? `Call of ${use.calledMethod ?? '?'}()` : RELATION_LABELS[use.kind];
}

/** A number of levels of neighbors: `1 level`, `2 levels`. */
export function levelsLabel(depth: number): string {
  return `${depth} ${depth === 1 ? 'level' : 'levels'}`;
}

/**
 * What is isolated, in a few words: the name of the saved isolation that was loaded, else
 * `12 chosen classes` for classes that were chosen as a set (the selection, the classes of
 * Markdown files), else the name of the isolated class.
 */
export function isolationSubject(isolation: IsolationState, isolatedName: string): string {
  if (isolation.name !== undefined) {
    return isolation.name;
  }
  return isIsolationOfClasses(isolation) ? `${isolation.addedClasses.length + 1} chosen classes` : isolatedName;
}

/** What an isolation shows: `Engine, 2 levels` for the neighborhood of a class, the subject alone for chosen classes. */
export function isolationLabel(isolation: IsolationState, isolatedName: string): string {
  const subject = isolationSubject(isolation, isolatedName);
  const isNeighborhood = isolation.name === undefined && !isIsolationOfClasses(isolation);
  return isNeighborhood ? `${subject}, ${levelsLabel(isolation.depth)}` : subject;
}

export const LAYOUT_LABELS: Record<LayoutKind, string> = {
  grouped: 'Grouped',
  hierarchy: 'Global hierarchy',
  organic: 'Organic',
};

export const GROUPING_LABELS: Record<GroupingKind, string> = {
  namespace: 'Namespace',
  folder: 'Folder',
  file: 'File',
  none: 'None',
};

export const ENTITY_KIND_LABELS: Record<string, string> = {
  class: 'Classes',
  struct: 'Structs',
  union: 'Unions',
  enum: 'Enums',
  template: 'Templates',
};

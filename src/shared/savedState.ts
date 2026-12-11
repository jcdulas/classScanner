// The user's saved diagram arrangement (spec §6).
//
// The webview owns this state while the diagram is open and sends it to the
// extension host, which writes it to `~/.classscanner/<name>.json`. When the
// diagram is opened again, the host sends it back with the new graph.

import { CodeSide, RelationKind } from './graphModel';

export type LayoutKind = 'grouped' | 'hierarchy' | 'organic';

export const ALL_LAYOUT_KINDS: LayoutKind[] = ['grouped', 'hierarchy', 'organic'];

export type GroupingKind = 'namespace' | 'folder' | 'file' | 'none';

/** `auto` follows the zoom level; `compact` and `full` are pinned (spec §4.3). */
export type DisplayMode = 'auto' | 'compact' | 'full';

export interface Point {
  x: number;
  y: number;
}

export interface CameraState {
  /** World coordinates of the point shown at the center of the view. */
  centerX: number;
  centerY: number;
  /** Screen pixels per world unit. */
  scale: number;
}

export interface DiagramFilters {
  /** Entity kinds to hide. `template` hides every class that has template parameters. */
  hiddenEntityKinds: string[];
  hiddenNamespaces: string[];
  hiddenFolders: string[];
  showExternal: boolean;
}

/** Which members a schema for language models lists (spec §4.7). */
export type SchemaMemberLevel = 'all' | 'nonPrivate' | 'public' | 'none';

/** How much detail a schema for language models contains. Less detail makes a shorter prompt. */
export interface SchemaDetail {
  members: SchemaMemberLevel;
  /** Write the file and line of each class. */
  includeLocations: boolean;
}

export const DEFAULT_SCHEMA_DETAIL: SchemaDetail = { members: 'all', includeLocations: true };

/**
 * Which neighbors of a class are followed when an isolation or a selection grows (spec §4.6):
 * the classes it uses, the classes that use it, or both. A class uses another one when it is
 * the origin of a relation to it: a derived class uses its base class, a class uses the type
 * of its attributes.
 */
export type NeighborDirection = 'both' | 'uses' | 'usedBy';

/** The isolation mode: only a class and its neighbors are shown (spec §4.6). */
export interface IsolationState {
  /** The isolated class. */
  nodeId: string;
  /** Number of levels of neighbors shown around it. It starts at the depth of the side panel and can grow. */
  depth: number;
  /** The classes that the user asked to see afterwards, with a search for example. */
  addedClasses: AddedClass[];
  /** The classes that the user took out of the isolation: they stay hidden when it is extended. */
  removedIds: string[];
  /** The name of the saved isolation that this one was loaded from, to show it in place of a number of classes. */
  name?: string;
}

/** A class added to an isolation, with its own number of levels of neighbors: 0 when it comes alone. */
export interface AddedClass {
  nodeId: string;
  depth: number;
}

/**
 * The classes that an isolation shows, written without its levels of neighbors, so that the
 * same classes are shown again whatever relations are switched on by then (spec §4.6). It is
 * what a saved isolation keeps, and what isolating the classes of Markdown files gives.
 */
export interface IsolationSnapshot {
  /** Qualified names of the classes of the isolation, the isolated class first. */
  classIds: string[];
  /** The classes that the user took out of the isolation. */
  removedIds: string[];
  /** The name that the isolation was saved under, when it was. */
  name?: string;
  /** The places of the classes, when a layout was computed for the isolation alone (spec §4.4). */
  arrangement?: IsolationArrangement;
}

/** Positions only fit the layout and the grouping that they were computed for. */
export interface IsolationArrangement {
  layout: LayoutKind;
  grouping: GroupingKind;
  /** Top-left corner of each card, indexed by qualified class name. */
  positions: Record<string, Point>;
}

/** An isolation that the user saved under a name, to show it again later (spec §6). */
export interface SavedIsolation extends IsolationSnapshot {
  name: string;
  /** Date and time of the save, in ISO 8601. */
  savedAt: string;
}

export interface SavedDiagramState {
  version: 1;
  layout: LayoutKind;
  grouping: GroupingKind;
  /** Top-left corner of each card, per layout, indexed by qualified class name. */
  positions: Partial<Record<LayoutKind, Record<string, Point>>>;
  /** Grouping that was active when the positions of each layout were computed. */
  positionsGrouping: Partial<Record<LayoutKind, GroupingKind>>;
  /** Only pinned classes are listed; the others are in `auto` mode. */
  displayModes: Record<string, 'compact' | 'full'>;
  collapsedGroups: string[];
  activeRelations: RelationKind[];
  filters: DiagramFilters;
  camera?: CameraState;
  /**
   * What changes when the view is zoomed out (spec §4.3, §4.5). Both are optional so that
   * files saved by older versions still load; see createDefaultState for the defaults.
   */
  simplifyCardsWhenZoomedOut?: boolean;
  mergeRelationsWhenZoomedOut?: boolean;
  /** Detail of the schema for language models, as last chosen in the diagram. Optional for older files. */
  schemaDetail?: SchemaDetail;
  /**
   * What a double-click on a card opens: the definition, in the .cpp file, or the declaration,
   * in the header (spec §4.6). Optional for older files; the definition by default.
   */
  doubleClickOpens?: CodeSide;
  /** Which neighbors an isolation and Ctrl + click follow. Optional for older files; both directions by default. */
  neighborDirection?: NeighborDirection;
  /** The isolation in progress when the diagram was saved, if any. */
  isolation?: IsolationState;
  /** The arrangement of that isolation, when a layout was computed for it (spec §4.4), indexed like `positions`. */
  isolationPositions?: Record<string, Point>;
}

/** The file written by the extension host also remembers how the folder was scanned. */
export interface SavedDiagramFile extends SavedDiagramState {
  scan: {
    /** Absolute scanned folder. Older workspace files used a workspace-relative path. */
    folder: string;
    depth: number;
  };
}

export function createDefaultState(): SavedDiagramState {
  return {
    version: 1,
    layout: 'grouped',
    grouping: 'namespace',
    positions: {},
    positionsGrouping: {},
    displayModes: {},
    collapsedGroups: [],
    activeRelations: ['inherit'],
    filters: {
      hiddenEntityKinds: [],
      hiddenNamespaces: [],
      hiddenFolders: [],
      showExternal: false,
    },
    simplifyCardsWhenZoomedOut: true,
    mergeRelationsWhenZoomedOut: false,
  };
}

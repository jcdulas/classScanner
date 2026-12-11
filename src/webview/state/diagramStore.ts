// The state of the diagram in the webview, and every action that changes it.
//
// This is the single source of truth of the webview: the renderer draws what
// is here and the user interface displays and edits it. Each action changes
// some fields, then calls `emit` with the "topics" that changed, so that the
// renderer only redoes the work that is needed (for example, toggling a
// relation kind only redraws the edges).

import { ClassNode, CodeSide, Graph, Member, RelationKind, ScanReport } from '../../shared/graphModel';
import { DiagramSettings } from '../../shared/messages';
import {
  CameraState,
  DiagramFilters,
  DisplayMode,
  GroupingKind,
  IsolationSnapshot,
  IsolationState,
  LayoutKind,
  NeighborDirection,
  DEFAULT_SCHEMA_DETAIL,
  Point,
  SavedDiagramState,
  SchemaDetail,
  createDefaultState,
} from '../../shared/savedState';
import { LayoutInput, PackingInput } from '../layout/layoutTypes';
import { CardLayout, FontMetrics, computeCardLayout, footprintForDisplayMode } from '../model/cardGeometry';
import { groupKeyOf } from '../model/groups';
import { pushOverlappingCards } from '../model/overlap';
import { PreciseCalls, createEmptyPreciseCalls } from '../model/preciseCalls';
import { placeNewItems } from '../model/placement';
import { GroupBox, computeGroupBoxes } from '../model/sceneGeometry';
import {
  NeighborRules,
  canExtendIsolation,
  computeVisibleNodeIds,
  extendedIsolation,
  findIsolatedNodeIds,
  findNeighborhood,
  isolationOfClasses,
  isolationWithClasses,
  passesEntityFilters,
} from '../model/visibility';

export type ChangeTopic =
  /** A new graph was loaded: everything must be rebuilt. */
  | 'graph'
  | 'positions'
  /** Card sizes or display modes changed. */
  | 'cards'
  | 'relations'
  | 'visibility'
  /** Grouping or collapsed groups changed. */
  | 'groups'
  | 'selection'
  | 'camera'
  /** The options that say what changes when the view is zoomed out. */
  | 'zoomOptions'
  /** The detail options of the schema for language models. */
  | 'schemaOptions'
  /** What a double-click on a card opens. */
  | 'openOptions'
  /** Which neighbors an isolation and Ctrl + click follow. */
  | 'neighborOptions'
  /** User interface only: phase, search, menus, panels. */
  | 'ui';

export interface StoreChange {
  topics: Set<ChangeTopic>;
  /** Positions changed for a new layout: the renderer animates the cards to their new place. */
  animatePositions?: boolean;
  /** With `animatePositions`: the whole diagram changed, so the camera moves to show all of it. */
  fitView?: boolean;
}

export type DiagramPhase = 'waiting' | 'scanning' | 'layouting' | 'ready' | 'failed';

export type LevelOfDetail = 'overview' | 'compact' | 'full';

/** The classes that changed since a git reference (spec §4.9). */
export interface ClassChanges {
  /** The reference the sources were compared with: a branch, or `HEAD` for the last commit. */
  reference: string;
  /** The classes that have changed lines, sorted by name. */
  classIds: string[];
  /** Number of files of the diagram that changed. */
  changedFileCount: number;
}

export interface ContextMenuState {
  screenX: number;
  screenY: number;
  nodeId?: string;
  /** The member line of the card `nodeId` that was right-clicked, if any. */
  member?: Member;
  groupKey?: string;
}

/** Computes layouts; implemented by LayoutClient, which runs them in a web worker. */
export interface LayoutService {
  compute(input: LayoutInput): Promise<{ positions: Record<string, Point>; durationMs: number }>;
  /** Places group boxes next to each other; returns the top-left corner of each box. */
  pack(packing: PackingInput): Promise<Record<string, Point>>;
}

/** What "undo" restores: everything the user arranges by hand, and the isolation (spec §4.6). */
interface ArrangementSnapshot {
  layout: LayoutKind;
  grouping: GroupingKind;
  positionsByLayout: Map<LayoutKind, Map<string, Point>>;
  positionsGrouping: Partial<Record<LayoutKind, GroupingKind>>;
  displayModes: Map<string, 'compact' | 'full'>;
  collapsedGroups: Set<string>;
  isolation: IsolationState | null;
  isolationPositions: Map<string, Point> | null;
}

const MAX_UNDO_STEPS = 50;

type Listener = (change: StoreChange) => void;

const PERSISTED_TOPICS: ChangeTopic[] = ['positions', 'cards', 'relations', 'visibility', 'groups', 'camera', 'zoomOptions', 'schemaOptions', 'openOptions', 'neighborOptions'];

export class DiagramStore {
  // ---- Data received from the extension host ----
  graph: Graph | undefined;
  report: ScanReport | undefined;
  settings: DiagramSettings = { maxMembersInAutoMode: 12, structuralRelations: ['inherit', 'compose'] };
  nodeById = new Map<string, ClassNode>();

  // ---- Arrangement, saved in the workspace ----
  layout: LayoutKind = 'grouped';
  grouping: GroupingKind = 'namespace';
  private positionsByLayout = new Map<LayoutKind, Map<string, Point>>();
  private positionsGrouping: Partial<Record<LayoutKind, GroupingKind>> = {};
  displayModes = new Map<string, 'compact' | 'full'>();
  collapsedGroups = new Set<string>();
  activeRelations = new Set<RelationKind>(['inherit']);
  filters: DiagramFilters = createDefaultState().filters;
  camera: CameraState | undefined;
  /** When true, cards show less as the view zooms out (names, then plain tiles). */
  simplifyCardsWhenZoomedOut = true;
  /** When true, the relations between two groups merge into one link at the overview level. */
  mergeRelationsWhenZoomedOut = false;
  /** How much detail the schema for language models contains (spec §4.7). */
  schemaDetail: SchemaDetail = DEFAULT_SCHEMA_DETAIL;
  /** What a double-click on a card opens; Shift + double-click opens the other side (spec §4.6). */
  doubleClickOpens: CodeSide = 'definition';
  /** Which neighbors an isolation and Ctrl + click follow: the classes used, the users, or both (spec §4.6). */
  neighborDirection: NeighborDirection = 'both';

  // ---- Derived data, recomputed when its inputs change ----
  cardLayouts = new Map<string, CardLayout>();
  groupKeyByNode = new Map<string, string>();
  visibleNodeIds = new Set<string>();
  /** The classes that the filters keep: the visible ones, and those that only the isolation hides. */
  nodeIdsKeptByFilters = new Set<string>();

  // ---- Isolation, saved with the arrangement ----
  /**
   * The isolation in progress. It is never modified in place: each change stores a new object,
   * so that "undo" can keep the previous one.
   */
  isolation: IsolationState | null = null;
  /**
   * The arrangement of the isolation: positions of the shown classes, once a layout was computed
   * for them alone (spec §4.4). Null when no class is isolated, and while the isolated classes
   * are still at their place in the whole diagram. It leaves the positions of the whole diagram
   * untouched, so that leaving the isolation gives the diagram back as it was.
   */
  private isolationPositions: Map<string, Point> | null = null;

  // ---- Session state, not saved ----
  phase: DiagramPhase = 'waiting';
  scanProgress = { parsedFileCount: 0, totalFileCount: 0 };
  failureMessage = '';
  selection = new Set<string>();
  /** The depth that an isolation starts with, chosen in the side panel. */
  isolationDepth = 1;
  levelOfDetail: LevelOfDetail = 'compact';
  contextMenu: ContextMenuState | null = null;
  isSidePanelOpen = true;
  /** True when the user opened the panel of the interface of the selection (spec §4.8). */
  isInterfacePanelOpen = false;
  /** The analysis panel takes the same place as the interface panel: opening one closes the other. */
  isAnalysisPanelOpen = false;
  /** The last answer about the changes of the sources, and why the last request failed, if it did. */
  changes: ClassChanges | undefined;
  changesFailure = '';
  /** The calls that the C++ language extension found for the classes it was asked about (spec §3.3). */
  preciseCalls: PreciseCalls = createEmptyPreciseCalls();
  /** True while the extension host is asking the language extension. */
  isAskingPreciseCalls = false;
  /** What the last request gave, or why it failed, in words for the user. */
  preciseCallsMessage = '';
  lastLayoutDurationMs = 0;

  /** Number of layouts started so far; tells a layout that ends whether a newer one replaced it. */
  private layoutRequestCount = 0;
  private undoStack: ArrangementSnapshot[] = [];
  private redoStack: ArrangementSnapshot[] = [];
  private readonly listeners = new Set<Listener>();

  constructor(
    private readonly metrics: FontMetrics,
    private readonly layoutService: LayoutService,
  ) {}

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  static isPersistedChange(change: StoreChange): boolean {
    return PERSISTED_TOPICS.some((topic) => change.topics.has(topic));
  }

  /** Where the cards are drawn: the arrangement of the isolation when there is one, else the whole diagram. */
  get positions(): Map<string, Point> {
    return this.isolationPositions ?? this.diagramPositions;
  }

  /** Positions of the cards of the whole diagram in the current layout: the ones that are saved. */
  private get diagramPositions(): Map<string, Point> {
    let positions = this.positionsByLayout.get(this.layout);
    if (positions === undefined) {
      positions = new Map();
      this.positionsByLayout.set(this.layout, positions);
    }
    return positions;
  }

  /** True when the whole diagram has positions in the current layout, computed for the current grouping. */
  private get hasDiagramPositions(): boolean {
    return this.diagramPositions.size > 0 && this.positionsGrouping[this.layout] === this.grouping;
  }

  /** The relations that lead from a class to its neighbors, for an isolation and for Ctrl + click. */
  private get neighborRules(): NeighborRules {
    return { activeRelations: this.activeRelations, direction: this.neighborDirection };
  }

  /** Group boxes and collapsing only exist in the grouped layout; elsewhere groups are shown by color. */
  get hasGroupBoxes(): boolean {
    return this.layout === 'grouped' && this.grouping !== 'none';
  }

  displayModeOf(id: string): DisplayMode {
    return this.displayModes.get(id) ?? 'auto';
  }

  // ---------------------------------------------------------------------------
  // Messages from the extension host
  // ---------------------------------------------------------------------------

  startScan(): void {
    this.phase = 'scanning';
    this.scanProgress = { parsedFileCount: 0, totalFileCount: 0 };
    this.emit(['ui']);
  }

  setScanProgress(parsedFileCount: number, totalFileCount: number): void {
    this.scanProgress = { parsedFileCount, totalFileCount };
    this.emit(['ui']);
  }

  failScan(message: string): void {
    this.phase = this.graph === undefined ? 'failed' : 'ready';
    this.failureMessage = message;
    this.emit(['ui']);
  }

  /**
   * Loads a new graph. On the first load the saved state comes from the host;
   * on a rescan the current state is kept, because it may be newer than the saved file.
   */
  async loadGraph(graph: Graph, report: ScanReport, savedState: SavedDiagramState | undefined, settings: DiagramSettings): Promise<void> {
    const state = this.graph !== undefined ? this.toSavedState() : (savedState ?? createDefaultState());
    this.graph = graph;
    this.report = report;
    this.settings = settings;
    this.nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
    this.applySavedState(state);
    this.undoStack = [];
    this.redoStack = [];
    this.selection = new Set(Array.from(this.selection).filter((id) => this.nodeById.has(id)));
    this.recomputeGroupKeys();
    this.recomputeAllCardLayouts();
    this.recomputeVisibility();

    const isIsolationArrangementOutdated = this.isIsolationArrangementOutdated(Object.keys(state.isolationPositions ?? {}));
    if (isIsolationArrangementOutdated) {
      // The view follows the classes to their new places.
      this.camera = undefined;
    }
    // A saved arrangement of the isolation is shown as it is, even when the whole diagram has
    // no positions in this layout yet: those are computed when the isolation ends.
    const hasArrangement = this.hasDiagramPositions || this.isolationPositions !== null;
    if (hasArrangement && !isIsolationArrangementOutdated) {
      this.placeCardsWithoutPosition();
      this.phase = 'ready';
      this.emit(['graph', 'positions', 'cards', 'relations', 'visibility', 'groups', 'selection', 'ui']);
    } else {
      this.emit(['graph', 'cards', 'relations', 'visibility', 'groups', 'selection', 'ui']);
      await this.computeLayout(false);
    }
  }

  /**
   * True when a scan changed which classes the isolation shows, so that its arrangement no longer
   * fits them: a new neighbor has no place in it, or a class that left the neighborhood, or the
   * sources, leaves a hole. The shown classes are then laid out again, as after any other change
   * of what an isolation shows (spec §4.4). `arrangedIds` are the classes that the arrangement
   * placed, including those that the new graph no longer has.
   */
  private isIsolationArrangementOutdated(arrangedIds: string[]): boolean {
    const positions = this.isolationPositions;
    if (positions === null) {
      return false;
    }
    const showsNewClass = Array.from(this.visibleNodeIds).some((id) => !positions.has(id));
    // A class that a namespace or folder filter hides keeps its place in the arrangement.
    const isHiddenByFilter = (id: string) => this.nodeById.has(id) && !this.nodeIdsKeptByFilters.has(id);
    const lostClass = arrangedIds.some((id) => !this.visibleNodeIds.has(id) && !isHiddenByFilter(id));
    return showsNewClass || lostClass;
  }

  // ---------------------------------------------------------------------------
  // Layout
  // ---------------------------------------------------------------------------

  /** The "Recompute layout" action: computes the current layout again; it can be undone. */
  async recomputeLayout(): Promise<void> {
    this.rememberForUndo();
    await this.computeLayout(true);
  }

  /**
   * Computes the current layout from scratch, which discards the manual moves of this layout.
   * While a class is isolated, only the shown classes are placed, and their positions become the
   * arrangement of the isolation: the positions of the whole diagram are left as they are (spec §4.4).
   */
  async computeLayout(animate: boolean): Promise<void> {
    if (this.graph === undefined) {
      return;
    }
    const layout = this.layout;
    const grouping = this.grouping;
    const isolation = this.isolation;
    const requestNumber = ++this.layoutRequestCount;
    this.phase = 'layouting';
    this.emit(['ui']);
    try {
      const result = await this.layoutService.compute(this.buildLayoutInput());
      if (requestNumber !== this.layoutRequestCount) {
        // Another layout started meanwhile (two filters toggled in a row, for example): its
        // result is the one to show. This one may place classes that are hidden by now.
        return;
      }
      const positions = new Map(Object.entries(result.positions));
      if (isolation === null) {
        this.positionsByLayout.set(layout, positions);
        this.positionsGrouping[layout] = grouping;
      } else if (this.isolation?.nodeId === isolation.nodeId && layout === this.layout) {
        this.isolationPositions = positions;
        // A class that a namespace or folder filter showed while the layout was computed.
        this.placeCardsWithoutPosition();
      } else {
        // The isolation that this layout was computed for ended meanwhile: its positions are of no use.
        this.phase = 'ready';
        this.emit(['ui']);
        return;
      }
      this.lastLayoutDurationMs = result.durationMs;
      if (layout === this.layout && this.collapsedGroups.size > 0) {
        // The layout gave collapsed groups the room of their members: take it back.
        await this.repackGroupPositions();
      }
      this.phase = 'ready';
      const isShown = layout === this.layout && animate;
      this.emit(['positions', 'groups', 'ui'], isShown, isShown);
    } catch (error) {
      if (requestNumber !== this.layoutRequestCount) {
        return;
      }
      this.phase = 'ready';
      this.failureMessage = `The layout failed: ${error instanceof Error ? error.message : String(error)}`;
      this.emit(['ui']);
    }
  }

  async setLayout(layout: LayoutKind): Promise<void> {
    if (layout === this.layout) {
      return;
    }
    this.rememberForUndo();
    this.layout = layout;
    this.collapsedGroups.clear();
    if (this.isolation !== null) {
      // The shown classes get an arrangement of their own in the new layout. The whole diagram
      // would show them far apart, at the places they have among the hidden classes.
      await this.computeLayout(true);
      return;
    }
    if (this.hasDiagramPositions) {
      this.placeCardsWithoutPosition();
      this.emit(['positions', 'groups', 'ui'], true, true);
    } else {
      await this.computeLayout(true);
    }
  }

  async setGrouping(grouping: GroupingKind): Promise<void> {
    if (grouping === this.grouping) {
      return;
    }
    this.rememberForUndo();
    this.grouping = grouping;
    this.collapsedGroups.clear();
    this.recomputeGroupKeys();
    if (this.layout === 'grouped') {
      await this.computeLayout(true);
    } else {
      // The other layouts do not depend on groups: only the colors change.
      this.positionsGrouping[this.layout] = grouping;
      this.emit(['groups', 'ui']);
    }
  }

  private buildLayoutInput(): LayoutInput {
    const structural = new Set(this.settings.structuralRelations);
    // Classes hidden by a "Show" filter take no room; those hidden by namespace or folder keep theirs.
    // While a class is isolated, only the shown classes take room: the layout puts them together.
    const isPlaced = (node: ClassNode) => (this.isolation === null ? passesEntityFilters(node, this.filters) : this.visibleNodeIds.has(node.id));
    const nodes = this.graph!.nodes
      .filter(isPlaced)
      .map((node) => {
        const card = this.cardLayouts.get(node.id)!;
        return { id: node.id, width: card.width, height: card.height, group: this.groupKeyByNode.get(node.id) ?? '' };
      });
    const edges = this.graph!.edges.filter((edge) => structural.has(edge.kind));
    return { kind: this.layout, nodes, edges, affinityEdges: this.graph!.edges };
  }

  /** Gives a position to visible cards that have none, next to their group (spec §6). */
  private placeCardsWithoutPosition(): void {
    const positions = this.positions;
    const toItem = (id: string) => {
      const card = this.cardLayouts.get(id)!;
      return { id, group: this.groupKeyByNode.get(id) ?? '', width: card.width, height: card.height };
    };
    const missing = Array.from(this.visibleNodeIds).filter((id) => !positions.has(id)).map(toItem);
    if (missing.length === 0) {
      return;
    }
    const placed = Array.from(positions.keys()).filter((id) => this.nodeById.has(id)).map(toItem);
    for (const [id, position] of placeNewItems(missing, placed, positions)) {
      positions.set(id, position);
    }
  }

  // ---------------------------------------------------------------------------
  // Display modes (spec §4.3)
  // ---------------------------------------------------------------------------

  setDisplayMode(ids: string[], mode: DisplayMode): void {
    this.rememberForUndo();
    const grownIds: string[] = [];
    for (const id of ids) {
      const node = this.nodeById.get(id);
      if (node === undefined) {
        continue;
      }
      if (mode === 'auto') {
        this.displayModes.delete(id);
      } else {
        this.displayModes.set(id, mode);
      }
      const before = this.cardLayouts.get(id)!;
      const after = this.computeCardLayoutOf(node);
      this.cardLayouts.set(id, after);
      if (after.height > before.height || after.width > before.width) {
        grownIds.push(id);
      }
    }
    // A card that grew pushes its neighbors away; a card that shrank leaves its space until the next layout.
    const moved = pushOverlappingCards(grownIds, this.positions, this.visibleCardBoxes());
    for (const [id, position] of moved) {
      this.positions.set(id, position);
    }
    this.emit(moved.size > 0 ? ['cards', 'positions'] : ['cards']);
  }

  /** Auto, then full, then compact, then auto again. */
  cycleDisplayMode(id: string): void {
    const next: Record<DisplayMode, DisplayMode> = { auto: 'full', full: 'compact', compact: 'auto' };
    this.setDisplayMode([id], next[this.displayModeOf(id)]);
  }

  /**
   * Sets the display mode of every class. Almost every card changes size, so the layout is
   * computed again instead of pushing overlapping cards one by one; it can be undone.
   */
  async setAllDisplayModes(mode: DisplayMode): Promise<void> {
    if (this.graph === undefined) {
      return;
    }
    this.rememberForUndo();
    this.displayModes = new Map();
    if (mode !== 'auto') {
      for (const node of this.graph.nodes) {
        this.displayModes.set(node.id, mode);
      }
    }
    this.markDiagramPositionsOutdatedIfIsolated();
    this.recomputeAllCardLayouts();
    this.emit(['cards', 'ui']);
    await this.computeLayout(true);
  }

  private visibleCardBoxes(): { id: string; width: number; height: number }[] {
    return Array.from(this.visibleNodeIds, (id) => {
      const card = this.cardLayouts.get(id)!;
      return { id, width: card.width, height: card.height };
    });
  }

  // ---------------------------------------------------------------------------
  // Relations, filters, groups, isolation (spec §3, §4.5, §4.6)
  // ---------------------------------------------------------------------------

  toggleRelation(kind: RelationKind): void {
    if (this.activeRelations.has(kind)) {
      this.activeRelations.delete(kind);
    } else {
      this.activeRelations.add(kind);
    }
    if (this.isolation !== null) {
      // The neighborhood depends on the active relations.
      void this.showIsolationChange(['relations'], true);
    } else {
      this.emit(['relations']);
    }
  }

  /**
   * Changes some filters. The namespace and folder filters hide or show cards where they are.
   * The "Show" filters (entity kinds, forward-declared classes) change which classes the layout
   * places, so the layout is computed again: hidden classes leave no hole and shown ones get a
   * real place. As this discards the manual moves, it can be undone (spec §4.4).
   */
  async setFilters(filters: Partial<DiagramFilters>): Promise<void> {
    const changesPlacedClasses = filters.hiddenEntityKinds !== undefined || filters.showExternal !== undefined;
    if (!changesPlacedClasses) {
      this.filters = { ...this.filters, ...filters };
      this.recomputeVisibility();
      this.placeCardsWithoutPosition();
      this.emit(['visibility', 'positions']);
      return;
    }
    this.rememberForUndo();
    this.filters = { ...this.filters, ...filters };
    this.recomputeVisibility();
    // The other layouts were computed for the previous filters: they are computed again when shown.
    for (const layout of Array.from(this.positionsByLayout.keys())) {
      if (layout !== this.layout) {
        this.positionsByLayout.delete(layout);
      }
    }
    this.markDiagramPositionsOutdatedIfIsolated();
    this.emit(['visibility']);
    await this.computeLayout(true);
  }

  /**
   * Collapses or expands a group, then moves the groups next to each other again: a collapsed
   * group gives its room back, an expanded one takes it again (spec §4.4). It can be undone.
   */
  async toggleGroupCollapsed(groupKey: string): Promise<void> {
    if (!this.hasGroupBoxes) {
      return;
    }
    this.rememberForUndo();
    if (this.collapsedGroups.has(groupKey)) {
      this.collapsedGroups.delete(groupKey);
    } else {
      this.collapsedGroups.add(groupKey);
    }
    try {
      await this.repackGroupPositions();
    } catch (error) {
      this.failureMessage = `The groups could not be moved: ${error instanceof Error ? error.message : String(error)}`;
    }
    this.emit(['groups', 'positions', 'ui'], true, true);
  }

  /**
   * Moves whole groups so that they sit next to each other, related groups close together.
   * The cards keep their place inside their group. Does not emit a change: the caller does.
   */
  private async repackGroupPositions(): Promise<void> {
    const boxes = Array.from(computeGroupBoxes(this).values());
    if (boxes.length === 0) {
      return;
    }
    const shownRect = (box: GroupBox) => (box.isCollapsed ? box.collapsedRect : box.rect);
    const packed = await this.layoutService.pack({
      boxes: boxes.map((box) => ({ id: box.key, width: shownRect(box).width, height: shownRect(box).height })),
      links: this.countGroupLinks(),
    });
    // The top-left corner of the diagram stays where it was.
    const originX = Math.min(...boxes.map((box) => shownRect(box).x));
    const originY = Math.min(...boxes.map((box) => shownRect(box).y));
    const shiftByGroup = new Map<string, Point>();
    for (const box of boxes) {
      const target = packed[box.key];
      if (target !== undefined) {
        shiftByGroup.set(box.key, { x: originX + target.x - shownRect(box).x, y: originY + target.y - shownRect(box).y });
      }
    }
    const positions = this.positions;
    for (const [id, position] of positions) {
      // Hidden cards move with their group too, so that they are in place when shown again.
      const shift = shiftByGroup.get(this.groupKeyByNode.get(id) ?? '');
      if (shift !== undefined) {
        positions.set(id, { x: position.x + shift.x, y: position.y + shift.y });
      }
    }
  }

  /** Number of relations, of any kind, between the classes of each pair of groups. */
  private countGroupLinks(): PackingInput['links'] {
    const links = new Map<string, { from: string; to: string; weight: number }>();
    for (const edge of this.graph?.edges ?? []) {
      const from = this.groupKeyByNode.get(edge.from);
      const to = this.groupKeyByNode.get(edge.to);
      if (from === undefined || to === undefined || from === to) {
        continue;
      }
      const key = from < to ? `${from}|${to}` : `${to}|${from}`;
      const link = links.get(key) ?? { from, to, weight: 0 };
      link.weight++;
      links.set(key, link);
    }
    return Array.from(links.values());
  }

  // ---------------------------------------------------------------------------
  // Undo and redo (spec §4.6)
  // ---------------------------------------------------------------------------

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /**
   * Records the current arrangement, so that "undo" can come back to it. Called before each
   * change of positions, display modes, layout, grouping or collapsed groups.
   */
  rememberForUndo(): void {
    this.undoStack.push(this.takeSnapshot());
    if (this.undoStack.length > MAX_UNDO_STEPS) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  undo(): void {
    const snapshot = this.undoStack.pop();
    if (snapshot !== undefined) {
      this.redoStack.push(this.takeSnapshot());
      this.restoreSnapshot(snapshot);
    }
  }

  redo(): void {
    const snapshot = this.redoStack.pop();
    if (snapshot !== undefined) {
      this.undoStack.push(this.takeSnapshot());
      this.restoreSnapshot(snapshot);
    }
  }

  private takeSnapshot(): ArrangementSnapshot {
    // Positions are never modified in place (a move stores a new object), so copying the maps is enough.
    const positionsByLayout = new Map<LayoutKind, Map<string, Point>>();
    for (const [layout, positions] of this.positionsByLayout) {
      positionsByLayout.set(layout, new Map(positions));
    }
    return {
      layout: this.layout,
      grouping: this.grouping,
      positionsByLayout,
      positionsGrouping: { ...this.positionsGrouping },
      displayModes: new Map(this.displayModes),
      collapsedGroups: new Set(this.collapsedGroups),
      isolation: this.isolation,
      isolationPositions: this.isolationPositions === null ? null : new Map(this.isolationPositions),
    };
  }

  private restoreSnapshot(snapshot: ArrangementSnapshot): void {
    this.layout = snapshot.layout;
    this.grouping = snapshot.grouping;
    this.positionsByLayout = snapshot.positionsByLayout;
    this.positionsGrouping = snapshot.positionsGrouping;
    this.displayModes = snapshot.displayModes;
    this.collapsedGroups = snapshot.collapsedGroups;
    const isolationChanged = this.isolation !== snapshot.isolation;
    this.isolation = snapshot.isolation;
    this.isolationPositions = snapshot.isolationPositions;
    this.recomputeGroupKeys();
    this.recomputeAllCardLayouts();
    this.recomputeVisibility();
    // The filters are not part of the snapshot: a class shown since then has no place in it yet.
    this.placeCardsWithoutPosition();
    // The camera stays where it is: undoing a small move must not change the view. It only moves
    // when the isolation changes, because the classes shown are then other ones.
    this.emit(['positions', 'cards', 'groups', 'visibility', 'ui'], true, isolationChanged);
  }

  // ---------------------------------------------------------------------------
  // Isolation (spec §4.4, §4.6)
  // ---------------------------------------------------------------------------

  async isolate(nodeId: string): Promise<void> {
    await this.changeIsolation({ nodeId, depth: this.isolationDepth, addedClasses: [], removedIds: [] });
  }

  /** Shows only the selected classes, without their neighbors: the selection becomes an isolation (spec §4.6). */
  async isolateSelection(): Promise<void> {
    await this.isolateClasses({ classIds: Array.from(this.selection), removedIds: [] });
  }

  /**
   * Shows one more level of neighbors around the isolated class and around the classes that
   * were added to the isolation. Only this isolation grows: the next one starts again at the
   * depth of the side panel.
   */
  async extendIsolation(): Promise<void> {
    if (this.isolation !== null) {
      await this.changeIsolation(extendedIsolation(this.isolation));
    }
  }

  /**
   * Adds classes to the isolation, when it does not show them yet: a class that the user asks to
   * see, with a search for example, must not stay hidden by the isolation (spec §4.6). Each class
   * comes alone; extending the isolation afterwards shows its neighbors too.
   */
  async addToIsolation(ids: string[]): Promise<void> {
    if (this.graph === undefined || this.isolation === null) {
      return;
    }
    const before = findIsolatedNodeIds(this.isolation, this.graph.edges, this.neighborRules);
    const missingIds = ids.filter((id) => this.nodeById.has(id) && !before.has(id));
    if (missingIds.length === 0) {
      return;
    }
    // A class that was removed by hand comes back first: this is enough when it is a neighbor.
    const removedIds = this.isolation.removedIds.filter((id) => !missingIds.includes(id));
    const isolation = { ...this.isolation, removedIds };
    const isolated = findIsolatedNodeIds(isolation, this.graph.edges, this.neighborRules);
    const stillMissingIds = missingIds.filter((id) => !isolated.has(id));
    await this.changeIsolation(isolationWithClasses(isolation, stillMissingIds, 0));
  }

  /**
   * Shows the direct neighbors of some classes of the isolation, and of them only: on a large
   * diagram, a whole level around every class can be hundreds of classes (spec §4.6).
   */
  async showNeighborsInIsolation(ids: string[]): Promise<void> {
    if (this.isolation !== null) {
      await this.changeIsolation(isolationWithClasses(this.isolation, ids, 1));
    }
  }

  /**
   * Takes classes out of the isolation: they are hidden, and stay hidden when the isolation is
   * extended. They leave the selection too, which only holds classes that can be seen.
   */
  async removeFromIsolation(ids: string[]): Promise<void> {
    if (this.isolation === null) {
      return;
    }
    const removedIds = Array.from(new Set([...this.isolation.removedIds, ...ids]));
    this.selection = new Set(Array.from(this.selection).filter((id) => !ids.includes(id)));
    await this.changeIsolation({ ...this.isolation, removedIds }, ['selection']);
  }

  /**
   * The isolation in progress as the classes that it shows, with its arrangement: what is saved
   * to show it again later (spec §4.6). The classes that a filter hides are part of it.
   */
  isolationSnapshot(): IsolationSnapshot | undefined {
    if (this.graph === undefined || this.isolation === null) {
      return undefined;
    }
    const isolated = findIsolatedNodeIds(this.isolation, this.graph.edges, this.neighborRules);
    // The isolated class comes first, unless it was removed by hand.
    const rootId = this.isolation.nodeId;
    const otherIds = Array.from(isolated).filter((id) => id !== rootId);
    const snapshot: IsolationSnapshot = {
      classIds: isolated.has(rootId) ? [rootId, ...otherIds] : otherIds,
      removedIds: [...this.isolation.removedIds],
    };
    if (this.isolation.name !== undefined) {
      snapshot.name = this.isolation.name;
    }
    if (this.isolationPositions !== null) {
      snapshot.arrangement = { layout: this.layout, grouping: this.grouping, positions: Object.fromEntries(this.isolationPositions) };
    }
    return snapshot;
  }

  /**
   * Shows only the given classes, as an isolation: a saved isolation, or the classes of
   * Markdown files (spec §4.6). It replaces the isolation in progress, and can be undone.
   * The classes that the sources no longer have are left out. Returns false when none is left.
   *
   * The arrangement of the snapshot is used when it was computed for the current layout and
   * grouping, and still fits the classes that are shown. Without it, the classes stay at their
   * place in the whole diagram, as when a class is isolated; when the snapshot had an
   * arrangement that cannot be used, they are laid out again.
   */
  async isolateClasses(snapshot: IsolationSnapshot): Promise<boolean> {
    const exists = (id: string) => this.nodeById.has(id);
    const classIds = snapshot.classIds.filter(exists);
    if (this.graph === undefined || classIds.length === 0) {
      return false;
    }
    this.rememberForUndo();
    this.isolation = isolationOfClasses(classIds, snapshot.removedIds.filter(exists), snapshot.name);
    const arrangement = snapshot.arrangement;
    const savedPositions = arrangement !== undefined && arrangement.layout === this.layout && arrangement.grouping === this.grouping ? arrangement.positions : undefined;
    this.isolationPositions = savedPositions === undefined ? null : new Map(Object.entries(savedPositions).filter(([id]) => exists(id)));
    this.recomputeVisibility();
    const needsLayout =
      savedPositions === undefined
        ? // The whole diagram may have no positions either, after a change of layout in the isolation that this one replaces.
          arrangement !== undefined || !this.hasDiagramPositions
        : this.isIsolationArrangementOutdated(Object.keys(savedPositions));
    if (needsLayout) {
      this.emit(['visibility', 'ui']);
      await this.computeLayout(true);
    } else {
      this.placeCardsWithoutPosition();
      this.emit(['visibility', 'positions', 'groups', 'ui'], true, true);
    }
    return true;
  }

  /**
   * Shows the whole diagram again, with its own positions: the arrangement of the isolation is
   * dropped, and the cards go back to the place they have among the others. It can be undone.
   */
  async clearIsolation(): Promise<void> {
    if (this.isolation === null) {
      return;
    }
    this.rememberForUndo();
    const hadOwnArrangement = this.isolationPositions !== null;
    this.isolation = null;
    this.isolationPositions = null;
    this.recomputeVisibility();
    if (!this.hasDiagramPositions) {
      // The layout, the grouping or a "Show" filter changed during the isolation, where only the
      // shown classes were placed: the whole diagram is laid out now.
      this.emit(['visibility', 'ui']);
      await this.computeLayout(true);
      return;
    }
    this.placeCardsWithoutPosition();
    if (hadOwnArrangement) {
      this.emit(['visibility', 'positions', 'ui'], true, true);
    } else {
      this.emit(['visibility', 'ui']);
    }
  }

  /** Sets the depth that isolations start with; the isolated class of the current one takes it too. */
  async setIsolationDepth(depth: number): Promise<void> {
    this.isolationDepth = Math.min(5, Math.max(1, Math.round(depth)));
    if (this.isolation !== null) {
      await this.changeIsolation({ ...this.isolation, depth: this.isolationDepth });
    } else {
      this.emit(['ui']);
    }
  }

  /** Chooses which neighbors an isolation and Ctrl + click follow (spec §4.6). */
  async setNeighborDirection(direction: NeighborDirection): Promise<void> {
    this.neighborDirection = direction;
    if (this.isolation !== null) {
      await this.showIsolationChange(['neighborOptions'], true);
    } else {
      this.emit(['neighborOptions', 'ui']);
    }
  }

  /** One step of the isolation: recorded so that "undo" comes back to the previous one, then shown. */
  private async changeIsolation(isolation: IsolationState, otherTopics: ChangeTopic[] = []): Promise<void> {
    this.rememberForUndo();
    this.isolation = isolation;
    await this.showIsolationChange(otherTopics);
  }

  /**
   * Called after a change of what the isolation shows: another isolation, other active relations
   * or another direction. Without an arrangement of the isolation, cards appear and disappear
   * in place. With one, the layout is computed again for the classes shown now, so that new
   * classes get a real place and hidden ones leave no hole, as when a "Show" filter changes
   * (spec §4.4). This discards the manual moves made in the isolation.
   *
   * `remembersArrangement` is for the callers that recorded no undo step themselves: the
   * arrangement that a new layout replaces is then recorded here.
   */
  private async showIsolationChange(otherTopics: ChangeTopic[] = [], remembersArrangement = false): Promise<void> {
    const shownBefore = this.visibleNodeIds;
    this.recomputeVisibility();
    this.emit([...otherTopics, 'visibility', 'ui']);
    const shown = this.visibleNodeIds;
    const isSameSet = shown.size === shownBefore.size && Array.from(shown).every((id) => shownBefore.has(id));
    if (this.isolationPositions !== null && !isSameSet) {
      if (remembersArrangement) {
        this.rememberForUndo();
      }
      await this.computeLayout(true);
    }
  }

  /**
   * While a class is isolated, a layout only places the shown classes. When what changed concerns
   * every class (a "Show" filter, the display mode of all cards), the positions of the whole
   * diagram no longer fit: forgetting which grouping they were computed for makes them count as
   * missing, so the whole diagram is laid out again when the isolation ends.
   */
  private markDiagramPositionsOutdatedIfIsolated(): void {
    if (this.isolation !== null) {
      delete this.positionsGrouping[this.layout];
    }
  }

  /** False when no class is isolated, or when the isolation already reaches every class it can. */
  get canExtendIsolation(): boolean {
    if (this.graph === undefined || this.isolation === null) {
      return false;
    }
    return canExtendIsolation(this.isolation, this.graph.edges, this.neighborRules);
  }

  /** Number of hidden classes that "Extend isolation" would show. */
  countClassesOfNextIsolationLevel(): number {
    return this.isolation === null ? 0 : this.countClassesShownBy(extendedIsolation(this.isolation));
  }

  /** Number of hidden classes that showing the direct neighbors of `ids` would show. */
  countHiddenNeighborsInIsolation(ids: string[]): number {
    return this.isolation === null ? 0 : this.countClassesShownBy(isolationWithClasses(this.isolation, ids, 1));
  }

  /** Number of classes that another isolation would show and that are hidden now. The filters still apply. */
  private countClassesShownBy(isolation: IsolationState): number {
    if (this.graph === undefined) {
      return 0;
    }
    const shown = computeVisibleNodeIds(this.graph, this.filters, isolation, this.neighborRules);
    return Array.from(shown).filter((id) => !this.visibleNodeIds.has(id)).length;
  }

  /**
   * The selected classes and their direct neighbors through the active relations, in both
   * directions whatever the direction chosen for the isolation (spec §4.6, focus).
   */
  focusedNodeIds(): Set<string> {
    if (this.graph === undefined) {
      return new Set();
    }
    return findNeighborhood(this.selection, 1, this.graph.edges, { activeRelations: this.activeRelations, direction: 'both' });
  }

  // ---------------------------------------------------------------------------
  // Selection and moves
  // ---------------------------------------------------------------------------

  select(ids: string[], mode: 'replace' | 'toggle' | 'add'): void {
    // The selection is a new set after each change, never the same set modified: the user
    // interface compares the sets to know that what it computed from the selection is out of date.
    const selection = mode === 'replace' ? new Set(ids) : new Set(this.selection);
    if (mode !== 'replace') {
      for (const id of ids) {
        if (mode === 'toggle' && selection.has(id)) {
          selection.delete(id);
        } else {
          selection.add(id);
        }
      }
    }
    this.selection = selection;
    this.emit(['selection']);
  }

  /**
   * Grows the selection by one level: adds the classes that the selected ones are related to,
   * through the active relations and in the direction chosen in the side panel. In both
   * directions, these are the classes that the focus highlights around the selection, so each
   * call selects what was highlighted (spec §4.6). Classes hidden by a filter or by the
   * isolation are left out.
   */
  extendSelectionToNeighbors(): void {
    if (this.graph === undefined) {
      return;
    }
    const selection = new Set(this.selection);
    for (const id of findNeighborhood(this.selection, 1, this.graph.edges, this.neighborRules)) {
      if (this.visibleNodeIds.has(id)) {
        selection.add(id);
      }
    }
    if (selection.size > this.selection.size) {
      this.selection = selection;
      this.emit(['selection']);
    }
  }

  /** Selects every class that is shown: those that the filters and the isolation leave visible. */
  selectAll(): void {
    this.select(Array.from(this.visibleNodeIds), 'replace');
  }

  clearSelection(): void {
    if (this.selection.size > 0) {
      this.selection = new Set();
      this.emit(['selection']);
    }
  }

  moveNodes(ids: Iterable<string>, deltaX: number, deltaY: number): void {
    const positions = this.positions;
    for (const id of ids) {
      const position = positions.get(id);
      if (position !== undefined) {
        positions.set(id, { x: position.x + deltaX, y: position.y + deltaY });
      }
    }
    this.emit(['positions']);
  }

  /** Called by the renderer when the camera moved; only needed to save it. */
  setCamera(camera: CameraState): void {
    this.camera = camera;
    this.emit(['camera']);
  }

  /** Turns the semantic zoom of the cards on or off (spec §4.3). */
  setSimplifyCardsWhenZoomedOut(isEnabled: boolean): void {
    this.simplifyCardsWhenZoomedOut = isEnabled;
    this.emit(['zoomOptions', 'ui']);
  }

  /** Turns the merging of relations between groups, when zoomed out, on or off (spec §4.5). */
  setMergeRelationsWhenZoomedOut(isEnabled: boolean): void {
    this.mergeRelationsWhenZoomedOut = isEnabled;
    this.emit(['zoomOptions', 'ui']);
  }

  setSchemaDetail(detail: Partial<SchemaDetail>): void {
    this.schemaDetail = { ...this.schemaDetail, ...detail };
    this.emit(['schemaOptions', 'ui']);
  }

  setDoubleClickOpens(side: CodeSide): void {
    this.doubleClickOpens = side;
    this.emit(['openOptions', 'ui']);
  }

  setLevelOfDetail(level: LevelOfDetail): void {
    if (level !== this.levelOfDetail) {
      this.levelOfDetail = level;
      this.emit(['ui']);
    }
  }

  // ---------------------------------------------------------------------------
  // User interface state
  // ---------------------------------------------------------------------------

  openContextMenu(menu: ContextMenuState | null): void {
    this.contextMenu = menu;
    this.emit(['ui']);
  }

  toggleSidePanel(): void {
    this.isSidePanelOpen = !this.isSidePanelOpen;
    this.emit(['ui']);
  }

  /** The interface of the selection is shown while its panel is open and classes are selected. */
  get showsSelectionInterface(): boolean {
    return this.isInterfacePanelOpen && this.selection.size > 0;
  }

  toggleInterfacePanel(): void {
    this.isInterfacePanelOpen = !this.isInterfacePanelOpen;
    if (this.isInterfacePanelOpen) {
      this.isAnalysisPanelOpen = false;
    }
    // The arrows of the selection are drawn differently while the panel is open.
    this.emit(['selection', 'ui']);
  }

  toggleAnalysisPanel(): void {
    this.isAnalysisPanelOpen = !this.isAnalysisPanelOpen;
    if (this.isAnalysisPanelOpen) {
      this.isInterfacePanelOpen = false;
    }
    this.emit(['selection', 'ui']);
  }

  /** True while a panel covers the right side of the view. */
  get showsRightPanel(): boolean {
    return this.isAnalysisPanelOpen || this.showsSelectionInterface;
  }

  setChanges(changes: ClassChanges): void {
    this.changes = changes;
    this.changesFailure = '';
    this.emit(['ui']);
  }

  failChanges(message: string): void {
    this.changesFailure = message;
    this.emit(['ui']);
  }

  startAskingPreciseCalls(): void {
    this.isAskingPreciseCalls = true;
    this.preciseCallsMessage = '';
    this.emit(['ui']);
  }

  /** The end of a request for the calls of the language extension: new calls, or only a message. */
  finishAskingPreciseCalls(message: string, preciseCalls?: PreciseCalls): void {
    this.isAskingPreciseCalls = false;
    this.preciseCallsMessage = message;
    if (preciseCalls !== undefined) {
      this.preciseCalls = preciseCalls;
    }
    this.emit(['ui']);
  }

  /** The calls of the language extension refer to the lines of a scan: a new graph starts without them. */
  forgetPreciseCalls(): void {
    this.preciseCalls = createEmptyPreciseCalls();
    this.isAskingPreciseCalls = false;
    this.preciseCallsMessage = '';
  }

  /** Shows a message in the banner above the diagram. */
  showWarning(message: string): void {
    this.failureMessage = message;
    this.emit(['ui']);
  }

  dismissFailure(): void {
    this.failureMessage = '';
    this.emit(['ui']);
  }

  // ---------------------------------------------------------------------------
  // Persistence (spec §6)
  // ---------------------------------------------------------------------------

  toSavedState(): SavedDiagramState {
    const positions: SavedDiagramState['positions'] = {};
    for (const [layout, layoutPositions] of this.positionsByLayout) {
      positions[layout] = Object.fromEntries(layoutPositions);
    }
    return {
      version: 1,
      layout: this.layout,
      grouping: this.grouping,
      positions,
      positionsGrouping: { ...this.positionsGrouping },
      displayModes: Object.fromEntries(this.displayModes),
      collapsedGroups: Array.from(this.collapsedGroups),
      activeRelations: Array.from(this.activeRelations),
      filters: this.filters,
      camera: this.camera,
      simplifyCardsWhenZoomedOut: this.simplifyCardsWhenZoomedOut,
      mergeRelationsWhenZoomedOut: this.mergeRelationsWhenZoomedOut,
      schemaDetail: this.schemaDetail,
      doubleClickOpens: this.doubleClickOpens,
      neighborDirection: this.neighborDirection,
      // Left out when there is none: `undefined` fields are not written to the file.
      isolation: this.isolation ?? undefined,
      isolationPositions: this.isolationPositions === null ? undefined : Object.fromEntries(this.isolationPositions),
    };
  }

  private applySavedState(state: SavedDiagramState): void {
    const exists = (id: string) => this.nodeById.has(id);
    this.layout = state.layout;
    this.grouping = state.grouping;
    this.positionsByLayout = new Map();
    for (const [layout, positions] of Object.entries(state.positions)) {
      // Classes that disappeared since the last scan are dropped from the arrangement.
      const kept = Object.entries(positions ?? {}).filter(([id]) => exists(id));
      this.positionsByLayout.set(layout as LayoutKind, new Map(kept));
    }
    this.positionsGrouping = { ...state.positionsGrouping };
    this.displayModes = new Map(Object.entries(state.displayModes).filter(([id]) => exists(id)));
    this.collapsedGroups = new Set(state.collapsedGroups);
    this.activeRelations = new Set(state.activeRelations);
    this.filters = { ...createDefaultState().filters, ...state.filters };
    this.camera = state.camera;
    this.simplifyCardsWhenZoomedOut = state.simplifyCardsWhenZoomedOut ?? true;
    this.mergeRelationsWhenZoomedOut = state.mergeRelationsWhenZoomedOut ?? false;
    this.schemaDetail = { ...DEFAULT_SCHEMA_DETAIL, ...state.schemaDetail };
    this.doubleClickOpens = state.doubleClickOpens ?? 'definition';
    this.neighborDirection = state.neighborDirection ?? 'both';
    this.isolation = null;
    this.isolationPositions = null;
    // An isolation whose class disappeared has nothing to show: the diagram opens whole.
    if (state.isolation !== undefined && exists(state.isolation.nodeId)) {
      const addedClasses = state.isolation.addedClasses.filter((added) => exists(added.nodeId));
      const removedIds = state.isolation.removedIds.filter(exists);
      this.isolation = { ...state.isolation, addedClasses, removedIds };
      if (state.isolationPositions !== undefined) {
        this.isolationPositions = new Map(Object.entries(state.isolationPositions).filter(([id]) => exists(id)));
      }
    } else if (state.isolationPositions !== undefined) {
      // The saved view looked at the arrangement of the isolation, which is gone with it: without
      // a camera, the renderer shows the whole diagram.
      this.camera = undefined;
    }
  }

  // ---------------------------------------------------------------------------
  // Derived data
  // ---------------------------------------------------------------------------

  private computeCardLayoutOf(node: ClassNode): CardLayout {
    const footprint = footprintForDisplayMode(this.displayModeOf(node.id));
    return computeCardLayout(node, footprint, this.settings.maxMembersInAutoMode, this.metrics);
  }

  private recomputeAllCardLayouts(): void {
    this.cardLayouts = new Map();
    for (const node of this.graph?.nodes ?? []) {
      this.cardLayouts.set(node.id, this.computeCardLayoutOf(node));
    }
  }

  private recomputeGroupKeys(): void {
    this.groupKeyByNode = new Map();
    for (const node of this.graph?.nodes ?? []) {
      this.groupKeyByNode.set(node.id, groupKeyOf(node, this.grouping, this.graph!.files));
    }
  }

  private recomputeVisibility(): void {
    if (this.graph === undefined) {
      this.visibleNodeIds = new Set();
      this.nodeIdsKeptByFilters = new Set();
      return;
    }
    this.nodeIdsKeptByFilters = computeVisibleNodeIds(this.graph, this.filters, null, this.neighborRules);
    this.visibleNodeIds =
      this.isolation === null ? this.nodeIdsKeptByFilters : computeVisibleNodeIds(this.graph, this.filters, this.isolation, this.neighborRules);
  }

  private emit(topics: ChangeTopic[], animatePositions = false, fitView = false): void {
    const change: StoreChange = { topics: new Set(topics), animatePositions, fitView };
    for (const listener of this.listeners) {
      listener(change);
    }
  }
}

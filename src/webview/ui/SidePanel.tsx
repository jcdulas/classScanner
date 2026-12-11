// The floating side panel (spec §4.6): relation toggles, zoom options, what a double-click
// opens, isolation depth and filters, in sections that can be folded.

import { useMemo } from 'preact/hooks';
import { ALL_RELATION_KINDS, CodeSide, RelationKind } from '../../shared/graphModel';
import { NeighborDirection } from '../../shared/savedState';
import { DiagramController } from '../controller';
import { folderOf } from '../model/groups';
import { readTheme, toCssColor } from '../render/theme';
import { GlassButton, Section, Segmented, SegmentOption, Stepper, ToggleRow } from './controls';
import { ENTITY_KIND_LABELS, RELATION_LABELS, isolationSubject } from './labels';
import { FilterList } from './FilterList';
import { useStore } from './useStore';

/** What a double-click on a card opens (spec §4.6). */
const CODE_SIDE_OPTIONS: SegmentOption[] = [
  { value: 'definition', label: 'Source', title: 'The definition: the code of a method, usually in a .cpp file' },
  { value: 'declaration', label: 'Header', title: 'The declaration, in the body of the class, usually in a header' },
];

/** Which neighbors an isolation and Ctrl + click follow (spec §4.6). */
const NEIGHBOR_DIRECTION_OPTIONS: SegmentOption[] = [
  { value: 'both', label: 'Both', title: 'The classes it uses and the classes that use it' },
  { value: 'uses', label: 'Uses', title: 'Only the classes it uses: its base classes, the types of its attributes...' },
  { value: 'usedBy', label: 'Used by', title: 'Only the classes that use it: its derived classes, the classes that hold it...' },
];

interface SidePanelProps {
  controller: DiagramController;
}

export function SidePanel({ controller }: SidePanelProps) {
  const store = useStore(controller.store);
  const graph = store.graph;
  const theme = useMemo(() => readTheme(), [graph]);

  const edgeCounts = useMemo(() => {
    const counts = Object.fromEntries(ALL_RELATION_KINDS.map((kind) => [kind, 0])) as Record<RelationKind, number>;
    for (const edge of graph?.edges ?? []) {
      counts[edge.kind]++;
    }
    return counts;
  }, [graph]);

  const namespaces = useMemo(() => uniqueSorted(graph?.nodes.map((node) => node.namespace) ?? []), [graph]);
  const folders = useMemo(() => uniqueSorted(graph?.nodes.map((node) => folderOf(graph.files[node.file] ?? '')) ?? []), [graph]);

  const toggleEntityKind = (kind: string) => {
    const hidden = new Set(store.filters.hiddenEntityKinds);
    if (hidden.has(kind)) {
      hidden.delete(kind);
    } else {
      hidden.add(kind);
    }
    void store.setFilters({ hiddenEntityKinds: Array.from(hidden) });
  };

  // What is isolated, in a few words: the name of a class, or a number of chosen classes.
  const isolatedName = store.isolation === null ? undefined : isolationSubject(store.isolation, store.nodeById.get(store.isolation.nodeId)?.name ?? '');

  return (
    <aside class="side-panel glass">
      <Section title="Relations" summary={`${store.activeRelations.size} of ${ALL_RELATION_KINDS.length}`}>
        {ALL_RELATION_KINDS.map((kind) => (
          <ToggleRow key={kind} kind="switch" isOn={store.activeRelations.has(kind)} onToggle={() => store.toggleRelation(kind)}>
            <span class={`swatch line-${kind}`} style={{ borderColor: toCssColor(theme.relationColors[kind]) }} />
            <span class="row-label">{RELATION_LABELS[kind]}</span>
            <span class="count">{edgeCounts[kind]}</span>
          </ToggleRow>
        ))}
      </Section>

      <Section title="Zoomed out" summary={zoomSummary(store.simplifyCardsWhenZoomedOut, store.mergeRelationsWhenZoomedOut)}>
        <ToggleRow
          kind="switch"
          isOn={store.simplifyCardsWhenZoomedOut}
          onToggle={() => store.setSimplifyCardsWhenZoomedOut(!store.simplifyCardsWhenZoomedOut)}
          title="On: cards show their name, then a plain tile, as you zoom out. Off: cards always show their members."
        >
          <span class="row-label">Simplify cards</span>
        </ToggleRow>
        <ToggleRow
          kind="switch"
          isOn={store.mergeRelationsWhenZoomedOut}
          onToggle={() => store.setMergeRelationsWhenZoomedOut(!store.mergeRelationsWhenZoomedOut)}
          title="On: far away, the relations between two groups merge into one link. Off: every relation stays drawn."
        >
          <span class="row-label">Merge relations</span>
        </ToggleRow>
        {!store.simplifyCardsWhenZoomedOut && (
          <div class="hint">Cards keep their full layout at every zoom level. Their text is drawn once it is large enough to see.</div>
        )}
      </Section>

      <Section title="Double-click" summary={store.doubleClickOpens === 'definition' ? 'source file' : 'header'}>
        <div class="inline-setting">
          <span>Opens</span>
          <Segmented options={CODE_SIDE_OPTIONS} value={store.doubleClickOpens} onChange={(side) => store.setDoubleClickOpens(side as CodeSide)} />
        </div>
        <div class="hint">Double-click a class or a member to open its code. Shift + double-click opens the other file.</div>
      </Section>

      <Section title="Isolation" summary={isolatedName}>
        <div class="inline-setting">
          <span>Neighbor levels</span>
          <Stepper label="Neighbor levels" value={store.isolationDepth} minimum={1} maximum={5} onChange={(depth) => void store.setIsolationDepth(depth)} />
        </div>
        <div class="inline-setting">
          <span>Follows</span>
          <Segmented
            options={NEIGHBOR_DIRECTION_OPTIONS}
            value={store.neighborDirection}
            onChange={(direction) => void store.setNeighborDirection(direction as NeighborDirection)}
          />
        </div>
        {store.isolation === null ? (
          <div class="hint">
            Right-click a class and choose "Isolate" to show only its neighborhood. Ctrl + click follows the same neighbors. Right-click the background to
            load a saved isolation, or drop Markdown files generated by classScanner on the diagram (with Shift held) to isolate their classes.
          </div>
        ) : (
          <>
            <div class="hint">
              Right-click the diagram and choose "Extend isolation" to show one more level, as long as there is one, or "Save isolation" to find it again
              later.
            </div>
            <GlassButton icon="close" label={`Exit isolation of ${isolatedName}`} title="Show the whole diagram again" onPress={() => void store.clearIsolation()} />
          </>
        )}
      </Section>

      <Section title="Show">
        {Object.entries(ENTITY_KIND_LABELS).map(([kind, label]) => (
          <ToggleRow key={kind} kind="checkbox" isOn={!store.filters.hiddenEntityKinds.includes(kind)} onToggle={() => toggleEntityKind(kind)}>
            <span class="row-label">{label}</span>
          </ToggleRow>
        ))}
        <ToggleRow kind="checkbox" isOn={store.filters.showExternal} onToggle={() => void store.setFilters({ showExternal: !store.filters.showExternal })}>
          <span class="row-label">Forward-declared only</span>
        </ToggleRow>
      </Section>

      <Section title="Namespaces" summary={hiddenSummary(store.filters.hiddenNamespaces.length, namespaces.length)}>
        <FilterList
          items={namespaces}
          hidden={store.filters.hiddenNamespaces}
          separator="::"
          emptyLabel="(global namespace)"
          onChange={(hidden) => void store.setFilters({ hiddenNamespaces: hidden })}
        />
      </Section>

      <Section title="Folders" summary={hiddenSummary(store.filters.hiddenFolders.length, folders.length)} isInitiallyOpen={false}>
        <FilterList
          items={folders}
          hidden={store.filters.hiddenFolders}
          separator="/"
          emptyLabel="(scanned folder)"
          onChange={(hidden) => void store.setFilters({ hiddenFolders: hidden })}
        />
      </Section>
    </aside>
  );
}

function zoomSummary(simplifyCards: boolean, mergeRelations: boolean): string {
  if (simplifyCards && mergeRelations) {
    return 'cards, relations';
  }
  if (simplifyCards) {
    return 'cards';
  }
  return mergeRelations ? 'relations' : 'off';
}

function hiddenSummary(hiddenCount: number, totalCount: number): string {
  return hiddenCount === 0 ? `${totalCount}` : `${totalCount - hiddenCount} of ${totalCount}`;
}

function uniqueSorted(values: string[]): string[] {
  return Array.from(new Set(values)).sort((first, second) => first.localeCompare(second));
}

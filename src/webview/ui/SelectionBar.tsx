// The bar that appears at the bottom of the diagram while classes are selected.
// It gathers the actions that apply to the selection, so they are one click
// away instead of hidden in the context menu.

import { DisplayMode } from '../../shared/savedState';
import { DiagramController } from '../controller';
import { openTargetsOf } from '../model/openTargets';
import { GlassButton, Segmented, SegmentOption } from './controls';
import { SchemaButton } from './SchemaButton';
import { useStore } from './useStore';

const DISPLAY_OPTIONS: SegmentOption[] = [
  { value: 'auto', label: 'Auto', icon: 'auto', title: 'The selected cards follow the zoom level' },
  { value: 'compact', label: 'Compact', icon: 'compact', title: 'The selected cards show only their name' },
  { value: 'full', label: 'Full', icon: 'full', title: 'The selected cards show all their members' },
];

interface SelectionBarProps {
  controller: DiagramController;
}

export function SelectionBar({ controller }: SelectionBarProps) {
  const store = useStore(controller.store);
  const ids = Array.from(store.selection);
  if (ids.length === 0) {
    return null;
  }
  const modes = new Set(ids.map((id) => store.displayModeOf(id)));
  const commonMode = modes.size === 1 ? Array.from(modes)[0] : undefined;
  const single = ids.length === 1 ? store.nodeById.get(ids[0]) : undefined;
  // One button per file of the class: its header, and its source file when there is one.
  const openTargets = single === undefined || store.graph === undefined ? [] : openTargetsOf(single, store.graph.files);

  return (
    <div class="selection-bar glass bar">
      <span class="selection-count">{single !== undefined ? single.name : `${ids.length} classes`}</span>
      <span class="bar-divider" />
      <Segmented options={DISPLAY_OPTIONS} value={commonMode} onChange={(mode) => store.setDisplayMode(ids, mode as DisplayMode)} />
      <span class="bar-divider" />
      {single !== undefined && (
        <>
          <GlassButton icon="isolate" label="Isolate" title="Show only this class and its neighbors" onPress={() => void store.isolate(single.id)} />
          {openTargets.map((target) => (
            <GlassButton
              key={target.file}
              icon={target.isHeader ? 'header' : 'code'}
              label={target.fileName}
              title={target.description}
              onPress={() => controller.openSource(target.file, target.line)}
            />
          ))}
        </>
      )}
      {single === undefined && (
        <GlassButton icon="isolate" label="Isolate" title="Show only the selected classes, without their neighbors" onPress={() => void store.isolateSelection()} />
      )}
      <GlassButton
        icon="interface"
        label="Interface"
        title="List how the selection is interfaced with the rest of the code: what uses it, and what it uses"
        isActive={store.isInterfacePanelOpen}
        onPress={() => store.toggleInterfacePanel()}
      />
      <SchemaButton controller={controller} />
      <GlassButton
        icon="markdown"
        label="Markdown"
        title="Generate Markdown files for an LLM from the sources and headers of the selection"
        onPress={() => controller.exportSelectionSources('markdown')}
      />
      <GlassButton
        icon="archive"
        label="Zip"
        title="Export the sources and headers of the selection as a .zip archive"
        onPress={() => controller.exportSelectionSources('zip')}
      />
      <GlassButton icon="close" title="Clear the selection (Escape)" onPress={() => store.clearSelection()} />
    </div>
  );
}

// The root component of the webview user interface.
//
// The WebGL canvas fills the whole webview (`diagram-host`). The user
// interface floats above it as glass panels: bars at the top, the side panel
// on the left, the selection bar and status at the bottom, and on the right the
// panel of the interface of the selection or the analysis panel.

import { useEffect, useRef, useState } from 'preact/hooks';
import { DiagramController } from '../controller';
import { AnalysisPanel } from './AnalysisPanel';
import { ContextMenu } from './ContextMenu';
import { Icon } from './Icon';
import { InterfacePanel } from './InterfacePanel';
import { SelectionBar } from './SelectionBar';
import { SidePanel } from './SidePanel';
import { PhaseOverlay, StatusPill, ZoomControls } from './StatusBar';
import { TopBar } from './TopBar';
import { useStore } from './useStore';

interface AppProps {
  controller: DiagramController;
}

/**
 * How long the invitation to drop stays after the last `dragover` event. The browser sends
 * one every few tens of milliseconds while files are dragged over the page, and none when the
 * drag leaves the window or is cancelled.
 */
const DROP_INVITATION_MS = 250;

/** The kinds of data that a drag of files carries: files of the system, or URIs of files of the explorer of VS Code. */
const FILE_DRAG_TYPES = ['Files', 'text/uri-list', 'resourceurls'];

export function App({ controller }: AppProps) {
  const store = useStore(controller.store);
  const hostRef = useRef<HTMLDivElement>(null);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);

  useEffect(() => {
    if (hostRef.current !== null) {
      void controller.attachRenderer(hostRef.current);
    }
  }, [controller]);

  // Ctrl+Z undoes, Ctrl+Y or Ctrl+Shift+Z redoes, Ctrl+A selects every class that is shown (Cmd on macOS).
  // Escape closes the menu, then clears the selection, then leaves the isolation mode.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLInputElement) {
        return;
      }
      const key = event.key.toLowerCase();
      if ((event.ctrlKey || event.metaKey) && (key === 'z' || key === 'y')) {
        event.preventDefault();
        if (key === 'y' || event.shiftKey) {
          store.redo();
        } else {
          store.undo();
        }
        return;
      }
      if ((event.ctrlKey || event.metaKey) && key === 'a') {
        // Without this, the browser would select the texts of the controls.
        event.preventDefault();
        store.selectAll();
        return;
      }
      if (event.key !== 'Escape') {
        return;
      }
      if (store.contextMenu !== null) {
        store.openContextMenu(null);
      } else if (store.selection.size > 0) {
        store.clearSelection();
      } else {
        void store.clearIsolation();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [store]);

  // Markdown files of sources dropped on the diagram: their classes are isolated (spec §4.6).
  // While files are dragged over the diagram, a message says what a drop does.
  useEffect(() => {
    let invitationTimer: number | undefined;
    // A drop is only offered to a page that accepts the drag while it is over it.
    const onDragOver = (event: DragEvent) => {
      event.preventDefault();
      if (event.dataTransfer === null) {
        return;
      }
      event.dataTransfer.dropEffect = 'copy';
      if (FILE_DRAG_TYPES.some((type) => event.dataTransfer?.types.includes(type))) {
        setIsDraggingFiles(true);
        window.clearTimeout(invitationTimer);
        invitationTimer = window.setTimeout(() => setIsDraggingFiles(false), DROP_INVITATION_MS);
      }
    };
    const onDrop = (event: DragEvent) => {
      // Without this, the browser would leave the diagram to show the dropped file.
      event.preventDefault();
      window.clearTimeout(invitationTimer);
      setIsDraggingFiles(false);
      if (event.dataTransfer !== null) {
        void controller.dropFiles(event.dataTransfer);
      }
    };
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.clearTimeout(invitationTimer);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('drop', onDrop);
    };
  }, [controller]);

  return (
    <div class={`app ${store.isSidePanelOpen ? 'panel-open' : ''}`}>
      <div class="diagram-host" ref={hostRef} />
      <PhaseOverlay controller={controller} />
      <TopBar controller={controller} />
      {store.isSidePanelOpen && <SidePanel controller={controller} />}
      <StatusPill controller={controller} />
      <SelectionBar controller={controller} />
      <InterfacePanel controller={controller} />
      <AnalysisPanel controller={controller} />
      <ZoomControls controller={controller} />
      <ContextMenu controller={controller} />
      {isDraggingFiles && (
        <div class="drop-invitation">
          <div class="drop-message glass">
            <Icon name="markdown" size={22} />
            Drop Markdown files generated by classScanner to show only their classes
          </div>
        </div>
      )}
    </div>
  );
}

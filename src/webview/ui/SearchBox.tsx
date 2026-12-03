// The search box (spec §4.6). Choosing a result selects its class, or the classes of its file,
// and moves the camera to them; the result can also be opened in the editor. What is found
// is decided in `model/search.ts`.

import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { DiagramController } from '../controller';
import { codeLocationOf } from '../model/openTargets';
import { SearchResult, findSearchResults } from '../model/search';
import { Icon } from './Icon';

interface SearchBoxProps {
  controller: DiagramController;
}

export function SearchBox({ controller }: SearchBoxProps) {
  const store = controller.store;
  const [query, setQuery] = useState('');
  const [isOpen, setIsOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  // Ctrl+F (Cmd+F on macOS) focuses the search box.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const results = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle === '' || store.graph === undefined) {
      return [];
    }
    return findSearchResults(store.graph, store.nodeIdsKeptByFilters, needle);
  }, [query, store.graph, store.nodeIdsKeptByFilters]);

  const close = () => {
    setIsOpen(false);
    inputRef.current?.blur();
  };

  const showInDiagram = (result: SearchResult) => {
    void controller.showClasses(result.classIds);
    close();
  };

  const openInEditor = (result: SearchResult) => {
    if (result.node !== undefined) {
      // The same side as a double-click on the card: the definition or the declaration (spec §4.6).
      const location = codeLocationOf(result.node, result.member, store.doubleClickOpens);
      controller.openSource(location.file, location.line);
    } else if (result.file !== undefined) {
      controller.openSource(result.file, 1);
    }
    close();
  };

  /** Says that choosing the result adds classes to the isolation. */
  const isolationNote = (result: SearchResult) => {
    const isOutside = store.isolation !== null && result.classIds.some((id) => !store.visibleNodeIds.has(id));
    return isOutside ? ' · outside the isolation' : '';
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setHighlightedIndex((index) => Math.min(results.length - 1, index + 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setHighlightedIndex((index) => Math.max(0, index - 1));
    } else if (event.key === 'Enter' && results.length > 0) {
      const result = results[Math.min(highlightedIndex, results.length - 1)];
      // Enter shows the result in the diagram, Ctrl+Enter opens it in the editor.
      if (event.ctrlKey || event.metaKey) {
        openInEditor(result);
      } else {
        showInDiagram(result);
      }
    } else if (event.key === 'Escape') {
      close();
    }
  };

  return (
    <div class="search">
      <div class="search-field">
        <Icon name="search" size={15} />
        <input
          ref={inputRef}
          type="text"
          spellcheck={false}
          placeholder="Search classes and files"
          value={query}
          onInput={(event) => {
            setQuery(event.currentTarget.value);
            setHighlightedIndex(0);
            setIsOpen(true);
          }}
          onFocus={() => setIsOpen(true)}
          onBlur={() => window.setTimeout(() => setIsOpen(false), 150)}
          onKeyDown={onKeyDown}
        />
        {query === '' ? (
          <span class="key-hint">Ctrl F</span>
        ) : (
          <span class="search-clear" role="button" title="Clear" onMouseDown={() => setQuery('')}>
            <Icon name="close" size={13} />
          </span>
        )}
      </div>
      {isOpen && results.length > 0 && (
        <div class="popover glass search-results" role="listbox">
          {results.map((result, index) => (
            <div
              key={result.key}
              role="option"
              aria-selected={index === highlightedIndex}
              class={`menu-item ${index === highlightedIndex ? 'highlighted' : ''}`}
              title="Enter: show in the diagram. Ctrl+Enter: open in the editor."
              onMouseDown={(event) => {
                event.preventDefault();
                showInDiagram(result);
              }}
            >
              <span class={`result-kind kind-${result.kind}`}>{result.kind}</span>
              <span class="result-name">{result.name}</span>
              <span class="result-context">
                {result.context}
                {isolationNote(result)}
              </span>
              <span
                class="result-open"
                role="button"
                title="Open in the editor"
                onMouseDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  openInEditor(result);
                }}
              >
                <Icon name="code" size={14} />
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

# Changelog

## 0.1.18

- The right-click menu no longer has **Export sources**: the sources of the selection are exported with the **Sources** button of the selection bar, or with **Export Diagram**.

## 0.1.17

- The Markdown export of sources no longer ends with instructions about the answer (`<answer_instructions>`): it describes the files, and what the model has to do with them is left to your question. The git repository that the paths for patches are relative to is now named in the reading instructions.

## 0.1.16

- The Markdown export of sources is now structured with tags, the way Claude reads long documents best, instead of Markdown headings and code blocks: `<description>`, `<reading_instructions>`, `<file_tree>`, `<classes>`, then one `<document>` per source file with its `<source>`, its `<patch_path>` and its `<document_content>`. The content of a file is still written as it is, without XML entities. The instructions about the answer now come last, after the source files.

## 0.1.15

- New export of the sources of the selected classes as **Markdown for an LLM**, beside the `.zip` archive: the **Sources** button of the selection bar and **Export sources** in the right-click menu now ask for the format. The Markdown files are made to be attached to a question in the web interface of a language model, to analyze the code or to get git patches.
  - Every file is written in full and unchanged, in Markdown files of 250 KB at most (`engine.md`, `engine-2.md`...). A header and its source file follow each other.
  - Each Markdown file starts with an index of the files that it holds: how to read it, how to answer, the tree of these files with their sizes, and their classes with the place of their declaration.
  - Paths are absolute and written with `/`. Each file also has its path in the git repository, and the export asks the model for patches that `git apply --recount --ignore-whitespace` applies.
- The list of files of each Markdown export is saved in `~/.classscanner/`. **Export Diagram** > **Sources as Markdown: a saved list of files** exports a list again with the files as they are now, without selecting the classes again.

## 0.1.14

- Scanning again while a class is isolated, with an arrangement of its own: when the scan changes the classes that the isolation shows, they are laid out again and the view follows them. A new neighbor was put in a column beside the others, where it could cover another group, and a class that had left the neighborhood left a hole.
- When a scan no longer finds the isolated class, the view moves to the whole diagram instead of staying where the isolation was.

## 0.1.13

- New **Follows** setting in the side panel: an isolation and Ctrl + click follow the relations in both directions, only toward the classes that a class uses, or only toward the classes that use it.
- While a class is isolated, the right-click menu of a class offers **Show neighbors**, which shows the neighbors of the selected classes only. It and **Extend isolation** say how many classes they add.
- Ctrl + Z and Ctrl + Y also undo and redo the steps of an isolation: isolating a class, extending the isolation, adding or removing classes, leaving it.
- The isolation is saved with the diagram, with its arrangement and the classes added and removed by hand: a diagram closed while a class is isolated opens the same way.

## 0.1.12

- Ctrl + click on a selected class, or on the background, extends the selection to the next level of neighbors: the classes related to the selected ones through the relations that are switched on. Each click goes one level further. Ctrl + click no longer removes a class from the selection: use Shift + click.
- While a class is isolated, the right-click menu offers **Extend isolation**, which shows one more level of neighbors. The status shows how many levels the isolation has.
- The search also finds files by name: choosing a file shows the classes that it declares or implements.
- While a class is isolated, the search finds the classes outside the isolation too, and choosing one adds it to the isolation. **Show Class in Diagram** and the lists of the analysis panel do the same, instead of saying that the class is hidden.
- While a class is isolated, the right-click menu of a class offers **Remove from isolation**, which hides the selected classes.
- While a class is isolated, **Recompute layout** and a change of layout place only the classes that are shown, next to each other, instead of leaving them scattered at their place in the whole diagram. Extending the isolation then lays them out again. Leaving the isolation gives the whole diagram back as it was.

## 0.1.11

- The extension icon now shows an aligned class hierarchy in sage, lime and cream with forest-green outlines.

## 0.1.10

- Git changes and editor navigation use the source ranges of classes and their method definitions. Edits to a free function after a class no longer mark that class as changed.
- Call analysis distinguishes a class pointer from an object or reference when choosing between overloads, including calls through `auto`, attributes and method results.
- Automatic rescans respect file and folder exclusions in both trees of a paired scan.
- Diagram arrangements and scan depths are now saved per user in `~/.classscanner/`. Existing arrangements are restored when their folder is reopened.
- From the code to the diagram: **Show Class in Diagram**, in the right-click menu of a C or C++ editor and in the command palette, selects in the diagram the class under the cursor and moves the view to it.
- New **Analysis** panel, opened from the top bar: the cycles of uses between classes and between groups, the shortest path of uses between two selected classes, the most used classes and those that nothing uses, and the classes changed since the last commit or since a git branch.
- **Check calls with the C++ extension**, in the panel of the interface of a selection: asks the C++ language extension installed in VS Code (checked with Microsoft C/C++) who calls the methods of the selected classes and what they call. It finds the calls that the scan cannot follow, such as those through a lambda or a template; the calls it found are marked with a check.
- The scan follows more calls by itself: on a variable declared with `auto`, on what another call returns (`pool.nextJob()->run()`), on `std::make_unique<T>()`, on a cast, on an element of a container, and on attributes and methods inherited from a base class. When a method has overloads that return different classes, the arguments of the call choose the right one: `find(42)` and `find("name")` are told apart.
- Functions that belong to no class, such as `main`, are read: what they use of the classes is listed in the interface of a selection, and a class that only such a function uses no longer looks unused.

## 0.1.9

- Interface of a selection: the new **Interface** button of the selection bar lists how the selected classes are wired to the rest of the code. "Used by" shows what the rest of the code uses of them, "Uses" what they use of the rest; each line is one declaration or one call, and opens in the editor. The lists can be copied as text. While the panel is open, the arrows that enter the selection and those that leave it have their own colors.
- The scan now finds method calls between classes, from the declared types of parameters, local variables and attributes. They detail the interface of a selection; as they are found without a compiler, some calls are missed.
- A relation keeps every line that declares it, not only the first one: the two attributes that hold a class, each method that uses it.
- The schema for an LLM also lists the relations that come from classes outside the selection.
- A double-click on a card opens the code under the pointer: a member on its line, the class elsewhere. It opens the source file (`.cpp`), at the definition of the method, and Shift + double-click opens the header, at the declaration. The new "Double-click" section of the side panel swaps the two. Alt + click no longer opens a file, and the display mode of a card now cycles with Alt + double-click.
- The context menu offers both the declaration and the definition of a method that is defined outside its class, and a search result opens on the side that a double-click opens.

## 0.1.8

- A click on an arrow opens the line that declares its relation: the base class of an inheritance, the attribute of a composition or an aggregation, the method or the line of code of a dependency, the `#include`, the `friend` declaration, the nested class. The arrow under the pointer is highlighted, and a tooltip says what the click opens.
- Files opened from the diagram always go to the same editor column. When the only other column was on the left of the diagram, or when the file was already open in another column, a member and a class could open in two different columns.

## 0.1.7

- Faster scan on network drives and other slow disks, about 4 times on a project of 2000 files: the files are listed with one disk access per folder instead of one per file, and they are read in parallel by the parser workers.

## 0.1.6

- Sharp text in the diagram: characters are drawn for their exact size on screen and placed on whole pixels, like text in the editor, instead of being scaled from a larger image. The text is redrawn each time the zoom stops, on any screen density, and in PNG exports.

## 0.1.5

- Paired header and source folders are scanned together: scanning a folder under `src` also scans the same path under a sibling `inc` or `include` folder, and the other way round. Classes get the methods defined in the other tree, and an `#include "util.h"` leads to the header of the mirror folder.
- A class can be opened in its header or in its source file: the selection bar and the context menu have one entry per file (`engine.h`, `engine.cpp`).
- A click on a card only selects it. It no longer opens a file when it lands on a member line, so selecting, dragging or double-clicking a card cannot open one by accident. Alt + click opens the member under the pointer, or the class; the context menu has a "Go to" entry for the member.
- A file opened from the diagram is shown in a single editor, in the column on the right of the diagram, instead of a new column each time.

## 0.1.4

- New extension icon, in the flat style of VS Code.

## 0.1.3

- Checking or unchecking a "Show" filter (classes, structs, unions, enums, templates, forward-declared only) computes the layout again: hidden classes leave no hole. Like "Recompute layout", this discards the manual moves and can be undone with Ctrl + Z.

## 0.1.2

- Undo and redo (Ctrl+Z, Ctrl+Y) for moves, display modes, collapsed groups and layout changes.
- Orthogonal edges with rounded corners, spread along the sides of the cards; derived classes share the arrow head of their base class.
- Related groups are placed side by side, and a collapsed group gives its room back.
- "Compact" and "Full" for every card compute the layout again instead of pushing cards one by one.
- An include is drawn once between the main classes of the two files, instead of between all their classes.
- Search also finds methods and attributes; Ctrl+Enter opens a result in the editor.
- The diagram scans again when a C++ file of its folder is saved (setting `classScanner.rescanOnSave`).
- Methods are marked with a diamond and attributes with a circle; the color still gives the visibility.
- Ctrl + click adds a class to the selection or removes it; Alt + click now opens the class declaration.
- The schema for an LLM can be made lighter (without private members, public members only, no members, without file locations), with an estimate of its size in tokens.
- The source archive finds the .cpp file of a header in more project layouts, such as `include/myproject/x.h` with `src/x.cpp`.
- The scan depth is asked the first time only; the new "Change Scan Depth" command and the Depth button change it.

- Thinner relation lines, arrow heads and diamonds.
- The relations that are turned on stay visible at every zoom level, instead of being merged between groups when zoomed out. Dense sets of relations are drawn more transparent.
- New "Zoomed out" switches in the side panel: "Simplify cards" (turn it off to keep full cards at every zoom level) and "Merge relations" (turn it on to merge the relations between groups when zoomed out).

## 0.1.1

- Extension icon.
- Rewritten extension page: quick start, features with screenshots, commands, settings.

## 0.1.0

First version.

- Scan a folder of `.cpp`, `.hpp` and `.h` files, with a depth limit, without any build configuration.
- Classes, structs, unions, enums and templates, with their members.
- Seven relation kinds, each with its own switch: inheritance, composition, aggregation, dependency, include, friend and nesting.
- WebGL diagram with semantic zoom, smooth beyond 1000 classes.
- Three layouts: grouped by namespace, folder or file with collapsible groups; global hierarchy; organic.
- Cards can be moved and pinned to a compact or full view; the arrangement is saved in the workspace.
- Go to source, search, filters, neighborhood focus and isolation, minimap.
- Rectangle selection with Ctrl + drag.
- Exports: PNG and SVG images, a compact schema for language models, and the sources of the selected classes as a `.zip` archive.
- "Liquid glass" interface that follows the VS Code theme.

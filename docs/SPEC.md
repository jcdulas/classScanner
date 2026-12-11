# classScanner — Specification

A VS Code extension that scans a folder of C++ sources and displays an interactive class diagram in WebGL, designed to stay smooth and readable beyond 1000 classes.

Status: specification v1, implemented. Sections 8 and 11 give the measured results.

## 1. Scope

### In scope

- Scanning a folder, with configurable depth, for `.cpp`, `.hpp` and `.h` files.
- Extracting classes, structs, unions, enums and templates, with their members.
- Seven relation types, each one toggled on or off separately.
- A WebGL diagram (PixiJS v8) with semantic zoom, three layouts and collapsible groups.
- Users can drag classes and keep a personal arrangement for each scanned folder.
- Navigation: go to source, show in the diagram the class under the cursor of the editor, search, filters, neighborhood focus, minimap, PNG/SVG export.
- Analysis of who uses whom: interface of a selection, cycles, path between two classes, most used and unused classes, classes changed since a git reference.
- Exports of the selected classes: a compact text schema for language models, and their source files, in a `.zip` archive or as Markdown files for a language model. The same Markdown files from files and folders of the explorer of VS Code.

### Out of scope for v1

- Semantic analysis by the extension itself, through clang / clangd (no `compile_commands.json`). On request, the calls of the selected classes are asked to the C++ language extension that the user has installed (§3.3).
- Incremental scanning: every scan, manual or after a file is saved, is complete.
- Nodes for `typedef` / `using` and free functions. What free functions use of the classes is kept (§3.2), without a card.
- Editing code from the diagram.
- Languages other than C++.

### Compatibility

- The extension must work on VS Code 1.130.0 and later: `engines.vscode` is `^1.130.0` in `package.json`.
- `@types/vscode` is pinned to the newest published version that is not newer than 1.130.0 (`1.125.0`: no `1.130.x` version of the package exists), so that using a recent API fails at compile time.
- Extension tests run against VS Code 1.130.0 in addition to the current stable version.
- The extension host code and the webview code only use the Node and browser features available in the runtimes bundled with VS Code 1.130.0.

### Code and documentation requirements

- Everything is written in English: code, comments, documentation, UI text, commit messages.
- The code must be understandable by an intermediate developer with about five years of experience. The concrete rules are in [CLAUDE.md](../CLAUDE.md).

## 2. Scanning and analysis

### 2.1 Triggers

| Command | Access | Effect |
|---|---|---|
| `classScanner.scanFolder` | Right-click on a folder in the explorer, command palette | Asks for the depth, scans, opens the diagram |
| `classScanner.rescan` | Button in the diagram toolbar, command palette | Runs a complete scan again with the same parameters |
| `classScanner.changeDepth` | Depth button in the status of the diagram, command palette | Asks for another depth and scans again |
| `classScanner.exportDiagram` | Toolbar, command palette | PNG or SVG export |
| `classScanner.showInDiagram` | Right-click in a C or C++ editor while a diagram is open, command palette | Shows in the diagram the class under the cursor (§4.6) |

The scan is always complete: no cache is kept between two scans. When a diagram is reopened, the folder is scanned again and the saved arrangement is reapplied (§6).

While a diagram is open, saving a C++ file within the scan depth triggers a rescan one second later. The same extension and exclusion filters apply to saves and file discovery, relative to each scan root (§2.2). Several saves in a row give one scan. The arrangement, selection and camera are kept. Progress appears in the status bar. The setting `classScanner.rescanOnSave` turns this off.

### 2.2 Depth and file selection

- Depth `0`: only the files directly in the folder. Depth `N`: up to N levels of subfolders. `-1`: unlimited (default).
- The depth is asked the first time a folder is scanned, prefilled with the last value used. A folder that has a saved arrangement is scanned again with its saved depth, which "Change Scan Depth" changes.
- Exclusions are configurable globs. Default: `**/build/**`, `**/out/**`, `**/node_modules/**`, `**/.git/**`, `**/third_party/**`, `**/external/**`.
- Files above a size limit (default 2 MB) are skipped and listed in the scan report. The size is checked when the file is opened to be read.

Paired header and source folders. Many projects keep their headers and their sources in two sibling folders with the same tree inside, `inc/core/engine.h` and `src/core/engine.cpp`. Scanning `src/core` alone would find method definitions without their classes, so the two halves are scanned together:

- When a folder of the scanned path, or the scanned folder itself, is named `src`, `source` or `sources`, the same path under a sibling named `inc`, `include` or `includes` is scanned too, if it exists; and the other way round. Names are compared without case. Scanning `project/src/core` also scans `project/inc/core`; scanning `project/inc` also scans `project/src`.
- The closest such folder that has a counterpart on disk is used. Without one, the folder is scanned alone.
- The depth and the exclusions apply to both folders.
- File paths are then relative to the folder that contains the two trees (`project`), so they start with `src/` or `inc/`. The saved arrangement stays attached to the folder the user scanned.
- The scan report and the status of the diagram name the paired folder.

### 2.3 Parser

- `web-tree-sitter` (WASM) with the `tree-sitter-cpp` grammar, bundled in the extension: no native dependency, no build configuration.
- Parsing is spread over a pool of `worker_threads` in the extension host, with progress and cancellation through `vscode.window.withProgress`.
- `.h` files are parsed with the C++ grammar, even when they contain C.
- The scan is written for slow file systems such as network drives, where each file system call waits for a round trip to the server:
  - listing the files costs one call per folder and none per file, and several folders are listed at the same time;
  - each parser worker reads its files with synchronous calls. Asynchronous calls of Node share one pool of 4 threads for the whole process; with synchronous calls every worker waits for its own file.

### 2.4 Known tree-sitter limits and workarounds

| Problem | Workaround |
|---|---|
| Export macros (`class MYLIB_API Foo : public Bar`) that break the parsing of the declaration | A pre-pass replaces with spaces (offsets preserved) the macros listed in `classScanner.ignoredMacros`, plus automatic detection of an `ALL_CAPS` identifier between `class`/`struct` and the name |
| `#if` / `#else` branches | All branches are parsed, duplicate declarations are merged |
| No type resolution | Heuristic resolution by name (§2.6) |
| Complex templates, macros that generate classes | Best effort; unrecognized declarations are counted in the scan report |

### 2.5 Extracted entities

| Entity | Extracted content |
|---|---|
| `class`, `struct`, `union` | Qualified name, namespace, file and line, attributes (name, type, visibility, `static`), methods (name, signature, visibility, `virtual`, `static`, `const`, pure virtual), base classes |
| `enum`, `enum class` | Qualified name, underlying type, values |
| Template | Parameters shown in the name (`Foo<T>`); specializations are attached to the primary template and listed in its card |

Merge rules:

- The identity of an entity is its qualified name (`ns::Outer::Inner`).
- A declaration in a header and the method definitions in a `.cpp` (`Foo::bar() {…}`) feed the same node.
- A forward declaration (`class Foo;`) is ignored when a definition exists. Otherwise it produces an "external" node, hidden by default.
- An abstract class (at least one pure virtual method) is flagged as such.

### 2.6 Type name resolution

For each referenced type, in order:

1. Exact qualified name, resolved from the current namespace outward to the enclosing namespaces, taking the file's `using namespace` directives into account.
2. `typedef` / `using` aliases, resolved one level deep.
3. Short name that is unique in the whole project.
4. Otherwise: unresolved. The relation is dropped and counted in the scan report.

Types outside the project (`std::string`, `int`…) produce neither a node nor an edge.

## 3. Relations

Each type has its own toggle in the side panel. Only inheritance is active when the diagram opens.

| Type | Detection | Notation |
|---|---|---|
| Inheritance | Base class list, with visibility and `virtual` | Solid line, hollow triangle |
| Composition | Member by value, `std::unique_ptr<T>`, container of values (`std::vector<T>`) | Solid line, filled diamond |
| Aggregation | Pointer member, reference, `shared_ptr` / `weak_ptr`, container of pointers | Solid line, hollow diamond |
| Dependency | Types of method parameters and return values; types used in method bodies (local variables, `new T`, `T::f()`, casts) | Dashed line, open arrow |
| Include | `#include` between project files, drawn once between the main class of each file | Thin dotted line |
| Friend | `friend class` declarations | Dashed line, «friend» label |
| Nesting | Class declared inside another one | Solid line, circled plus on the container side |

Rules:

- Template arguments are explored: `std::map<Key, std::shared_ptr<Value>>` produces one relation to `Key` and one to `Value`.
- A dependency from A to B is not created when an inheritance, composition or aggregation from A to B already exists.
- Edges of the same type between the same two classes are deduplicated; for composition and aggregation, a `*` multiplicity wins over `1`. The edge keeps every line that declares it, with the attribute or the method that does: two attributes of the same class, the methods that take it as a parameter, the first line of each method that uses it in its code.
- Edges from a class to itself are dropped.
- Dependencies found in `.cpp` bodies are attached to the class that owns the method. Code in free functions creates no edge: its uses of classes are kept apart (§3.2).
- An include is a relation between two files. Drawing it between every class of one file and every class of the other would add many edges that say nothing more, so it is drawn once, between the main class of each file: the class named like the file (`scene.h` and `Scene`), otherwise the first class that is not nested in another. For a `.cpp` file, the classes considered are those whose methods it defines.
- Without the include paths of the compiler, an include is matched to a scanned file relative to the folder of the including file, then by path suffix (`<mylib/core/engine.h>` finds `include/mylib/core/engine.h`). When several files match, the one whose folders resemble most those of the including file wins: `#include "util.h"` in `src/core/engine.cpp` is `inc/core/util.h`, not `inc/net/util.h`.

### 3.1 Method calls

The scan also finds the calls from a method of a class to a method of another class. They are not drawn in the diagram: they detail the interface of a selection (§4.8).

Without a compiler, the class of the object of a call is not always known. A call is kept only when the source names the class, and dropped otherwise: a call that is listed is right most of the time, but calls are missed.

| Call | Kept when |
|---|---|
| `scene->add()`, `scene.add()`, `this->scene->add()` | `scene` is a parameter or a local variable of the method, or an attribute of the class, and its declared type names a project class. Template arguments are explored, so a `std::unique_ptr<Scene>` is a `Scene`. The variable of a range-based `for` counts as a local variable |
| `Registry::instance()` | The name before `::` is a project class. Calls into `std` are ignored |
| `update()`, `this->update()` | The class does not declare `update` itself and one of its base classes provides it: the call goes to that base class |
| An expression: `pool.nextJob()->run()`, or a variable declared with `auto` | The type of the expression, worked out as described below, names a project class |
| An expression of which nothing is known: what a lambda returns, the result of an operator | Exactly one of the classes that the caller has an inheritance, composition, aggregation or dependency relation to has a method of that name |

The type of an expression is worked out from the declared types of what it is made of, the way a compiler does for the simple cases:

| Expression | Its type |
|---|---|
| A variable declared with `auto` | The type of the expression that gives it its value; for the variable of a range-based `for`, the type of what it goes through |
| `object.method()`, `object->method()` | What `method` returns, in the class of `object` or in one of its base classes |
| `method()` | What the method of the class, or of one of its base classes, returns; otherwise what the free function of that name returns, from its definition or from its prototype |
| `Class::method()` | What that method returns |
| `Class(...)`, `new Class`, `(Class*)x`, `static_cast<Class*>(x)`, `std::make_unique<Class>()` and the like | `Class`: the type is written |
| `object.attribute`, `this->attribute`, a name that is no local variable | The declared type of the attribute, in the class or in one of its base classes |
| `(x)`, `*x`, `&x`, `x[i]` | Parentheses preserve the type. Taking an address produces a pointer. Dereferencing or indexing a raw pointer to a class yields an object of that class. |

- As for a declared type, the result is the project classes that the type names, itself or in its template arguments: a `std::vector<Job*>` names `Job`. This is right for the container and for its elements, since the method that is called tells them apart. For the same reason, a method or a member that none of these classes has (`pointer.get()`, `list.front()`, `iterator->second`) belongs to a wrapper or to a container, and gives the same classes.
- The names of a return type or of an attribute type are resolved where the class is declared, not where the expression is written.
- When the type is known and has no method of the called name, the call is dropped: it is not given to another class.
- What is not done, and that a compiler does: working out template arguments, expanding macros, following lambdas and function pointers, applying overloaded operators. The C++ language extension can be asked for these (§3.3).

When a method, or a free function, has overloads that return different types, the arguments of the call choose among them, as a compiler does, with what the scan knows:

1. An overload that the number of arguments does not fit is left out. Parameters with a default value can be left out of a call; `...` and a parameter pack take any number of arguments.
2. Each argument is compared with its parameter. What is known of an argument is the project classes that its type names (§3.1, type of an expression), the declared type of a variable, or the kind of a value written in the code: `42`, `1.5`, `'c'`, `"text"`, `true`, `nullptr`.

   | Argument and parameter | Rank |
   |---|---|
   | The same class, or the same kind of type: a whole number, a floating-point number, a character, a boolean, a text, a pointer | 3 |
   | A conversion that the language does by itself: a number to another kind of number, a class to one of its base classes, a pointer to a boolean | 2 |
   | A conversion that a class may define: a text between quotes to a `std::string`, a value to a class | 1 |
   | Nothing is known of the argument or of the parameter (a template parameter, a type outside the scanned files) | 0 |
   | No conversion: a number to a text, an object to a number, a class to an unrelated class | the overload is left out |

3. Among the overloads that are left, those with the highest sum of ranks are kept. The return types of all of them are taken: one in general, several when the arguments do not tell them apart.

- As in the language, a class that declares a method hides the methods of the same name of its base classes: only its own overloads are compared.
- For overloads taking `A*` and `A&`, preserve the indirection of declared arguments, attributes and return types. A known class pointer matches the pointer overload and a class object matches the reference overload.
- A text between quotes is a pointer to characters: given the choice between a `bool` and a `std::string` parameter, the language takes `bool`, and so does the scan.
- When every overload is left out, a conversion that the scan does not know is assumed, and all the overloads are kept.
- This is not the full rule of the language: conversions defined by classes are not looked for, and templates are not worked out.

- In every case the class must have a method of that name, declared by itself or by one of its base classes. The call goes to the class of the object, even when the method is declared by one of its base classes.
- A class that is only forward-declared in the scan has no known method: it is trusted when the source names it.
- Calls inside a class, and calls of free functions, are not listed. Constructors are not calls: the dependency relation already shows them.
- A call is kept once per calling method, called class and method name, with the line of its first occurrence.

### 3.2 Free functions

A function that belongs to no class, such as `main`, has no card and no arrow in the diagram, but it uses classes. Ignoring it would make a class that only `main` uses look unused. The scan therefore keeps what each free function uses of the classes:

- a dependency on each class named in its signature or in its code, once per function, with the first line that names it;
- its method calls, found by the rules of §3.1 that do not need a class: the declared type of a parameter or of a local variable, `Class::method()`, and for any other object the single class named by the function that has a method of that name.

Details:

- Only functions with their code are read. Of a prototype (`Job* findJob();`), only the type that it returns is kept, for the expressions that call it (§3.1). A function is named with its namespaces (`app::run`); a namespace without a name adds nothing.
- A function defined with a qualified name whose first part is not a scanned class (`void app::shutdown() { … }`, or a method of a class outside the scanned files) is a free function too.
- These uses appear in the interface of a selection (§4.8), where a free function is placed by its file, and they make a class count as used in the analysis (§4.9).
- Global variables are not read: a class only used as the type of a global variable has no use.

### 3.3 Calls found by the C++ language extension

The scan works out the type of simple expressions only (§3.1): it misses the calls whose object needs a compiler, such as what a lambda or a template returns, or the right overload among several. A language extension that compiles the code knows them. On request, for the selected classes only, the extension asks the one that the user has installed, through the commands of VS Code that any language extension answers (`vscode.prepareCallHierarchy`, `vscode.provideIncomingCalls`, `vscode.provideOutgoingCalls`): it does not depend on a particular one. It was checked with Microsoft C/C++ 1.35.

- For each method of the selected classes, at its definition when it is outside the class and at its declaration otherwise, two questions are asked: who calls it, and what it calls. Constructors and destructors are not asked about (§3.1), nor pure virtual methods, which have no code.
- An answer gives the other function as a file, the lines it covers and its name. A function that covers the first line of a method of the graph with that name is that method; any other caller is a free function (§3.2); any other called function (a free function, a method of a library) is left out. Functions outside the scanned files are left out, and so are calls inside a class.
- The answers complete the calls of the scan for the interface of a selection (§4.8): a call that both found is marked as confirmed, a call that only the language extension found is added, confirmed too. A call that only the scan found stays, unmarked. They are kept until the next scan, whose lines they would no longer match, and are not saved.
- Cost, measured with Microsoft C/C++ 1.35: about 3 s per method for "who calls" on the synthetic project (2000 files), 0.5 s on a project of a few files; about 10 ms for "what it calls". The methods are therefore asked one after the other behind a notification that shows the progress and can cancel it; what was found before a cancellation is kept. Above 100 methods, the user confirms first.
- A language extension needs a few seconds after it starts: until a first method has been answered, a method without an answer is asked again for up to 15 s.

Limits that come from the language extension, as measured with Microsoft C/C++:

- A method without code in the project (declared only, or defined in a library) is not known to its call hierarchy: no answer. The panel says how many methods had none.
- A call through a pointer to a base class is a call of the method of the base class, not of the methods that override it. With a pure virtual method in the base class, that call is found by neither side: it only stays in the list when the scan found it.
- When no language extension answers at all, the panel says so.

## 4. Diagram

### 4.1 Rendering

- PixiJS v8 (WebGL2) in a VS Code webview.
- Text uses PixiJS bitmap fonts made from the editor font. (MSDF fonts were considered; they need a font file prepared at build time, which rules out using the user's editor font.)
- Readable text is as sharp as text drawn by the editor, because its characters fall exactly on the pixels of the screen:
  - when the zoom stops, a font is drawn for the exact size, in device pixels, of each text size in use, and the texts are created again with it;
  - cards, texts and the diagram itself are placed on whole device pixels;
  - while the zoom is changing, texts keep the font of the previous zoom, scaled, and are sharp again 150 ms after it stops;
  - group titles, which keep one size on screen, are always sharp.
- Fonts drawn once at 32 px and scaled are used where an exact font is not worth it or not possible: below a zoom of 0.5, where text is under 6 pixels tall, for the big class names of the compact level, whose size differs for every card, for the «friend» labels of relations, and for texts with characters outside of printable ASCII.
- PNG exports draw the text for the pixels of the image in the same way.
- Viewport culling backed by a spatial index (Flatbush); text objects exist only for the cards on screen at a level of detail that displays text, and are destroyed when the card leaves the screen.
- Edges are drawn in batches, one batch per relation type. Turning a type off hides its batch; turning it on shows the batch, redrawing it only if the view changed in the meantime.
- Edges are built for an area larger than the view and rebuilt when the camera stops after leaving that area or zooming by more than 30%.
- Dashed and dotted lines are drawn dash by dash. A batch that would need more than 20,000 dashes is drawn with solid lines instead.

### 4.2 Style

The whole interface follows a "liquid glass" style, with a VS Code touch: every color comes from the active theme (light, dark, high contrast), the accent is the theme's focus color, and the fonts are those of VS Code and of its editor.

- **Controls**: translucent panels that blur what is behind them (`backdrop-filter`), with a bright rim at the top, soft shadows and pill shapes. No native HTML control is used: selects, check boxes, sliders and buttons are replaced by segmented controls, dropdown menus, switches, custom check boxes and steppers (`src/webview/ui/controls.tsx`), all usable with the keyboard. Icons are inline SVG.
- **Cards**: rounded corners, a header with a top-to-bottom gradient in the color of the group (namespace or folder), a slightly see-through body, a bright rim inside the border and a soft shadow. Real blur behind 1500 cards would be too costly in WebGL, so the glass look is suggested with these cheap shapes (`src/webview/render/glassStyle.ts`).
- **Groups**: panes of glass tinted with the group color.
- **Background**: the canvas is transparent; the page behind it shows the editor background with soft patches of the accent colors.
- Each member has an icon: a diamond for a method, a circle for an attribute, in the color of its visibility (green for public, yellow for protected, red for private, taken from the theme's chart colors).
- Italics for abstract classes and virtual methods; a badge for `struct`, `union`, `enum` and templates.
- Colors are updated when the theme changes.

### 4.3 Compact view and full view

Three levels of detail, driven by the zoom:

| Level | Zoom (screen pixels per diagram unit) | Card in `auto` mode | Pinned `compact` | Pinned `full` |
|---|---|---|---|---|
| Overview | below 0.2 | Colored rectangle; group names only | Colored rectangle | Colored rectangle |
| Compact | 0.2 to 0.55 | Class name, enlarged to fill the card | Class name, enlarged | All members |
| Full | 0.55 and above | Header, attributes, methods (capped) | Header only | All members |

This semantic zoom is controlled by the "Simplify cards" switch of the side panel, on by default. When it is off, cards keep the content of the Full level at every zoom level. Their text is only drawn when it is at least about 2 screen pixels tall (zoom of 0.15 and above): below that it cannot be seen, and drawing it for 1500 cards costs 20 frames per second instead of 60.

Each class has a display mode: `auto` (default, follows the zoom), `compact` or `full` (pinned). At the Overview level every card is a plain rectangle whatever its mode: text would not be readable there. Pinning is done with Alt+double-click, the context menu, or on the whole selection. Two global buttons force everything to compact or to full; a third one returns to `auto`. As almost every card then changes size, these three buttons compute the layout again.

Card footprint in the layout:

- The footprint of a card in `auto` mode is the one of its full view, capped at 12 member lines (beyond that: a "+ N more" line). Zooming therefore changes the content of the card without ever moving its neighbors.
- A card pinned to `full` shows all its members: it grows and pushes its neighbors away locally.
- A card pinned to `compact` shrinks to its header; the freed space is only reclaimed on demand ("Recompute layout").

### 4.4 Layouts

Three layouts to choose from in the toolbar, computed in a web worker:

| Layout | Description | Engine |
|---|---|---|
| Grouped (default) | Collapsible groups; inside each group, layers that follow the structural relations; groups are then packed next to each other, related groups close together | elkjs (layered, then rectpacking) |
| Global hierarchy | A single layered layout, base classes at the top | elkjs (layered) |
| Organic | Force simulation, strongly linked classes move closer; classes of a group start close together | d3-force |

- Grouping criterion to choose from: namespace (default), folder, file, none.
- Group boxes and collapsing exist in the grouped layout only. In the other layouts the classes of a group are scattered, so the group only shows as the header color of its cards.
- Groups are packed in an order where groups with many relations between them (of any type) follow each other, so that they end up side by side.
- A collapsed group becomes a single node showing its name and its number of classes. Collapsing or expanding a group packs the groups again: a collapsed group gives its room back. The cards keep their place inside their group.
- The layout only uses the relation types checked as "structural" (default: inheritance and composition), so that enabling dependencies does not disrupt the arrangement.
- The global hierarchy, and groups of more than 300 classes in the grouped layout, are layered by inheritance only. With composition as well, a dense project gives chains hundreds of layers deep (measured: 20 s of computation and a diagram 3 million units tall, against 0.7 s with inheritance only).
- Switching layout animates the transition. Each layout keeps its own manual positions.
- "Recompute layout" computes the current layout again: it reclaims the room freed by compact cards and discards the manual positions of that layout.
- The layout only places the classes kept by the "Show" filters (entity types, forward-declared classes). Changing one of these filters computes the current layout again, so that hidden classes leave no hole and shown ones get a real place; the other layouts are computed again when they are shown. This discards the manual positions, and can be undone. The namespace and folder filters hide cards in place instead: the other cards do not move.
- Isolating a class (§4.6) also hides the other cards in place. A layout computed while a class is isolated then places only the classes that are shown, next to each other, and fits the view to them. This holds for "Recompute layout", a change of layout, a change of grouping, the display mode of every card and a "Show" filter.
  - These positions are the arrangement of the isolation. They are kept apart from the positions of the whole diagram, which do not change. They are saved with the isolation (§6).
  - Once the isolation has an arrangement, it is computed again each time the shown classes change: the isolation is extended, its depth changes, another class is isolated, or a relation type that changes the neighborhood is toggled. New classes get a real place and hidden ones leave no hole. This discards the manual moves made in the isolation, and can be undone.
  - A scan does the same when it changes the classes that the isolation shows: a new neighbor, or a class that left the neighborhood or the sources. The view is then fitted to the new arrangement. A scan that finds the same classes shown keeps the arrangement, its manual moves and the camera.
  - Leaving the isolation drops its arrangement: the cards go back, with an animation, to their place in the whole diagram. When the whole diagram has no up-to-date positions (the layout, the grouping, a "Show" filter or the display mode of every card changed during the isolation), it is laid out then.

### 4.5 Edge readability at scale

- By default, the relations that are turned on stay visible at every zoom level: edges are not hidden or merged because the view is far away.
- The "Merge relations" switch of the side panel, off by default, merges them when zoomed out instead: at the Overview level of the grouped layout, the edges between two groups become a single link, and the edges inside a group are not drawn.
- Edges are drawn thin, so that they take little room: lines of about 1 screen pixel, whatever the zoom, and arrow heads and diamonds of 7 screen pixels. Far away, arrow heads and diamonds shrink with the cards instead of covering them.
- In the grouped and global hierarchy layouts, edges are orthogonal: horizontal and vertical segments with rounded corners. An edge leaves a card through the side that faces the other card and enters the other card through the facing side. The edges that share a side of a card are spread along it and ordered like the cards they lead to. The derived classes of a base class all arrive at the middle of its side, where they share one arrow head and form a tree. In the organic layout, where cards are placed in every direction, edges are straight segments.
- Edges are routed one relation type at a time, each type slightly shifted, so that toggling a type does not move the others. They do not avoid the cards in their way: they pass behind them.
- When many edges of a type are on screen, they are drawn more transparent: up to 400 edges are almost opaque, and thousands form a veil that leaves the cards visible.
- When a group is collapsed, the edges that reach it always merge into a single link per pair of groups. The thickness of a merged link grows with the logarithm of the number of relations; hovering shows the count per type.
- Edges whose two ends are outside the viewport are not drawn.
- Selecting a class brings its edges to the front and dims the others.

### 4.6 Interactions

| Action | Effect |
|---|---|
| Mouse wheel, drag on the background | Zoom centered on the cursor, pan |
| Ctrl+drag (Cmd on macOS), anywhere | Rectangle selection of several classes; with Shift, added to the selection |
| Shift+drag on the background | Rectangle selection added to the selection |
| Drag a card or a group title | Moves it. Dragging a selected card moves the whole selection |
| Click on a class | Selects it alone, with neighborhood focus: its relations are highlighted, the rest is dimmed. Nothing else: a click never opens a file |
| Double-click on a class | Opens what is under the pointer in the editor: the member on a member line, the class elsewhere. It opens the definition, in the `.cpp` file, unless the side panel says the declaration (see below) |
| Shift+double-click on a class | The same, on the other side: the declaration when a double-click opens the definition |
| Ctrl+click on a class (Cmd on macOS) | Adds the class to the selection. On a class that is already selected, or on the background: extends the selection to the next level of neighbors (see below) |
| Shift+click on a class | Adds the class to the selection, or removes it |
| Click on a group title | Selects the classes of the group |
| "Select all" (context menu), Ctrl+A | Selects every class that is shown: those that the filters and the isolation leave visible. The entry says how many |
| "Isolate" (context menu) | Shows only the class and its neighbors up to N levels (N adjustable from 1 to 5), in the direction chosen in the side panel (see below) |
| "Isolate the selection" (context menu of a class, with several classes selected), "Isolate" (selection bar, with several classes selected) | Shows only the selected classes, without their neighbors: an isolation of chosen classes (see below) |
| "Extend isolation" (context menu, while a class is isolated) | Shows one more level of neighbors around the isolated class; the entry says how many classes it adds (see below) |
| "Show neighbors" (context menu of a class, while a class is isolated) | Shows the direct neighbors of the selected classes only; the entry says how many classes it adds (see below) |
| "Remove from isolation" (context menu of a class, while a class is isolated) | Hides the selected classes, which contain the class under the pointer (see below) |
| "Save isolation…" (context menu, while a class is isolated) | Saves the isolation under a name, to show it again later (see below) |
| "Load a saved isolation…" (context menu of the background or of a group) | Shows one of the saved isolations of the scanned folder (see below) |
| Drop Markdown files on the diagram, with Shift held | Isolates the classes of the source files that these Markdown files hold (see below). While files are dragged over the diagram, a frame and a message say what a drop does. "Isolate the classes of Markdown files…", in the context menu of the background or of a group, asks for the files instead |
| Click on an arrow | Opens the declaration of its relation in the editor (see below). The arrow under the pointer is drawn in the accent color, with a hand cursor |
| Alt+double-click on a card | Cycles the mode `auto` → `full` → `compact` |
| Double-click on a group title | Collapses or expands the group |
| Right-click | Context menu: display modes, isolate, extend the isolation, remove classes from it, open the header or the source file of the class, go to the member under the pointer (to its declaration or to its definition, when a method is defined outside its class), copy of the schema of the selection, collapse the group, select all, save the isolation; on the background or on a group, load a saved isolation and isolate the classes of Markdown files |
| "Show Class in Diagram", in the editor | Right-click in a C or C++ file, or the command palette: selects in the diagram the class that the line of the cursor belongs to, and moves the view to it (see below) |
| Ctrl+F | Search by name (substring, case-insensitive) among classes, files, methods and attributes (see below). Enter recenters on the class of the result, or on the classes of a file; Ctrl+Enter opens the result in the editor, on the side that a double-click opens, and a file at its first line |
| Ctrl+Z, Ctrl+Y | Undo and redo the changes of the arrangement: moves (one step per drag), display modes, collapsed groups, layout, grouping, "Recompute layout", the layout computed for a "Show" filter (the filter itself stays as it is), and each step of an isolation: isolating a class, extending the isolation, adding or removing classes, leaving it. Up to 50 steps, kept until the next scan |
| Escape | Closes the menu, then clears the selection, then leaves the isolation |

A tooltip shows the qualified name of a card when its text is not readable, the counts of a merged link, and the relation of the arrow under the pointer with the file and line that a click opens (`Composition: Engine → Timer · click to open engine.h:12`).

Each mouse gesture does one thing. On a card, a click selects, a drag moves and a double-click opens the code: selecting or moving a card never opens a file by accident. An arrow has nothing to select or to move, so a click on it opens its declaration; the highlight of the arrow under the pointer shows beforehand that a click does something there.

Extending the selection and the isolation, one level of neighbors at a time:

- The neighbors of a class are the classes it has a relation with, among the relation types that are switched on. The "Isolation" section of the side panel chooses the direction that is followed: "Both" (the default), "Uses" for the classes that the class uses, or "Used by" for the classes that use it. A class uses another one when it is the origin of the relation: a derived class uses its base class, a class uses the types of its attributes and the classes that its methods name, a file uses the files it includes. Over several levels, "Uses" gives what a class depends on and "Used by" what a change of the class can reach. The choice is saved with the diagram (§6).
- Ctrl+click extends the selection to the neighbors of all the selected classes. The next click goes one level further. With the direction "Both", these are the classes that the neighborhood focus leaves undimmed around the selection, so each click selects what was highlighted; the focus itself always shows both directions. Classes hidden by a filter or by the isolation are not selected. Ctrl+click never removes a class from the selection: Shift+click does.
- A double-click with Ctrl held does nothing more than its two clicks, so that quick Ctrl+clicks never open a file.
- An isolation starts with the depth of the side panel. While a class is isolated, the context menu offers "Extend isolation to N levels" wherever the right-click lands: on a class, on a group or on the background. The entry ends with the number of hidden classes that the level shows, such as "(+12)", so that a level that would flood the view can be seen beforehand. It adds one level to that isolation only: the next isolation starts again at the depth of the side panel. The entry is not offered once the isolation reaches every class it can. The status shows the current number of levels. Changing the depth in the side panel sets the neighborhood of the isolated class back to that depth; changing the direction applies to the isolation in progress.
- "Show neighbors", in the context menu of a class while a class is isolated, shows the direct neighbors of the selected classes and of no other class. It is offered when some of these neighbors are hidden, and says how many. The classes it shows get further levels when the isolation is extended, like the others.

Adding classes to the isolation and removing classes from it:

- A class that the user asks to see is added to the isolation when the isolation does not show it: a search result, "Show Class in Diagram" from the editor, and the classes shown from the analysis panel (§4.9) or from the interface of a selection (§4.8). Only a filter can keep it hidden.
- An added class comes alone, without its neighbors. Each time the isolation is extended afterwards, it gets one level of neighbors, like the classes that were already shown.
- "Remove from isolation" hides the selected classes and takes them out of the selection. A removed class stays hidden when the isolation is extended; the classes that are reached through it are still shown. It comes back when the user asks to see it again, with a search for example.
- Added and removed classes belong to one isolation: isolating a class again starts without them. Each of these changes is one step for "undo".
- When the isolation has an arrangement (§4.4), adding or removing a class computes it again, like extending the isolation.

Saving an isolation and showing it again:

- A saved isolation keeps the classes that the isolation shows, not the class and the levels that gave them: it shows the same classes again later, whatever relations are switched on and whatever direction is followed by then. The classes that a filter hides are part of it. It also keeps the classes removed by hand, so that they stay hidden when it is extended, and its arrangement, when it has one (§4.4), with the layout and the grouping that the arrangement was computed for.
- "Save isolation…" asks for a name, in an input box of VS Code that proposes the name of the isolated class and the number of the others, or the name of the saved isolation that was loaded: saving it again under that name updates it. An isolation saved under the same name is replaced. The last 10 saved isolations of a scanned folder are kept (§6).
- "Load a saved isolation…" shows them in a list of VS Code, the most recent first, each with its number of classes and its date. The chosen one replaces the isolation in progress, if any; it is one step for "undo". Two buttons at the end of each line rename the isolation and delete it, after a confirmation; the list is then shown again.
- The classes that the sources no longer have are left out. The saved arrangement is used when the layout and the grouping are those it was computed for and it still fits the classes that are shown; otherwise the classes are laid out again. An isolation saved without an arrangement shows its classes where they are in the whole diagram. The view moves to the classes that are shown.
- An isolation of chosen classes has no neighborhood of its own: the status says "Isolated: 12 chosen classes", or the name of the saved isolation that was loaded ("Isolated: rendering"), which it keeps when it is extended. Extending it shows one more level of neighbors around each of its classes. "Isolate the selection" gives such an isolation from the selected classes.

Isolating the classes of Markdown files:

- The Markdown files are those that classScanner generates from sources (§4.7). Their classes are the classes of the diagram that their source files declare or implement: a Markdown file that only holds `engine.cpp` gives the class `Engine`, declared in a header that it does not hold. Forward-declared classes are left out.
- The source files are found by their absolute paths. When no file of the diagram has one of these paths, the Markdown files were generated from another folder or on another machine: the files are then found by their path for patches (§4.7), which starts at the root of the git repository and not at the root of the diagram. A file of the diagram is the file of a document when one of the two paths ends with the other, at a folder (`project/src/engine.cpp` for `src/engine.cpp`); a document that fits several files this way is left out. A message says that the files were recognized by their path in the repository.
- Several Markdown files dropped together give one isolation with the classes of them all. The isolation is one of chosen classes, as a saved isolation without an arrangement: the classes stay where they are in the whole diagram, the view moves to them, and "Recompute layout" brings them together (§4.4).
- VS Code opens a file that is dropped on an editor: holding Shift while dropping gives the drop to the diagram instead. Files dragged from the file manager of the system are read by the webview; files dragged from the explorer of VS Code come as URIs, which the extension host reads. Only `.md` files are read.
- A message tells when the dropped files are not Markdown files of classScanner, or when none of their source files declares a class of the diagram.

Searching by name:

- A class is matched on its qualified name, a method or an attribute on its name, and a file on its name without its folders. The results list the classes first, then the files, then the members; in each kind, the names that start with the text come first, then the shorter names.
- A file result stands for the classes that the file declares or implements: choosing it selects them all and moves the view to them.
- The search looks at the classes that the filters keep. While a class is isolated it also finds the classes outside the isolation, marked "outside the isolation" in the list: choosing one adds it to the isolation.

Opening the declaration of a relation:

- The declaration is the line of the sources that creates the relation:

  | Relation | Line that is opened |
  |---|---|
  | Inheritance | The base class in the list of bases of the derived class |
  | Composition, aggregation | The attribute |
  | Dependency | The method, for a type of its parameters or of its return value; the first line that uses the class, for a type used in the code of a method |
  | Include | The `#include` directive |
  | Friend | The `friend` declaration |
  | Nesting | The declaration of the nested class |

- When several declarations create the same relation, the first one found is opened: declarations in class bodies come before code in `.cpp` files. The interface of a selection lists them all (§4.8).
- An arrow is under the pointer when the pointer is within 5 screen pixels of its line. Cards hide the arrows that pass behind them. While classes are selected, their arrows, drawn over the others, are looked at first, and the click keeps the selection.
- A merged link (§4.5) stands for several relations: a click on it opens nothing.

Opening a class in the editor:

- A class has up to two files to open: the file that declares it, usually a header, and the file that implements it, usually a `.cpp`. The selection bar and the context menu show one entry per file, named after it (`engine.h`, `engine.cpp`), so that the user chooses.
- The implementation is the first method of the class defined outside of it, in another file than the declaration. When methods are defined in several files, the file named like the one of the declaration wins. When no method is found, it is the top of the companion source file of the header (§4.7), if there is one. A class that lives in a single file has one entry.

Opening a class or a member with a double-click:

- Code has two sides: the declaration, in the body of the class, usually in a header, and the definition, usually in a `.cpp` file. A double-click opens one side and Shift+double-click the other. The "Double-click" section of the side panel chooses the side of the plain double-click: "Source" (the definition, the default) or "Header" (the declaration). The choice is saved with the diagram (§6).
- For a class, the declaration and the definition are the two files described above. For a method, the definition is the line where its code starts, when the method is defined outside its class (`void Engine::run() { … }`), in a `.cpp` file or further down in the header.
- Overloads are told apart by the types of their parameters and of their return value, compared by their short names (`Scene::Item` is `Item`). Overloads with the same types, such as `begin()` and `begin() const`, get their definitions in the order of the class.
- What has no definition of its own opens at its declaration on both sides: an attribute, a method written in the body of its class or without code in the scanned files, a class that lives in a single file.

From the editor to the diagram:

- "Show Class in Diagram" takes the file and the line of the cursor of the active editor, and the diagram used last among those that contain the file.
- The scan records the inclusive line ranges of class definitions and methods defined outside their class, including template headers. A nested class owns its own lines. Free functions and gaps between definitions have no owning class. For editor navigation, a line above every definition still shows the first class.
- The class is selected and the view moves to it. A collapsed group that hides it is expanded. A class outside the isolation is added to it (see above). A class hidden by a filter stays hidden, and a message says so.
- A file that is not part of an open diagram gives a message.

Where files open, whatever opened them (a class, a member, an arrow, a search result):

- Every file opens in the same editor column: the column on the right of the diagram; when there is none, the column on its left; when the diagram is alone, a new column on its right. A third column is never created while a column that can show code exists.
- In that column a file is shown in one editor only: the tab it already has, or a preview tab that the next file replaces.

The diagram fills the whole view; the user interface floats above it:

- **Top left**: side panel toggle, search, undo and redo.
- **Top center**: layout (segmented control), grouping criterion (dropdown), "Recompute layout", and the display mode of every card (auto, compact, full).
- **Top right**: analysis (§4.9), rescan and export.
- **Side panel** (left, can be hidden; each section can be folded):
  - a switch for each of the seven relation types, with its line style and edge count;
  - "Zoomed out": the switches "Simplify cards" (§4.3) and "Merge relations" (§4.5);
  - "Double-click": what a double-click on a card opens, the source file or the header;
  - the isolation depth and the direction of the neighbors that an isolation and Ctrl+click follow;
  - "Show": filters by entity type (class, struct, union, enum, template) and display of external nodes (declarations without a definition); changing one computes the layout again (§4.4);
  - filters by namespace and by folder (check box trees with a text filter), which hide cards in place.
- **Bottom left**: status (classes shown, level of detail, scan duration), the scan depth, which is a button to change it, and access to the scan report.
- **Bottom right**: zoom controls (zoom out, zoom level, zoom in, fit) above the minimap, which shows the groups and a draggable viewport rectangle.
- **Right**, above the zoom controls, while it is open: the panel of the interface of the selection (§4.8) or the analysis panel (§4.9). Opening one closes the other.
- **Selection bar** (bottom center, only while classes are selected): display mode of the selection; for a single class, isolate and one button per file to open (header, source file); interface of the selection (§4.8), schema for a language model, "Markdown" (Markdown files of the sources, §4.7), "Zip" (archive of the sources, §4.7), clear the selection.

"Fit" places the diagram in the part of the view that the floating panels leave free. Below 1280 px of width the controls of the top bars keep only their icon, and below 860 px so do the buttons. Below 1100 px the controls of the selection bar keep only their icon.

### 4.7 Export

- PNG: current view or whole diagram, with a scale factor. The whole diagram is rendered in tiles when it exceeds the maximum texture size.
- SVG: generated from the model (not from a WebGL capture), selectable text, whole diagram or selection.
- The export respects the current filters, active relations and display modes.

The "Export Diagram" command, which the "Export" button of the top bar runs, lists the exports in groups, each entry named after what it produces: "Generate Markdown files from the selected classes" and "Generate Markdown files from a saved list of files" first, then "Export the sources and headers of the selected classes as a .zip", the schemas and the images.

Exports of the selected classes, from the selection bar or the "Export Diagram" command; the context menu only copies the schema:

- **Schema for a language model**: compact text, close to C++ declarations, that can be pasted into a prompt. Classes are grouped by namespace, each with its bases, members, and file and line; the active relations follow, one line each (`A *-- B`, `A o-- B`, `A ..> B`...), in three blocks: relations inside the selection, relations from the selection to classes outside of it, and relations from classes outside to the selection (among them `A --|> B` for a class outside that derives from a class of the selection). A legend at the top explains the notation. It is copied to the clipboard or saved as a Markdown file. The same schema can be exported for every visible class.
  - The size of a prompt matters, so the schema can be made lighter: all members, without private members, public members only, or no member at all (classes and relations only); and with or without the file and line of each class. When members are left out, the header of the schema says so.
  - The "LLM schema" button of the selection bar opens a panel with these two options and an estimate of the size in tokens (see "Estimates in tokens" below), updated as the options change. The options are saved with the arrangement. The "Export Diagram" command asks for them.
- **Sources as a `.zip` archive** ("Zip" in the selection bar), either keeping the folder tree of the scanned folder or flat (every file at the root; files with the same name get their folders in their name, `core/util.h` → `core_util.h`): the export asks which. The files of a class are:
  - the file that declares it;
  - the files that define its methods outside the class, found by the scan;
  - its companion files: files with the same name and another extension. Headers and sources are often kept in separate trees, so when several files have the right name, the one whose folders resemble most those of the file wins, counting the folders they have in common from the file upward: `inc/core/engine.h` goes with `src/core/engine.cpp` (mirror trees), and `include/myproject/engine.h` with `src/engine.cpp` (an extra folder level). Two files are companions only when each is the best match of the other; without any folder in common, a file is only taken when it is the only candidate.
- **Sources as Markdown files for a language model** ("Markdown" in the selection bar): the same files as the archive, written one after the other in Markdown files. They are made to be attached to a question in the web interface of a language model, which analyzes the code and answers with git patches that the user applies by hand: the model is their only reader. It is an export of its own, apart from the archive: the two have nothing in common but their files.
  - Before anything is written, a preview shows what the export will hold: a list of VS Code with the source files, all checked, each with its size and an estimate in tokens, under a title that gives the number of checked files, the total size of the Markdown files, their estimate in tokens and their number (`Markdown for an LLM: 12 of 14 files, 143 KB, about 35,700 tokens, in 1 Markdown file`). Unchecking a file leaves it out of the export, and the title follows. The totals are those of the Markdown files as they will be written, with what they say around the source files: they are built again in memory for the checked files, 150 ms after the last change (20 ms for 100 source files, 320 ms for the 2000 files of the synthetic project). Enter goes on; while the title tells a problem (no file checked, a schema too large), it does nothing.
  - Two buttons above the list act on it. "Headers only" unchecks the implementation files (`.c`, `.cc`, `.cpp`, `.cxx`, `.c++`) and checks the others: declarations without the code of the functions are the usual way to make an export lighter. The other one sorts the files by size, the largest first, or by path again. The check box of VS Code at the top of the list checks or unchecks everything.
  - With a budget of tokens (the setting `classScanner.markdownTokenBudget`, §7), the title compares the estimate with it: `about 35,700 tokens (24% of 150,000)`, or `about 162,300 tokens (12,300 over the budget of 150,000)`. The budget is an indication: an export over it can still be generated.
  - The export then asks for a folder, not for a file: an export usually has several Markdown files, and one folder per export keeps the contexts of several questions apart. The Markdown files take the name of their folder, so that the files of two exports can be attached to the same question: `engine-context/engine-context.md`, then `engine-context-2.md`, `engine-context-3.md`. The dialog opens where the previous export of the scanned folder was put, beside its folder. The message that ends the export can show the files in the file manager of the system.
  - A Markdown file never exceeds a maximum size, so an export has as many files as it needs. The maximum is the setting `classScanner.markdownMaxFileSizeKB` (§7): 250 KB by default (250,000 bytes), the limit of the tools that these files were first made for, and 20 KB at least. The description of each one tells its place ("part 2 of an export in 3 parts").
  - An export made from a diagram can start with what the diagram knows beside the source files: the schema of the classes, as the "LLM schema" button writes it with its options and the active relations, and their interface with the rest of the code (§4.8), as its panel copies it. They tell the model what a change touches outside the files that it sees. Both are about the classes that the exported files declare: a file brings all its classes to the export, selected or not, so these are the classes whose code the model sees, and the interface is what crosses their border.
    - They are in the first Markdown file only, in the tags `<class_schema>` and `<class_interface>`, after `<classes>`; the reading instructions of that file explain them. They are the one thing that a Markdown file says about more than its own files.
    - The schema is written with the options of the diagram at the time of the export; they are recorded in the export with the scan of the diagram, so that the same texts can be written again later (see "Generating an export again").
    - In the preview they are two entries above the source files, each with its size and its estimate in tokens. They are not checked at first: an export is its source files alone until the user asks for more. Checking one adds it, and the next export starts with the two entries as the last export left them: the choice is kept by VS Code for the user, whatever the folder, like the last scan depth. An export that could not offer an entry, or could not hold it, leaves that choice as it was. On a project with many relations they can be larger than the source files: 156 KB of schema and 170 KB of interface for 60 classes of the synthetic project, with every relation type. Together they may take half of a Markdown file at most, so that source files always have room: an entry that does not fit starts unchecked even when the user wants it, and checking too much is a problem that the title tells.
    - When source files were unchecked, the two texts are asked again for the classes of the files that stay.
    - An export without a diagram (from the explorer, see below) has neither.
  - Each Markdown file describes the files that it holds, and only those: it can be given to a model without the others. The schema and the interface above are the exception.
  - A Markdown file is structured with tags, the way Anthropic recommends to give long documents to Claude: each document in its own tag, with its source. The tags are delimiters for a model, not XML for a parser: nothing is escaped. A Markdown file tells how to read it, not how to answer: the user asks for what they want in the question that comes with the attached files. After a first line that marks an export (`<!-- classScanner source bundle -->`), a `<source_export>` tag holds, in this order:

    | Tag | Content |
    |---|---|
    | `<description>` | What the file is: the number of source files that it holds with their total size, their number of lines and an estimate in tokens, the project, the date; and its place when the export has several Markdown files ("part 2 of an export in 3 parts") |
    | `<reading_instructions>` | What the tags mean |
    | `<file_tree>` | The tree of the files that it holds, each with its size and its number of lines |
    | `<classes>` | The classes that these files declare, one per line, each with the file and the line of its declaration, and the files that define its methods when the same Markdown file holds them. Left out when there is none |
    | `<class_schema>`, `<class_interface>` | In the first Markdown file of an export made from a diagram: the schema of the classes of the whole export, and their interface with the rest of the code (see above). Each is left out when the user unchecked it |
    | `<documents>` | One `<document>` per source file |

  - A `<document>` holds `<source>`, the absolute path of the file; `<patch_path>`, its path for git patches; `<size>`, in bytes and lines; `<encoding>`, with its line endings; and `<document_content>`, its content.
  - The content of a file is complete and unchanged, so that the file can be written back from the export, identical to the byte, and so that the lines of a patch match the file. It goes from the line after the opening tag to the line before the closing tag, with its `<`, `>` and `&` as they are, not as XML entities. When the file itself contains the closing tag, the tag gets a number at its end (`<document_content_2>`). A file that is not valid UTF-8 is written as ISO-8859-1, where each byte is the character with the same number, and `<encoding>` says so. When a file does not end with a line break, a `<note>` says that the one before the closing tag was added. A unit test writes the files back from the export, following only what the reading instructions tell, and compares the bytes.
  - Paths are absolute and written with `/` on every system, Windows included, where the letter of the drive is in upper case (`C:/work/project/inc/core/engine.h`): the first line of the tree, which is the root folder of the files, the sources of the documents and the files of the classes. The path for patches of a file is relative to the root of the git repository that contains the root folder, which may be a parent of it (`project/inc/core/engine.h`). The reading instructions name that repository, its branch and its commit. Without git or outside a repository, the paths for patches are relative to the root folder, and the instructions say so. A patch that names its files by these paths is applied from the root of the repository with `git apply --recount --ignore-whitespace`: git then finds each change by its unchanged lines, so the line numbers that a model writes may be wrong, and a patch with plain line endings applies to a file with Windows line endings. A unit test applies such a patch in a real repository.
  - The files that go together follow each other, the headers first, and stay in the same Markdown file when it can hold them: a file and its companions (see the archive above), and the file that declares a class with the files that define its methods. A model reads a class better with its declaration next to its code, and a change usually touches both. The groups are in the order of the paths.
  - A file that fits in a Markdown file, with what that Markdown file says around it, is never cut. A larger file is cut into pieces, in Markdown files that follow each other: the pieces put end to end give the file. A piece ends at the end of a line, unless a single line is longer than a Markdown file. The tree and a `<piece>` tag of the document give the number of the piece and its lines in the file, and its Markdown file lists the classes declared in these lines.
  - The list of the exported files, without those that were unchecked, is saved in the personal directory of the user (§6), under the path of the first Markdown file: exporting to the same folder again replaces its list. "Generate Markdown files from a saved list of files", in the "Export Diagram" command, shows the saved lists of the scanned folder by the name of their folder, the most recent first, and exports the chosen one again, with the files as they are now. It needs no selection. It shows the same preview, and the folder of the previous export is proposed. The files that do not exist any more are left out, and the message names them. The classes of the index are those of the last scan.
  - When an export has fewer Markdown files than the previous export in the same folder, the files left by that one are deleted, so that old code is not given to the model with the new one. Only the files that follow the new ones without a gap in the numbers and that start with the marker of an export (`<!-- classScanner source bundle -->`) are deleted.
- **The same Markdown files from the explorer of VS Code**, without a diagram: "Generate Markdown Files for an LLM", in the right-click menu of every file and folder. It applies to everything that is selected in the explorer: one file, several files, one folder, several folders, or files and folders together.
  - A selected file is exported as it is, whatever its extension. A selected folder gives the files that a scan of it would read, at any depth: those with the analyzed extensions, without the excluded paths (§7). A file that is selected twice, by itself and through its folder, is exported once.
  - The root folder of the export is the deepest folder that contains everything that is selected: a single folder is the root of its own export. Files of two drives have none, and cannot be exported together.
  - The C++ files are parsed first, as a scan does, to list their classes and to keep a header with the files that define its methods. When the parsing fails, the export lists no class.
  - The preview, the folder, the names and the content of the Markdown files are those described above, without the schema and the interface of the classes, which need a diagram. The description of each Markdown file says that its files were chosen in the explorer, and calls them source files, not C++ source files. No list of files is saved: the Markdown files themselves tell what they hold (see below).
- **Generating an export again, in place**: after a patch was applied, it brings a context up to date in one click: nothing is asked, and the Markdown files are written again where they are, with their source files as they are now. Two commands do it:
  - "Regenerate Markdown Files for an LLM", in the right-click menu of the explorer, on a folder or on a Markdown file;
  - "Regenerate All Markdown Files for an LLM", in the command palette, for every export found in the folders of the workspace. It has no default keyboard shortcut: the user gives it one in the keyboard shortcuts of VS Code.
  - On a folder, every export that the folder holds is generated again, and those of its subfolders at any depth: with one folder per context, the folder above them brings them all up to date. On a Markdown file, the export that it is a part of, whichever part it is, and no other. Several folders and files can be selected, and an export that is reached twice is generated once. Only the files that start with the marker of an export are looked at, by their first bytes; `engine-2.md` is a part of `engine.md` when that file is an export too. The folders `node_modules` and `.git` are not entered.
  - A notification shows the export in progress and can stop the work: the exports already written stay written.
  - An export is known from its Markdown files alone: the first line of its tree of files is its root folder, its documents name its source files, its description tells whether they were chosen in a diagram or in the explorer, and its first Markdown file shows whether it had the schema and the interface of its classes, and what they were written from (see below). A unit test reads them back from generated files. No file is added to an export this way; the source files that do not exist any more are left out, and the message names them.
  - The schema and the interface that an export had are written again as its diagram wrote them, whether that diagram is open or not, and whatever its options are by then. For this, the first Markdown file of an export that has them records what they were written from, as JSON in a comment on its second line (`<!-- classScanner class context: {…} -->`): the folder and the depth of the scan of the diagram, the members and the locations that the schema lists, and its relation types.
    - When the diagram of these files is open (its root folder is the one of the export), it writes the two texts, with the recorded options and not its current ones. The calls that the C++ language extension confirmed in that diagram (§3.3) are in the interface, as in the first export.
    - Without it, the recorded folder is scanned again by the extension host, at the recorded depth and with the current settings of a scan, as when a diagram scans again; the two texts are written from the graph of that scan, by the code that the diagram uses. Exports made from the same diagram share one scan. An integration test generates an export again this way and compares it, byte for byte, with what the open diagram wrote.
    - The two texts are left out, and the message says so, when the folder cannot be scanned, when the files of the export are no longer relative to the root of that scan, or when the texts no longer fit in the first Markdown file. An export made before its scan was recorded (versions 0.1.19 and 0.1.20) needs its diagram to be open, and gets the schema with the current options of that diagram; it records them from then on.
    - The classes that the Markdown files list are those of the diagram or of that scan; for an export without schema and interface, and without an open diagram, they are read from the files, as for an export from the explorer.
  - The maximum size of a Markdown file is the current one, and the Markdown files left by a longer export are deleted, as above. The message gives the size of the export, compared with the budget of tokens; with several exports it gives their number, and the output channel has one line per export.
- **Estimates in tokens**: a language model counts in tokens, and only its own tokenizer gives the real count. The extension divides the number of characters by a ratio measured once, with the `o200k_base` tokenizer, on the C++ of this repository: 4 characters per token for source files and for the Markdown files that hold them (4.05 for the fixtures written by hand, 3.70 for the 2000 files of the synthetic project, 4.54 for large headers of libraries), and 3.3 for the schema and the interface, which are dense lists of qualified names (3.27 to 3.30 for the schema of 60 classes, 3.54 for their interface). Another tokenizer gives other counts, so every number is shown as "about N tokens".

### 4.8 Interface of a selection

The "Interface" button of the selection bar opens a panel that tells how the selected classes are interfaced with the rest of the code: everything that crosses the border of the selection, in two lists.

| List | Content |
|---|---|
| Used by | The classes of the selection that the rest of the code uses, each with the uses of it by classes outside the selection |
| Uses | The classes outside the selection that the selection uses, each with the uses of it by classes of the selection |

- A use is one declaration of a relation (§3) or one method call (§3.1). Its line shows its kind (`Composition`, `Dependency`, `Call of add()`...), the class and the member that uses (`Renderer::render`), and the file and line. A click opens that line in the editor (§4.6).
- A relation is a use of its target class by its source class. `friend` is the exception: the class that declares a friend opens itself to it, so the friend is the one that uses.
- Relations and calls between two classes of the selection are its inside: they are not listed. The classes of the selection that nothing outside uses are named at the end of the "Used by" list.
- Every relation type is listed, whether it is displayed or not, and every class counts, whether a filter hides it or not: a dependency does not disappear because its arrows are turned off. Forward-declared classes count too: they are the code outside the scanned folder.
- Each list is grouped by the class that is used, sorted by name, with its number of uses. A class can be folded; the classes start folded when the list has more than 8 of them. A class shows at most 100 uses in the panel. A button next to each class moves the view to it.
- The header of each list gives its totals: how many classes of the selection are used and by how many outside classes, or how many outside classes the selection uses.
- Free functions use classes too (§3.2). A selection is made of classes, so a free function is placed by its file: it is inside the selection when it is written in a file of a selected class, the file that declares the class or one that defines its methods; a helper function next to the methods of a class is part of that class's code. Its uses are listed like the others, under its name followed by `()` (`app::run()`), and counted apart in the totals ("used by 3 classes and 1 free function"). A class that only free functions of other files use is used from outside.
- "Copy" writes both lists as text to the clipboard, complete, one line per use with its file and line, to paste into a document or a prompt.
- While the panel is open, the arrows of the selection are drawn differently: those that come in from the rest of the code in one color (the green of the theme charts), those that go out to it in another (orange), and the arrows between two selected classes are dimmed like the rest of the diagram. Only the relation types that are turned on have arrows. "Fit" leaves the panel free when the view is wide enough.
- "Check calls with the C++ extension", at the bottom of the panel, asks the C++ language extension of VS Code for the calls of the methods of the selected classes (§3.3). The calls it found are marked with a check in both lists, and with `confirmed` in the copied text. The panel then says how many methods were checked, how many have no code in the project, and for how many of the selected classes the calls were asked.
- The panel follows the selection and is hidden while nothing is selected. The note at its bottom recalls that calls are found without a compiler.

### 4.9 Analysis

The "Analysis" button of the top bar opens a panel, at the place of the panel of the interface of a selection, that answers questions about who uses whom. It has four lists.

A class uses another one when it derives from it, holds it in an attribute (composition, aggregation), names it in a method (dependency) or calls one of its methods (§3.1). As in the interface of a selection, every such relation counts, displayed or not, and every class, hidden by a filter or not. Includes, friends and nested classes are left out: an include is a relation between files that the other kinds already tell class by class; a nested class and its outer class always know each other, and a friend declaration is a permission, so both would report cycles that say nothing about the design.

| List | Content |
|---|---|
| Cycles | The sets of classes where each one uses, directly or through others, every other one: none of them can be understood, tested or reused without the rest. Then the same between the groups of the current grouping (namespaces, folders or files), counting only uses between two groups |
| Path | For two selected classes, the shortest chain of uses from the first to the second, and from the second to the first, or that one does not reach the other |
| Usage | The 30 classes that the most other classes use, with that number, and the classes that no class and no free function use |
| Changes | The classes whose lines changed since a git reference |

- A cycle is listed once, the largest first, with the number and the names of its members. Unfolded, it shows a short circle of uses among them as an example, one row per link. A button selects its members and shows them in the diagram.
- A row of a link (`Scene → Layer`) shows the first use that creates it and the number of other uses; a click opens its line in the editor. A row of a class selects the class and moves the view to it.
- The path stays listed while its classes are selected, so that the button that selects them does not empty the list.
- The ranking only has the classes of the scanned files, not the classes that are only forward-declared. A class listed as not used may be used from code outside the scanned folder, or in a way that the scan does not see (a global variable, a macro).
- Lists are cut: 50 cycles of each kind, 100 classes.
- The lists are computed when the panel opens, and again when the graph or the grouping changes: 38 ms on the synthetic project (1500 classes, 13,800 links, one cycle of 1466 classes).

Changes since a git reference:

- "Compare with…" asks, in a list of VS Code, for the reference: "Uncommitted changes" (since the last commit) or a local or remote branch of the repository, the usual base branches first (`main`, `master`, `develop`).
- For a branch, the sources are compared, as they are on disk, committed or not, with the commit where the current work left that branch (the merge base): what a review of the work would show. Files that git does not track yet are new as a whole. Deleted files have no class any more.
- The extension host runs `git` in the root folder of the graph (`merge-base`, `diff -U0`, `ls-files --others`) and sends the changed lines of the files of the diagram. The webview intersects them with the definitions described in §4.6. For a deletion, the gap between the surviving lines must fall inside the definition. Edits outside definitions have no owning class.
- "Select all" selects the changed classes: their interface (§4.8) then tells what the change touches.
- The list is asked again after each scan, with the same reference. Without git, or outside a repository, the panel shows the message of the failure.

## 5. Architecture

```
Extension host (Node)                      Webview
┌──────────────────────────────┐           ┌────────────────────────────────┐
│ Commands, configuration      │           │ UI: toolbar, side panel,       │
│ Scanner: file discovery      │   graph   │     search (DOM, Preact)       │
│ worker_threads pool          │ ────────► │ Rendering: PixiJS v8           │
│   └ tree-sitter-cpp (WASM)   │           │ Layout worker: elkjs, d3-force │
│ Model: symbols, relations    │ ◄──────── │ Spatial index, LOD, culling    │
│ Layout persistence           │  actions  │ PNG / SVG export               │
└──────────────────────────────┘           └────────────────────────────────┘
```

Messages between the two sides:

| Direction | Message | Content |
|---|---|---|
| host → webview | `graph` | Complete graph, scan report, saved arrangement |
| host → webview | `scanProgress` | Scan progress |
| webview → host | `openSource` | File, line |
| webview → host | `saveState` | Arrangement, sent after 1 s without changes |
| webview → host | `rescan`, `startExport` | Rescan request; opens the export choices |
| host → webview | `exportRequest` | Format (`png`, `svg`, `schema`), scope, scale |
| webview → host | `exportResult` | Base64 PNG, SVG text or schema text |
| webview → host | `exportSources`, `copyToClipboard` | Classes whose sources to export, as Markdown files or as a `.zip` archive (§4.7); text to copy |
| webview → host | `saveIsolation`, `loadIsolation` | The classes of the isolation to save, the host asks for its name; request to choose a saved isolation (§4.6) |
| host → webview | `savedIsolation` | The saved isolation that the user chose |
| webview → host | `readMarkdownFiles` | URIs of the Markdown files dropped on the diagram; without them the host asks for files (§4.6) |
| host → webview | `markdownFiles` | The texts of these Markdown files, whose classes the webview isolates |
| host → webview | `classContextRequest` | Classes whose schema and interface to write, for the top of a Markdown export (§4.7); the options of the schema, when an export is generated again |
| webview → host | `classContextResult` | The two texts, and the options that the schema was written with |
| host → webview | `revealSource` | File and line whose class to show (§4.6) |
| webview → host | `requestChanges` | Git reference to compare with; without it the host asks the user (§4.9) |
| host → webview | `changes`, `changesFailed` | Changed lines of the files of the graph; or why git failed |
| webview → host | `requestPreciseCalls` | Classes whose calls to ask the C++ language extension for (§3.3) |
| host → webview | `preciseCalls`, `preciseCallsFailed` | The calls found, each with the other function as a file, lines and a name; or why nothing was found |

The complete list is in `src/shared/messages.ts`.

Data model sent to the webview:

```ts
interface Graph {
  root: string;                 // folder the file paths are relative to: the scanned folder,
                                // or the parent of the scanned folder and its paired folder (§2.2)
  nodes: ClassNode[];
  edges: Edge[];
  calls: MethodCall[];          // calls between classes (§3.1)
  functionUses: FunctionUse[];  // what free functions use of the classes (§3.2)
  files: string[];              // relative paths, referenced by index
}

interface ClassNode {
  id: string;                   // qualified name
  name: string;
  kind: 'class' | 'struct' | 'union' | 'enum';
  namespace: string;
  file: number; line: number;   // declaration
  sourceRanges?: { file: number; firstLine: number; lastLine: number }[];
  definitionFiles?: number[];   // other files that define its methods (.cpp)
  implementation?: { file: number; line: number };  // where "open the source file" goes (§4.6)
  templateParams?: string[];
  specializations?: string[];
  isAbstract: boolean;
  isExternal: boolean;          // declared but not defined in the scan
  attributes: Member[];
  methods: Member[];
  enumValues?: string[];
}

interface Member {
  name: string;
  signature: string;            // type, or parameters and return type
  visibility: 'public' | 'protected' | 'private';
  flags: number;                // static, virtual, pure, const
  file: number; line: number;   // the declaration, in the body of the class
  definition?: SourceLocation;  // a method defined outside its class: where its code is (§4.6)
}

interface Edge {
  from: string; to: string;
  kind: 'inherit' | 'compose' | 'aggregate' | 'depend' | 'include' | 'friend' | 'nest';
  declarations: RelationDeclaration[];           // every line that declares the relation, never empty (§3);
                                                 // a click on the arrow opens the first one (§4.6)
  access?: 'public' | 'protected' | 'private';   // inheritance
  multiplicity?: '1' | '*';                      // composition, aggregation
}

interface RelationDeclaration {
  file: number; line: number;
  member?: string;              // attribute or method of the source class that creates the relation
}

interface MethodCall {
  from: string; fromMethod: string;   // the class and the method that make the call
  to: string; method: string;         // the class of the object, and the called method
  file: number; line: number;
}

interface FunctionUse {
  functionName: string;         // qualified name of the free function
  to: string;                   // the class that is used
  kind: 'depend' | 'call';
  method?: string;              // for a call: the called method
  file: number; line: number;
}
```

## 6. Persistence

- Each user has one JSON file per scanned folder in `~/.classscanner/<folder-name>-<short hash of the absolute path>.json`, both inside and outside a workspace.
- Content: scan parameters (folder, depth), active layout and grouping criterion, positions per layout (indexed by qualified name), pinned display modes, collapsed groups, active relations, filters, the two zoom switches, what a double-click opens, the direction of the neighbors, camera, and the isolation in progress: its class, its depth, the classes added and removed by hand, and its arrangement when it has one (§4.4).
- After a rescan: known classes get their position back; new ones are placed near their group; entries of classes that disappeared are removed.
- "Recompute layout" (§4.4) discards the manual positions of the current layout.
- A diagram that was closed with a class isolated opens isolated, as it was, and a rescan keeps the isolation. When the isolated class disappeared from the sources, the whole diagram is shown, and the view is fitted to it if the isolation had an arrangement; added and removed classes that disappeared are dropped. When the scan changed the classes that an arranged isolation shows, they are laid out again (§4.4). The steps of "undo" are not saved.
- The lists of files of the Markdown exports of sources (§4.7) are in a second file beside it, `<folder-name>-<short hash>.exports.json`: for each export, the path of its first Markdown file, its date, the root folder of the files and their relative paths.
- The isolations saved by hand (§4.6) are in a third file, `<folder-name>-<short hash>.isolations.json`: the last 10, the most recent first, each with its name, its date, its classes, the classes removed by hand, and its arrangement when it has one, with the layout and the grouping of that arrangement. The isolation in progress keeps the name of the saved isolation that it was loaded from.
- If the personal file is missing, read the previous arrangement from the workspace's `.classscanner/` directory or, for a folder outside a workspace, from the extension's global storage. All saves go to the personal directory.

## 7. Configuration

| Setting | Default | Purpose |
|---|---|---|
| `classScanner.maxDepth` | `-1` | Depth suggested on the first scan |
| `classScanner.extensions` | `[".cpp", ".hpp", ".h"]` | Analyzed extensions |
| `classScanner.exclude` | see §2.2 | Excluded globs |
| `classScanner.maxFileSizeKB` | `2048` | Maximum size of an analyzed file |
| `classScanner.ignoredMacros` | `[]` | Macros to neutralize before parsing |
| `classScanner.maxMembersInAutoMode` | `12` | Line cap of a card in `auto` mode |
| `classScanner.structuralRelations` | `["inherit", "compose"]` | Relations taken into account by the layout |
| `classScanner.rescanOnSave` | `true` | Scan again when a C++ file of an open diagram is saved |
| `classScanner.markdownMaxFileSizeKB` | `250` | Largest size of a Markdown file of an export of sources, in KB of 1000 bytes (§4.7) |
| `classScanner.markdownTokenBudget` | `0` | Number of tokens that the preview of a Markdown export compares its estimate with; 0 for none (§4.7) |

## 8. Performance targets

Reference machine: recent development laptop, integrated GPU. Reference project: 1500 classes, 2000 files, 10,000 edges.

The measurements were made on the synthetic project of the test suite (`npm run generate:synthetic`: 1500 classes, 2000 files, about 24,000 edges, which is denser than the reference project), with `npm run benchmark` and `npm run test:integration` in VS Code 1.130.0.

| Operation | Target | Measured |
|---|---|---|
| Complete scan | under 15 s | 0.9 to 1.7 s |
| Computing a layout | under 5 s, without blocking the interface | grouped 1.4 s, global hierarchy 0.4 s, organic 1.6 s |
| Complete scan on a slow disk | no target | simulated with `npm run benchmark -- --latency 10` (10 ms per file system call, 2000 files, 8 workers): 8.5 s, of which 0.2 s to list the files. It was 37 s, of which 21 s to list the files, when the size of each file was asked while listing and files were read with asynchronous calls |
| Display after layout | under 1 s | not measured on its own: 1.6 to 1.9 s from the start of the scan to the diagram on screen, scan and layout included |
| Pan and zoom | 60 frames/s | 57 to 60 frames/s at the three levels of detail, every relation type active; 60 frames/s with "Simplify cards" off |
| Toggling a relation type | under 100 ms | with the whole diagram in view and orthogonal edges: about 20 ms to turn off, about 35 ms to turn on with a batch to redraw |
| Search | result in under 50 ms | not measured (a linear scan of 1500 names) |
| Webview memory | under 500 MB | not measured |

## 9. Tests

- **Unit tests** (`npm test`, vitest): a corpus of C++ files covering each construct (multiple inheritance, templates, nested classes, export macros, `#if`...) in `test/fixtures/constructs`, a small multi-file project in `test/fixtures/project`, a project with paired `inc` and `src` trees in `test/fixtures/paired`, and tests of name resolution, relations, method calls, free functions, card geometry, layouts, the webview store, the interface of a selection, the analysis (cycles, paths, ranking, class of a line, reading of a git diff, and a real git repository created for the test), the calls found by the C++ language extension (how its answers become calls between classes), the schema, the source file collection, and the Markdown export of sources (every file written back from the export and compared byte for byte, the split into several Markdown files, the saved lists of files).
- **Integration tests** (`npm run test:integration`): run the extension in VS Code 1.130.0 (or another version with `--vscode-version`), scan the fixture project, check that the webview reports the diagram on screen without error, check the saved arrangement, and export PNG, SVG, schema, `.zip` and Markdown files to `out/integration/`. They also scan one half of a pair of folders, and check that files opened from the diagram go to a single editor column, on the right of the diagram or on its left, and that opening a file twice shows a single editor. On the synthetic project they also measure frame times and relation toggle times.
- **Benchmark** (`npm run benchmark`): scan and layout times on the synthetic project.
- **Calls found by the C++ language extension** (§3.3): the integration tests ask for the calls of the `test/fixtures/precise` project, whose calls are on what a lambda returns. By default no other extension is loaded and a stand-in answers as Microsoft C/C++ does. `node scripts/runIntegrationTests.mjs --extensions-dir <folder>` loads the extensions of a folder instead: with a copy of the Microsoft C/C++ extension in it, the same test checks what the real one answers.
- **Preview** (`npm run preview`): renders the webview in a headless browser, outside of VS Code, and saves a screenshot. Scenarios play user actions first (Ctrl+drag selection, wheel zoom, right-click, click, double-click, Shift+double-click and Alt+double-click on a card, hovering and clicking an arrow, dragging a card, Ctrl+Z, typing in the search box, opening the interface of a selection and the analysis panel, showing the class of a line), which shows that these interactions work; the script prints the files that the scenario asked the editor to open.
- Not automated: assertions on mouse interactions, and validation on a real, large open-source project.

## 10. Milestones

All six milestones are implemented.

1. **Scan and model**: file discovery, tree-sitter extraction, relation resolution, scan report, extractor tests.
2. **Minimal diagram**: webview, PixiJS rendering of cards and inheritance edges, grouped layout, pan and zoom.
3. **Semantic zoom and relations**: three levels of detail, pinning, seven relation toggles, edge merging per group.
4. **Navigation**: go to source, search, filters, neighborhood focus, isolation.
5. **Arrangement**: manual moves, persistence, hierarchy and organic layouts, collapsible groups.
6. **Finishing**: minimap, PNG and SVG export, themes, measuring and meeting the performance targets, `.vsix` packaging.

Added after the first version: rectangle selection with Ctrl+drag, schema for language models, sources as a `.zip` archive, paired header and source folders.

## 11. Points that were to be validated with a prototype

- **Card footprint** (§4.3): implemented as specified (capped full footprint in `auto` mode). It keeps the arrangement stable while zooming. Whether the diagram feels too spread out on a real project is still to be judged by eye; the alternative is a compact footprint with full cards drawn as overlays.
- **elkjs at 1500 nodes**: measured, see §8. The grouped layout uses the planned fallback from the start (one layout per group, then packing with ELK's `rectpacking`). The layered algorithm does not scale with dense composition, hence the inheritance-only rule of §4.4.
- **Export macros**: the automatic removal works on the fixture corpus. The rate of missed classes on a real project without any `ignoredMacros` configuration has not been measured.

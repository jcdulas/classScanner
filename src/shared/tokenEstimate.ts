// Estimates the size of a text in tokens, for a language model (spec §4.7).
//
// A model counts in tokens, and only its own tokenizer gives the real count. The extension has
// none: it divides the number of characters by a ratio that was measured once, on the C++ of
// this repository, with the `o200k_base` tokenizer of the `tiktoken` library:
//
//   | Text                                              | Characters per token |
//   |---------------------------------------------------|----------------------|
//   | C++ written by hand (test/fixtures)               | 4.05                 |
//   | C++ of the synthetic project (2000 files, 1.8 MB) | 3.70                 |
//   | Large C and C++ headers of libraries (400 KB)     | 4.54                 |
//   | Schema for a language model, 60 classes           | 3.27 to 3.30         |
//   | Interface of a selection, as text, 60 classes     | 3.54                 |
//
// Source files have comments and indentation, which take many characters for few tokens. The
// schema and the interface are dense lists of qualified names and symbols, which take more
// tokens. Another tokenizer gives other counts: the result is shown as "about N tokens".

/** For source files, and for the Markdown files that hold them. */
const CHARACTERS_PER_SOURCE_TOKEN = 4;

/** For the texts that describe classes: the schema and the interface of a selection. */
const CHARACTERS_PER_SCHEMA_TOKEN = 3.3;

/** A rough number of tokens for source code of this number of characters. */
export function estimateSourceTokens(characterCount: number): number {
  return Math.round(characterCount / CHARACTERS_PER_SOURCE_TOKEN);
}

/** A rough number of tokens for a schema or an interface of this number of characters. */
export function estimateSchemaTokens(characterCount: number): number {
  return Math.round(characterCount / CHARACTERS_PER_SCHEMA_TOKEN);
}

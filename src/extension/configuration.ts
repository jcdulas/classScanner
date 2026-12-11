// Reads the `classScanner.*` settings declared in package.json (spec §7).

import * as vscode from 'vscode';
import { ALL_RELATION_KINDS, RelationKind } from '../shared/graphModel';

export interface ExtensionSettings {
  maxDepth: number;
  extensions: string[];
  exclude: string[];
  maxFileSizeKB: number;
  ignoredMacros: string[];
  maxMembersInAutoMode: number;
  structuralRelations: RelationKind[];
  rescanOnSave: boolean;
  /** Largest size of a Markdown file of an export of sources, in KB of 1000 bytes (spec §4.7). */
  markdownMaxFileSizeKB: number;
  /** Number of tokens that a Markdown export should not exceed; 0 for no budget. */
  markdownTokenBudget: number;
}

/** A Markdown file smaller than this could not hold what it says about its files and a useful piece of a file. */
const MINIMUM_MARKDOWN_FILE_SIZE_KB = 20;

export function readSettings(): ExtensionSettings {
  const configuration = vscode.workspace.getConfiguration('classScanner');
  const structuralRelations = configuration
    .get<string[]>('structuralRelations', ['inherit', 'compose'])
    .filter((kind): kind is RelationKind => (ALL_RELATION_KINDS as string[]).includes(kind));
  return {
    maxDepth: configuration.get<number>('maxDepth', -1),
    extensions: configuration.get<string[]>('extensions', ['.cpp', '.hpp', '.h']),
    exclude: configuration.get<string[]>('exclude', []),
    maxFileSizeKB: configuration.get<number>('maxFileSizeKB', 2048),
    ignoredMacros: configuration.get<string[]>('ignoredMacros', []),
    maxMembersInAutoMode: Math.max(1, configuration.get<number>('maxMembersInAutoMode', 12)),
    structuralRelations,
    rescanOnSave: configuration.get<boolean>('rescanOnSave', true),
    markdownMaxFileSizeKB: Math.max(MINIMUM_MARKDOWN_FILE_SIZE_KB, configuration.get<number>('markdownMaxFileSizeKB', 250)),
    markdownTokenBudget: Math.max(0, configuration.get<number>('markdownTokenBudget', 0)),
  };
}

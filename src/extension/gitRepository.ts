// Finds the git repository of a folder, for the exports that give paths to write git patches
// with (sourceBundle.ts, spec §4.7).

import { runGit } from './gitChanges';

export interface GitRepository {
  /** Absolute path of the root of the repository, as git writes it. */
  rootPath: string;
  /** The current branch, or undefined when no branch is checked out. */
  branch: string | undefined;
  /** Short hash of the current commit. */
  commit: string;
}

/** The repository that contains the folder. Undefined without git, outside a repository or before the first commit. */
export async function findGitRepository(folder: string): Promise<GitRepository | undefined> {
  try {
    const rootPath = (await runGit(folder, ['rev-parse', '--show-toplevel'])).trim();
    const commit = (await runGit(folder, ['rev-parse', '--short', 'HEAD'])).trim();
    // Without a branch (a commit or a tag was checked out), git answers `HEAD`.
    const branch = (await runGit(folder, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    return { rootPath, commit, branch: branch === 'HEAD' ? undefined : branch };
  } catch {
    return undefined;
  }
}

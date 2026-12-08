// The order of the files in a source bundle (sourceBundle.ts).
//
// A language model reads a class better when its declaration and its code are next to each
// other, and a change of a class usually touches both. So the files that go together form a
// group: a file and its companions (`inc/core/engine.h` and `src/core/engine.cpp`,
// companionFiles.ts), and the file that declares a class with the files that define its methods.

import { CompanionFinder } from '../model/companionFiles';

/** Two files that belong to the same group. */
export type FileLink = [string, string];

/**
 * The groups of the files, each with its headers first. The groups, and the files inside a
 * group, are ordered by path, folder by folder. `links` are pairs of files that go together,
 * beside the companions that are found by name.
 */
export function groupRelatedFiles(filePaths: string[], links: FileLink[]): string[][] {
  const exported = new Set(filePaths);
  const companions = new CompanionFinder(filePaths);
  const allLinks = links.filter(([first, second]) => exported.has(first) && exported.has(second));
  for (const file of filePaths) {
    for (const companion of companions.find(file)) {
      allLinks.push([file, companion]);
    }
  }

  // Every file starts as the leader of its own group. Each link then gives its two files the
  // leader that comes first, until nothing changes: all the files that links join, directly
  // or through other files, end with the same leader.
  const leaderOf = new Map<string, string>(filePaths.map((file) => [file, file]));
  let hasChanged = true;
  while (hasChanged) {
    hasChanged = false;
    for (const [first, second] of allLinks) {
      const firstLeader = leaderOf.get(first) ?? first;
      const secondLeader = leaderOf.get(second) ?? second;
      if (firstLeader !== secondLeader) {
        const leader = comparePaths(firstLeader, secondLeader) < 0 ? firstLeader : secondLeader;
        leaderOf.set(first, leader);
        leaderOf.set(second, leader);
        hasChanged = true;
      }
    }
  }

  const groupByLeader = new Map<string, string[]>();
  for (const file of [...filePaths].sort(comparePaths)) {
    const leader = leaderOf.get(file) ?? file;
    groupByLeader.set(leader, [...(groupByLeader.get(leader) ?? []), file]);
  }
  const leaders = Array.from(groupByLeader.keys()).sort(comparePaths);
  return leaders.map((leader) => headersFirst(groupByLeader.get(leader) ?? []));
}

/** The declarations are read before the code that implements them. `sort` keeps the order of the paths otherwise. */
function headersFirst(files: string[]): string[] {
  const isHeader = (file: string) => /[.](h|hh|hpp|hxx)$/i.test(file);
  return [...files].sort((first, second) => Number(isHeader(second)) - Number(isHeader(first)));
}

/**
 * Orders paths folder by folder, as a file tree shows them. A plain comparison of the paths
 * would not: `core-test/a.h` comes before `core/a.h` (`-` is before `/`), although the folder
 * `core` comes before `core-test`.
 */
export function comparePaths(first: string, second: string): number {
  const firstSegments = first.split('/');
  const secondSegments = second.split('/');
  const sharedLength = Math.min(firstSegments.length, secondSegments.length);
  for (let index = 0; index < sharedLength; index++) {
    if (firstSegments[index] !== secondSegments[index]) {
      return firstSegments[index] < secondSegments[index] ? -1 : 1;
    }
  }
  return firstSegments.length - secondSegments.length;
}

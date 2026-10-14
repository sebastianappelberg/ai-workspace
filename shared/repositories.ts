import type { GitHubRepository } from "./types.ts";

/**
 * Repositories matching a search, best first: repository name, then owner or
 * other name matches, then descriptions. Ties keep the most recent push first.
 * A pasted GitHub URL searches for its owner/name.
 */
export function matchRepositories(
  repositories: GitHubRepository[],
  query: string,
): GitHubRepository[] {
  const terms = query
    .trim()
    .toLowerCase()
    .replace(/^https:\/\/github\.com\//, "")
    .replace(/\.git$/, "")
    .split(/\s+/)
    .filter(Boolean);
  if (!terms.length) return repositories;
  const rank = (r: GitHubRepository) => {
    const name = r.name.toLowerCase(),
      short = name.split("/")[1],
      description = (r.description || "").toLowerCase();
    let worst = 0;
    for (const t of terms) {
      const score = short.startsWith(t)
        ? 0
        : name.startsWith(t) || name.includes(t)
          ? 1
          : description.includes(t)
            ? 2
            : 3;
      worst = Math.max(worst, score);
    }
    return worst;
  };
  return repositories
    .map((r, i) => ({ r, i, score: rank(r) }))
    .filter((x) => x.score < 3)
    .sort((a, b) => a.score - b.score || a.i - b.i)
    .map((x) => x.r);
}

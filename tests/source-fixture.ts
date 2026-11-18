// A session's source in tests: the project's repository, reached with a
// fixed token (or none), as the worker reaches it with the application's.
import {
  fixedAccess,
  sessionSource,
  type SourceTransport,
} from "../server/sources.ts";
import type { Runtime } from "../server/runtime.ts";
import type { Project } from "../shared/types.ts";

export const sourceFor = (
  runtime: Runtime,
  project: Pick<Project, "id" | "repositories">,
  sourceId: string | undefined = "repo",
  token?: string,
): SourceTransport | undefined =>
  sessionSource(runtime, project, sourceId, fixedAccess(token));

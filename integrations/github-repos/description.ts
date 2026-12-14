// GitHub: a project's repository, reached with the credential of the
// projects' sources, so there's nothing to set up. Its tags and releases can
// be read, and with the owner's passkey a tag or a release created: never
// one moved, changed or deleted.
import type { IntegrationDescription } from "../../contract/integration.ts";

/**
 * A tag or branch name as Git allows one (git check-ref-format): no
 * control characters, spaces or `~^:?*[\`, no `..`, `@{` or `//`, no part
 * starting with a dot or ending in `.lock`, and not starting with a dash
 * or ending in a slash or dot.
 */
export const refName =
  /^(?!-)(?!@$)(?!\/)(?!\.)(?!.*(?:\.\.|@\{|\/\/|\/\.|\.lock\/|\.lock$|\/$|\.$))[^\x00-\x20\x7f~^:?*\x5b\\]{1,200}$/u;
/** A commit, by its full or abbreviated SHA. */
export const commitSha = /^[0-9a-fA-F]{7,40}$/u;
/** The longest release notes, well within GitHub's own limit. */
export const releaseNotesMost = 20000;
const limit = (most: number) => ({
  name: "limit",
  title: "How many",
  kind: "integer" as const,
  required: false,
  minimum: 1,
  maximum: most,
});
const tag = {
  name: "tag",
  title: "Tag",
  kind: "string" as const,
  required: true,
  maxLength: 200,
  pattern: refName.source,
};

export const description: IntegrationDescription = {
  id: "github-repos",
  name: "GitHub",
  summary:
    "Read a project's repository's tags and releases, and create a tag or a release with your approval.",
  auth: { type: "source", header: "Authorization", scheme: "Bearer" },
  profiles: { platform: ["resources"], actions: ["read", "apply"] },
  resources: [
    {
      type: "repository",
      name: "Repository",
      link: "https://github.com/{account}/{name}",
    },
  ],
  operations: [
    {
      id: "tags",
      title: "Tags",
      description: "The repository's tags, newest first: each name and commit.",
      kind: "read",
      fields: [limit(200)],
    },
    {
      id: "releases",
      title: "Releases",
      description:
        "The repository's releases, newest first: tag, name, whether draft or prerelease, when published and its page.",
      kind: "read",
      fields: [limit(100)],
    },
    {
      id: "create_tag",
      title: "Create tag",
      description:
        "Pushes a tag to a commit already on GitHub, annotated when there's a message. It never moves or deletes a tag, and it may start the repository's workflows, such as publishing a release.",
      kind: "write",
      group: "Releases",
      reversible: false,
      destructive: false,
      external: true,
      fields: [
        tag,
        {
          name: "commit",
          title: "Commit",
          description: "The commit's SHA, full or abbreviated.",
          kind: "string",
          required: true,
          maxLength: 40,
          pattern: commitSha.source,
        },
        {
          name: "message",
          title: "Message",
          description: "Makes it an annotated tag with this message.",
          kind: "string",
          required: false,
          maxLength: 5000,
        },
      ],
    },
    {
      id: "create_release",
      title: "Create release",
      description:
        "Publishes a release, or saves a draft, for a tag already on GitHub, at the tag's commit; create the tag first with Create tag. It doesn't change an existing release, and publishing may start the repository's workflows. GitHub publishes at the tag itself, so if someone moves or deletes the tag at the moment it's published, the release follows the moved tag, or GitHub makes the tag again at the commit read.",
      kind: "write",
      group: "Releases",
      reversible: false,
      destructive: false,
      external: true,
      fields: [
        tag,
        {
          name: "name",
          title: "Name",
          kind: "string",
          required: false,
          maxLength: 200,
        },
        {
          name: "notes",
          title: "Notes",
          description: "The release notes, in Markdown.",
          kind: "string",
          required: false,
          maxLength: releaseNotesMost,
        },
        {
          name: "generateNotes",
          title: "Generate notes",
          description: "Adds GitHub's generated notes, after any given.",
          kind: "boolean",
          required: false,
        },
        {
          name: "draft",
          title: "Draft",
          description: "Saves it unpublished, for the owner to publish later.",
          kind: "boolean",
          required: false,
        },
        {
          name: "prerelease",
          title: "Prerelease",
          kind: "boolean",
          required: false,
        },
      ],
    },
  ],
  api: "https://api.github.com",
  hosts: ["api.github.com"],
  // Finding a project's repository and reading its tags and releases.
  builtIn: ["resources", "tags", "releases"],
};

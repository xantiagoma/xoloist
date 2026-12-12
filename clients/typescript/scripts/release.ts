#!/usr/bin/env bun
/**
 * Releases the TypeScript client: bumps package.json, prepends CHANGELOG.md, commits, tags
 * `clients/typescript/vX.Y.Z` and pushes. The tag push triggers
 * .github/workflows/release-typescript.yml, which publishes to npm (trusted publishing) and
 * creates the GitHub release. Nothing here opens a browser or asks a question.
 *
 *   bun run release                    # version from the conventional commits since the last tag
 *   bun run release -- -r 0.1.0        # explicit version
 *   bun run release -- --dry-run       # print the version and notes, change nothing
 *
 * It is changelogen, scoped to this client: only commits touching clients/typescript/ or spec/
 * count, and only `clients/typescript/v*` tags are considered. Version rules (ZeroVer, 0.x, like
 * the other xtandard packages; every release goes to npm `latest`): breaking or feat → minor,
 * anything else → patch.
 */
import {
  determineSemverChange,
  generateMarkDown,
  getGitDiff,
  loadChangelogConfig,
  parseCommits,
} from "changelogen";
import { $ } from "bun";

const PREFIX = "clients/typescript/v";
const PATHS = [".", "../../spec"];

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const rIndex = args.indexOf("-r");
const explicit = rIndex === -1 ? undefined : args[rIndex + 1];
const cwd = import.meta.dir + "/..";
$.cwd(cwd);

const fail = (message: string): never => {
  console.error(`release: ${message}`);
  process.exit(1);
};

if (!dryRun) {
  if ((await $`git status --porcelain`.text()).trim()) fail("working tree is not clean");
  if ((await $`git rev-parse --abbrev-ref HEAD`.text()).trim() !== "main") fail("not on main");
}

const last =
  (
    await $`git describe --tags --abbrev=0 --match ${PREFIX + "*"} 2>/dev/null`
      .nothrow()
      .quiet()
      .text()
  ).trim() || undefined;
const pkg = await Bun.file(`${cwd}/package.json`).json();
const current: string = pkg.version;

const config = await loadChangelogConfig(cwd, {
  from: last ?? "",
  to: "HEAD",
  output: "CHANGELOG.md",
  templates: {
    commitMessage: "chore(release): @xtandard/xoloist v{{newVersion}}",
    tagMessage: "@xtandard/xoloist v{{newVersion}}",
    tagBody: `${PREFIX}{{newVersion}}`,
    emptyChangelogContent: "",
  },
});

const touching = new Set(
  (await $`git log --format=%h ${last ? `${last}..HEAD` : "HEAD"} -- ${PATHS}`.text())
    .split("\n")
    .filter(Boolean),
);
const raw = (await getGitDiff(last, "HEAD", cwd)).filter((c) => touching.has(c.shortHash));
const commits = parseCommits(raw, config).filter(
  (c) => config.types[c.type] && !(c.type === "chore" && c.scope === "release"),
);
if (!commits.length && !explicit) fail(`no relevant commits since ${last ?? "the beginning"}`);

function next(version: string): string {
  if (explicit) return explicit.replace(/^v/, "");
  // A leftover prerelease (0.0.1-alpha.1) is released as its base version for a patch.
  const base = version.replace(/-.*/, "");
  const [major, minor, patch] = base.split(".").map(Number) as [number, number, number];
  const change = determineSemverChange(commits, config);
  const bumpMinor = change === "major" || change === "minor";
  if (base !== version && !bumpMinor) return base;
  if (major === 0) return bumpMinor ? `0.${minor + 1}.0` : `0.${minor}.${patch + 1}`;
  if (change === "major") return `${major + 1}.0.0`;
  return change === "minor" ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;
}

const version = next(current);
if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`invalid version ${version} (use plain x.y.z)`);
if (version === current) fail(`version is already ${current}`);
config.newVersion = version;
const notes = await generateMarkDown(commits, config);

console.log(
  `@xtandard/xoloist ${current} → ${version} (${commits.length} commits since ${last ?? "the beginning"})\n`,
);
console.log(notes);
if (dryRun) process.exit(0);

await $`bun run check && bun run test`;

pkg.version = version;
await Bun.write(`${cwd}/package.json`, JSON.stringify(pkg, null, 2) + "\n");
const changelog = Bun.file(`${cwd}/CHANGELOG.md`);
const previous = (await changelog.exists())
  ? (await changelog.text()).replace(/^# Changelog\s*/, "")
  : "";
await Bun.write(changelog, `# Changelog\n\n${notes.trim()}\n\n${previous}`.trimEnd() + "\n");
await $`bunx vp fmt CHANGELOG.md package.json`.nothrow().quiet();

const tag = `${PREFIX}${version}`;
await $`git add package.json CHANGELOG.md`;
await $`git commit -m ${`chore(release): @xtandard/xoloist v${version}`}`;
await $`git tag -a ${tag} -m ${`@xtandard/xoloist v${version}`}`;
await $`git push --follow-tags`;
console.log(`\nPushed ${tag}: .github/workflows/release-typescript.yml publishes it.`);

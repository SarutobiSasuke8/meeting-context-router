import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DRY_RUN_API_KEY, REQUIRED_ENV, loadRecordedFixture, main, recordedFathomFetch, runAlphaRun, validateAlphaEnv } from "./alpha-run.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot() {
  const root = await mkdtemp(resolve(tmpdir(), "mcr-alpha-run-"));
  roots.push(root);
  return root;
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text) } };
}

const validEnv = {
  FATHOM_API_KEY: "live-key-value-that-must-never-be-printed",
  MEETING_ROUTER_ALPHA_RECORDING_ID: "123456789",
  MEETING_ROUTER_ALPHA_CREATED_AFTER: "2026-10-20T00:00:00Z",
  MEETING_ROUTER_ALPHA_CREATED_BEFORE: "2026-10-21T00:00:00Z",
};

describe("alpha run environment validation", () => {
  it("names every missing variable and starts nothing", async () => {
    const network = vi.fn(() => { throw new Error("Network forbidden"); });
    vi.stubGlobal("fetch", network);
    const { out, err, io } = capture();
    expect(await main([], {}, io)).toBe(2);
    for (const name of REQUIRED_ENV) expect(err.join("")).toContain(`${name} is not set`);
    expect(err.join("")).toContain("pnpm alpha:run --dry-run");
    expect(out).toEqual([]);
    expect(network).not.toHaveBeenCalled();
  });

  it("rejects bad dates, an inverted window and a short key without echoing values", () => {
    const result = validateAlphaEnv({ ...validEnv, FATHOM_API_KEY: "short", MEETING_ROUTER_ALPHA_CREATED_AFTER: "20 Oct", MEETING_ROUTER_ALPHA_CREATED_BEFORE: "2026-10-19T00:00:00Z" });
    expect(result.ok).toBe(false);
    const problems = (result as { problems: string[] }).problems.join("\n");
    expect(problems).toContain("FATHOM_API_KEY looks too short");
    expect(problems).toContain("MEETING_ROUTER_ALPHA_CREATED_AFTER must be a UTC ISO date-time");
    expect(problems).not.toContain("short\n");
    const inverted = validateAlphaEnv({ ...validEnv, MEETING_ROUTER_ALPHA_CREATED_AFTER: "2026-10-22T00:00:00Z" });
    expect((inverted as { problems: string[] }).problems).toEqual(["MEETING_ROUTER_ALPHA_CREATED_AFTER must be earlier than MEETING_ROUTER_ALPHA_CREATED_BEFORE"]);
    expect(validateAlphaEnv(validEnv)).toMatchObject({ ok: true, settings: { mode: "live", recordingId: "123456789" } });
  });

  it("rejects unknown arguments", async () => {
    const { err, io } = capture();
    expect(await main(["--live"], validEnv, io)).toBe(2);
    expect(err.join("")).toContain("Usage: pnpm alpha:run [--dry-run]");
  });
});

describe("alpha run dry run (recorded Fathom API fixture)", () => {
  it("passes every automated alpha-exit criterion through the real sync route with no network", async () => {
    const root = await tempRoot();
    const network = vi.fn(() => { throw new Error("Network forbidden in the dry run"); });
    vi.stubGlobal("fetch", network);
    const { out, io } = capture();

    // A real key in the environment is ignored by the dry run.
    const code = await main(["--dry-run"], validEnv, io, { root, runId: "test" });
    const text = out.join("");
    expect(text).toContain("dry run: recorded Fathom fixture, no credentials, no network");
    for (const id of ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9"]) expect(text).toMatch(new RegExp(`\\[PASS\\] ${id} `));
    expect(text).toContain("[MANUAL] M1 ");
    expect(text).toContain("Result: PASS (9/9 automated criteria passed)");
    expect(text).toContain("Fathom requests 8, meetings returned across intake and replay 8");
    expect(text).not.toContain(validEnv.FATHOM_API_KEY);
    expect(text).not.toContain("Synthetic transcript marker");
    expect(code).toBe(0);
    expect(network).not.toHaveBeenCalled();

    // Assert the private router state as well as the exported files.
    const state = JSON.parse(await readFile(resolve(root, "data/quarantine/alpha-exit-state.json"), "utf8"));
    expect(state.meetings.map((m: { provenance: { sourceMeetingId: string } }) => m.provenance.sourceMeetingId)).toEqual(["900000001"]);
    expect(state.proposals).toHaveLength(2);
    expect(JSON.stringify(state)).not.toContain("900000002");
    const inbox = await readdir(resolve(root, "data/quarantine/obsidian-inbox"));
    const approved = await readdir(resolve(root, "data/quarantine/obsidian-approved"));
    expect(inbox).toHaveLength(1);
    expect(approved).toHaveLength(1);
    const note = await readFile(resolve(root, "data/quarantine/obsidian-approved", approved[0]!), "utf8");
    expect(note).toContain("Synthetic fixture: alpha prototype review");
    expect(note.match(/^## Summary$/gm)).toHaveLength(1);
    const preview = await readFile(resolve(root, "data/quarantine/obsidian-inbox", inbox[0]!), "utf8");
    const routerId = JSON.parse(note.match(/^router_proposal_id: (.+)$/m)![1]!);
    expect(preview).toContain(`proposal_id: ${JSON.stringify(routerId)}`);
    expect(preview).toContain(`router_proposal_id: ${JSON.stringify(routerId)}`);
    expect(preview).toContain("Fathom api intake");
    expect(preview).not.toContain("imported manually");

    expect(note).not.toContain("unrelated stand-up");
    expect(await readFile(resolve(root, "data/quarantine/alpha-run-test.report.txt"), "utf8")).toBe(text.split("Report saved:")[0]);
  });

  it("a separate command reports duplicate without adding reports or artifacts", async () => {
    const root = await tempRoot();
    const first = capture();
    expect(await main(["--dry-run"], {}, first.io, { root, runId: "cli-one" })).toBe(0);
    const before = await readdir(resolve(root, "data/quarantine"), { recursive: true });
    const second = capture();
    expect(await main(["--dry-run"], {}, second.io, { root, runId: "cli-two" })).toBe(0);
    expect(second.out.join("")).toContain("duplicate true");
    expect(second.out.join("")).not.toContain("Report saved:");
    expect(await readdir(resolve(root, "data/quarantine"), { recursive: true })).toEqual(before);
  });

  it("fails A4 when transcript text reaches the proposal", async () => {
    const root = await tempRoot();
    const fixture = await loadRecordedFixture();
    const target = fixture.pages[1]!.items[0]! as unknown as { default_summary: { markdown_formatted: string } };
    target.default_summary.markdown_formatted += "\n\nSynthetic transcript marker: this must not appear in the proposal or the note.";
    const report = await runAlphaRun(
      { mode: "dry-run", recordingId: fixture.recordingId, createdAfter: fixture.createdAfter, createdBefore: fixture.createdBefore, fathomApiKey: DRY_RUN_API_KEY },
      { root, runId: "leak", fetchImpl: recordedFathomFetch(fixture) },
    );
    expect(report.criteria.find((criterion) => criterion.id === "A4")).toMatchObject({ status: "fail" });
    expect(report.ok).toBe(false);
  });

  it("reports a missing recording as a stopped run with a clear reason", async () => {
    const root = await tempRoot();
    const fixture = await loadRecordedFixture();
    const report = await runAlphaRun(
      { mode: "dry-run", recordingId: "999", createdAfter: fixture.createdAfter, createdBefore: fixture.createdBefore, fathomApiKey: DRY_RUN_API_KEY },
      { root, runId: "missing" },
    );
    expect(report.ok).toBe(false);
    expect(report.failure).toContain("Recording 999 was not returned for the window");
    expect(await readdir(root)).toEqual([]);
    expect(report.criteria.find((criterion) => criterion.id === "A2")).toMatchObject({ status: "not-run" });
  });

  it("saves the diagnostic report when Fathom is unavailable", async () => {
    const root = await tempRoot();
    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
    const failed = capture();
    expect(await main([], validEnv, failed.io, { root, runId: "unavailable" })).toBe(1);
    const report = await readFile(resolve(root, "data/quarantine/alpha-run-unavailable.report.txt"), "utf8");
    expect(report).toContain("The Fathom API call failed");
    expect(report).not.toContain(validEnv.FATHOM_API_KEY);
  });

  it("leaves an existing quarantine untouched when its recording is outside a new lookup window", async () => {
    const root = await tempRoot();
    const fixture = await loadRecordedFixture();
    vi.stubGlobal("fetch", recordedFathomFetch(fixture));
    const env = {
      ...validEnv, FATHOM_API_KEY: DRY_RUN_API_KEY,
      MEETING_ROUTER_ALPHA_RECORDING_ID: fixture.recordingId,
      MEETING_ROUTER_ALPHA_CREATED_AFTER: fixture.createdAfter,
      MEETING_ROUTER_ALPHA_CREATED_BEFORE: fixture.createdBefore,
    };
    expect(await main([], env, capture().io, { root, runId: "found" })).toBe(0);
    const statePath = resolve(root, "data/quarantine/alpha-exit-state.json");
    const previousState = await stat(statePath, { bigint: true });
    const files = await readdir(root, { recursive: true });

    const outOfWindow = { ...env, MEETING_ROUTER_ALPHA_CREATED_BEFORE: "2026-10-16T09:00:00Z" };
    const stopped = capture();
    expect(await main([], outOfWindow, stopped.io, { root, runId: "outside" })).toBe(1);
    expect(stopped.out.join("")).toContain("was not returned for the window");
    expect(await readdir(root, { recursive: true })).toEqual(files);
    expect((await stat(statePath, { bigint: true })).mtimeNs).toBe(previousState.mtimeNs);
  });

  it("judges a repeat run on its own files, leaving earlier quarantine output untouched", async () => {
    const root = await tempRoot();
    const fixture = await loadRecordedFixture();
    const settings = { mode: "dry-run" as const, recordingId: fixture.recordingId, createdAfter: fixture.createdAfter, createdBefore: fixture.createdBefore, fathomApiKey: DRY_RUN_API_KEY };
    const first = await runAlphaRun(settings, { root, runId: "one" });
    expect(first.ok).toBe(true);
    const earlier = await readFile(first.result!.quarantineProposalPath, "utf8");
    // A separate invocation reuses router state and preserves reviewed files.
    const second = await runAlphaRun(settings, { root, runId: "two" });
    expect(second.ok).toBe(true);
    expect(second.result!.first.duplicate).toBe(true);
    expect(second.result!.first.proposalIds).toEqual(first.result!.first.proposalIds);
    expect(second.criteria.find((criterion) => criterion.id === "A7")!.detail).toContain("new inbox files 0, new approved notes 0");
    expect(await readdir(resolve(root, "data/quarantine/obsidian-inbox"))).toHaveLength(1);
    expect(await readFile(first.result!.quarantineProposalPath, "utf8")).toBe(earlier);
  });
});

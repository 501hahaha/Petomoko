import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { hubHash } from "../HubStore";
import { ProjectHubService } from "../ProjectHubService";
import { observeGit } from "../hubGit";

async function run(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "project-hub-safety-")); let checks = 0, aiCalls = 0;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=NUL", "-c", "user.name=Hub fixture", "-c", "user.email=hub@example.invalid", ...args], { cwd, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const repo = join(root, "repo"), plain = join(root, "plain"), profile = join(root, "profile");
  try {
    mkdirSync(join(repo, "src"), { recursive: true }); mkdirSync(join(repo, "graphify-out")); mkdirSync(plain);
    writeFileSync(join(repo, "src", "counter.ts"), "export function count(){return 1;}\n");
    writeFileSync(join(repo, "graphify-out", "graph.json"), JSON.stringify({ nodes: [{ id: "count", label: "count", source_file: "src/counter.ts", community: 1, community_name: "Counter" }], links: [] }));
    writeFileSync(join(repo, "graphify-out", "GRAPH_REPORT.md"), "# Counter source inventory\n");
    git(repo, "init", "-b", "main"); git(repo, "add", "."); git(repo, "commit", "-m", "initial");
    const service = new ProjectHubService({ userDataPath: profile, analyzer: async input => { aiCalls++; const text = input.sources.map(s => s.text).join("\n"); assert(!text.includes("/usr/local/private-fixture") && !text.includes("/srv/private-fixture") && !text.includes("fixture-sensitive-json-value")); assert(text.includes("src/home/store.ts")); return { implementation: "PARTIAL", reason: "当前源码支持部分实现，尚无运行验收。", sourceHash: input.sourceHash, evidenceRefs: input.sources.map(({ ref, sha256 }) => ({ ref, sha256 })) }; } });
    const legacyRepo = join(root, "legacy-repo"), legacyProfile = join(root, "legacy-profile");
    mkdirSync(join(legacyRepo, "src"), { recursive: true }); mkdirSync(join(legacyRepo, "graphify-out"));
    writeFileSync(join(legacyRepo, "src", "counter.ts"), "export function count(){return 1;}\n");
    writeFileSync(join(legacyRepo, "src", "untouched.ts"), "export const stable = true;\n");
    writeFileSync(join(legacyRepo, "graphify-out", "graph.json"), JSON.stringify({ nodes: [{ id: "count", label: "count", source_file: "src/counter.ts", community: 1, community_name: "Counter" }], links: [] }));
    writeFileSync(join(legacyRepo, "graphify-out", "GRAPH_REPORT.md"), "# Counter source inventory\n");
    git(legacyRepo, "init", "-b", "main"); git(legacyRepo, "add", "."); git(legacyRepo, "commit", "-m", "legacy source fixture");
    const legacyService = new ProjectHubService({ userDataPath: legacyProfile });
    let legacyState = await legacyService.addProject(legacyRepo).then(result => result.state);
    legacyState = await legacyService.refreshAnalysis(legacyState.project.projectId);
    await legacyService.store.transaction((draft) => {
      const stored = draft.projects.find((project) => project.projectId === legacyState.project.projectId)!;
      const snapshot = stored.snapshots[stored.candidateVersion! - 1];
      snapshot.model.features[0].sourceRefs.push({ ref: "src/untouched.ts", kind: "source", freshness: "unknown" });
      snapshot.hash = hubHash(snapshot.model); stored.candidateHash = snapshot.hash;
      return { value: true, write: true };
    });
    legacyState = await legacyService.getState(legacyState.project.projectId);
    legacyState = (await legacyService.activateBaseline({ projectId: legacyState.project.projectId, expectedRevision: legacyState.project.revision, candidateHash: legacyState.project.candidateHash!, confirmed: true }))!;
    writeFileSync(join(legacyRepo, "src", "counter.ts"), "export function count(){return 2;}\n");
    git(legacyRepo, "add", "src/counter.ts"); git(legacyRepo, "commit", "-m", "change mapped source");
    legacyState = await legacyService.refresh(legacyState.project.projectId);
    const legacySuggestion = legacyState.suggestions.find(item => item.status === "pending" && item.featureId)!;
    const legacyBinding = legacySuggestion.sourceBindings.find(binding => binding.ref === "src/untouched.ts");
    assert.equal(legacyBinding?.status, "unknown"); assert.equal(legacyBinding?.beforeHash, null); assert.equal(legacySuggestion.needsCheck, true);
    const legacyReload = await new ProjectHubService({ userDataPath: legacyProfile }).getState(legacyState.project.projectId);
    const persistedLegacy = legacyReload.suggestions.find(item => item.suggestionId === legacySuggestion.suggestionId)!;
    assert.equal(persistedLegacy.sourceBindings.find(binding => binding.ref === "src/untouched.ts")?.beforeHash, null); assert.equal(persistedLegacy.needsCheck, true);
    assert.equal(legacyReload.project.activeVersion, 1); assert.equal(legacyReload.data!.features[0].verification, "unknown"); checks++;
    writeFileSync(join(legacyRepo, "src", "details.ts"), "export const details = true;\n");
    writeFileSync(join(legacyRepo, "graphify-out", "graph.json"), JSON.stringify({ nodes: [
      { id: "count", label: "count", source_file: "src/counter.ts", community: 1, community_name: "Counter" },
      { id: "details", label: "details", source_file: "src/details.ts", community: 2, community_name: "Details" },
    ], links: [{ source: "details", target: "count" }] }));
    legacyState = await legacyService.refreshAnalysis(legacyState.project.projectId);
    assert.equal(legacyState.project.activeVersion, 1); assert.equal(legacyState.project.candidateVersion, 2); assert.equal(legacyState.project.candidatePending, true);
    const reviewedRevision = legacyState.project.revision, reviewedHash = legacyState.project.candidateHash!;
    writeFileSync(join(legacyRepo, "src", "counter.ts"), "export function count(){return 3;}\n");
    git(legacyRepo, "add", "src/counter.ts"); git(legacyRepo, "commit", "-m", "change during confirmation fixture");
    await assert.rejects(legacyService.activateBaseline({ projectId: legacyState.project.projectId, expectedRevision: reviewedRevision, candidateHash: reviewedHash, confirmed: true }), /项目已变化/);
    const afterRace = await new ProjectHubService({ userDataPath: legacyProfile }).getState(legacyState.project.projectId);
    assert.equal(afterRace.project.activeVersion, 1); assert.equal(afterRace.project.candidateVersion, 2); assert.equal(afterRace.project.candidatePending, true);
    assert.equal(afterRace.project.candidateHash, reviewedHash); assert.equal(afterRace.audit.filter(item => item.action === "baseline-activated").length, 1); assert.equal(afterRace.data!.features[0].verification, "unknown"); checks++;
    let a = (await service.addProject(repo)).state;
    const b = (await service.addProject(plain)).state, bFrozen = JSON.stringify(b);
    assert.equal(b.data, null); assert.equal(b.project.candidateHash, null); checks++;
    assert(!JSON.stringify(a).includes(root)); assert(!Object.hasOwn(a.project, "snapshots")); checks++;
    git(repo, "mv", "src/counter.ts", "src/renamed.ts"); a = await service.refresh(a.project.projectId);
    assert.equal(a.project.graphStatus, "stale"); checks++;
    git(repo, "reset", "--hard", "HEAD"); a = await service.refreshAnalysis(a.project.projectId);
    assert.equal(a.project.graphStatus, "available");
    git(repo, "rm", "src/counter.ts"); a = await service.refresh(a.project.projectId);
    assert.equal(a.project.graphStatus, "stale"); checks++;
    git(repo, "reset", "--hard", "HEAD"); a = await service.refreshAnalysis(a.project.projectId);
    assert.equal(await service.activateBaseline({ projectId: a.project.projectId, expectedRevision: a.project.revision, candidateHash: a.project.candidateHash!, confirmed: false }), null); checks++;
    a = (await service.activateBaseline({ projectId: a.project.projectId, expectedRevision: a.project.revision, candidateHash: a.project.candidateHash!, confirmed: true }))!;
    const originalVersion = a.project.activeVersion, originalHash = a.project.candidateHash;
    writeFileSync(join(repo, "src", "counter.ts"), 'export function count(){return 2;}\n// /usr/local/private-fixture /srv/private-fixture\n// "client_secret": "fixture-sensitive-json-value"\n// relative ref src/home/store.ts must survive\n');
    git(repo, "add", "."); git(repo, "commit", "-m", "change");
    a = await service.refresh(a.project.projectId);
    const suggestion = a.suggestions.filter(s => s.featureId && s.status === "pending").at(-1)!;
    assert(suggestion); assert(a.observations.at(-1)!.files.some(f => f.path === "src/counter.ts" && f.beforeHash && f.afterHash)); assert(a.observations.at(-1)!.commits.length); checks++;
    const repeated = await service.refresh(a.project.projectId);
    assert.equal(repeated.suggestions.length, a.suggestions.length); assert.equal(repeated.observations.length, a.observations.length); assert.equal(repeated.project.revision, a.project.revision); checks++;
    a = await service.analyzeSuggestion(a.project.projectId, suggestion.suggestionId);
    const analyzed = await service.analyzeSuggestion(a.project.projectId, suggestion.suggestionId);
    assert.equal(aiCalls, 1); assert.equal(analyzed.audit.length, a.audit.length); assert.equal(analyzed.project.activeVersion, originalVersion); assert.equal(analyzed.project.candidateHash, originalHash); checks++;
    // Change the source after the review preview. A new UI revision must not make an old suggestion applicable.
    writeFileSync(join(repo, "src", "counter.ts"), "export function count(){return 3;}\n");
    a = await service.refresh(a.project.projectId);
    await assert.rejects(service.reviewSuggestion({ projectId: a.project.projectId, expectedRevision: a.project.revision, suggestionId: suggestion.suggestionId, decision: "accept", implementation: "IMPLEMENTED", reason: "旧建议不能应用到已经变化的源码。", confirmed: true })); checks++;
    const fresh = a.suggestions.filter(s => s.featureId && s.status === "pending").at(-1)!;
    const file = join(profile, "project-hub", "hub-v1.json"), bytesBefore = readFileSync(file, "utf8");
    const writer = (service.store as any).writer;
    (service.store as any).writer = () => { throw new Error("fixture disk failure"); };
    await assert.rejects(service.reviewSuggestion({ projectId: a.project.projectId, expectedRevision: a.project.revision, suggestionId: fresh.suggestionId, decision: "accept", implementation: "PARTIAL", reason: "隔离测试模拟磁盘失败，必须原子回滚。", confirmed: true }));
    assert.equal(readFileSync(file, "utf8"), bytesBefore); assert.equal((await service.getState(a.project.projectId)).project.activeVersion, originalVersion); checks++;
    (service.store as any).writer = writer;
    a = (await service.reviewSuggestion({ projectId: a.project.projectId, expectedRevision: a.project.revision, suggestionId: fresh.suggestionId, decision: "accept", implementation: "PARTIAL", reason: "修复磁盘后重新保存当前源码审核结论。", confirmed: true }))!;
    assert.equal(a.data!.features[0].implementation, "PARTIAL"); assert.equal(a.data!.features[0].verification, "unknown"); assert.equal(JSON.stringify(await service.getState(b.project.projectId)), bFrozen); checks++;
    // The staged index can change while the worktree bytes and porcelain flags remain identical.
    writeFileSync(join(repo, "src", "counter.ts"), "export function count(){return 4;}\n"); git(repo, "add", ".");
    writeFileSync(join(repo, "src", "counter.ts"), "export function count(){return 9;}\n"); const indexA = await observeGit(repo);
    writeFileSync(join(repo, "src", "counter.ts"), "export function count(){return 5;}\n"); git(repo, "add", ".");
    writeFileSync(join(repo, "src", "counter.ts"), "export function count(){return 9;}\n"); const indexB = await observeGit(repo);
    assert.notEqual(indexA.summary.fingerprint, indexB.summary.fingerprint); checks++;
    const uncertain = await observeGit(repo, { head: "1".repeat(40), fingerprint: "2".repeat(64), branch: "main" });
    assert(uncertain.historyUncertain); checks++;
    renameSync(repo, join(root, "moved")); a = await service.refresh(a.project.projectId);
    assert.equal(a.project.location, "missing"); assert(a.data?.features.length); assert(a.versions.length >= 2); checks++;
    a = (await service.rollback({ projectId: a.project.projectId, expectedRevision: a.project.revision, version: 1, confirmed: true }))!;
    assert.equal(a.data!.features[0].implementation, "UNKNOWN"); checks++;
    const saved = JSON.parse(readFileSync(file, "utf8")); saved.projects[0].snapshots[0].model.features[0].implementation = "IMPLEMENTED";
    writeFileSync(file, JSON.stringify(saved));
    const corruptBytes = readFileSync(file, "utf8"), reload = new ProjectHubService({ userDataPath: profile });
    await assert.rejects(reload.listProjects()); assert.equal(readFileSync(file, "utf8"), corruptBytes); checks++;
    console.log(`Project Hub safety: ${checks} scenario groups passed.`);
  } finally {
    assert.equal(dirname(resolve(root)), resolve(tmpdir())); assert(basename(root).startsWith("project-hub-safety-"));
    rmSync(root, { recursive: true, force: true });
  }
}
void run().catch(error => { console.error(error); process.exitCode = 1; });

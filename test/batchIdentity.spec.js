const { expect } = require("chai");

describe("批次引用和撤销判定", function () {
  let api;
  before(() => { api = { ...Zotero.zmtaAddon.api, ...Zotero.zmtaAddon.testApi }; });
  const a = { itemID: 11, libraryID: 1, itemKey: "SAMEKEY1", title: "甲" };
  const b = { ...a, itemID: 12, libraryID: 2, title: "乙" };
  const change = { field: "title", before: "before", after: "after" };
  const port = rows => ({
    getItem: async (libraryID, key) => rows.find(row => row.libraryID === libraryID && row.key === key),
    getField: (item, key) => item[key], setField: (item, key, value) => { item[key] = value; },
    saveItem: async () => {},
  });
  async function complete(j, id, ref = a) {
    await j.startBatch(id, [ref]);
    await j.planField(id, ref.itemKey, change);
    await j.resolveField(id, ref.itemKey, "title", "applied");
    await j.finalizeBatch(id, "completed");
  }
  it("同 key 反序事件、来源和撤销分别归属两库", async () => {
    const j = new api.BatchJournal(new api.MemoryBatchJournalStorage());
    await j.startBatch("two", [a, b]);
    const cb = api.createJournalCallback(j, new Map([a,b].map(r => [`${r.libraryID}:${r.itemKey}`, {
      providerId: r.title, sourceURL: "https://example.test/", fetchedAt: "2026", identifiers: [],
    }])));
    for (const r of [b, a]) for (const status of ["planned", "applied"]) {
      await cb({ ...r, batchId: "two", status, kind: "field", identity: "title", before: r.title, after: "same" });
    }
    const done = await j.finalizeBatch("two", "completed");
    expect(done.items.map(i => [i.sourceEvidence.providerId, i.fields[0].before])).to.deep.equal([["甲","甲"],["乙","乙"]]);
    const rows = [a,b].map(r => ({ id: r.itemID, key: r.itemKey, libraryID: r.libraryID, title: "same" }));
    expect((await j.rollbackLatest(port(rows))).rolledBack).to.equal(2);
    expect(rows.map(r => r.title)).to.deep.equal(["甲","乙"]);
  });
  it("不猜测旧日志重复 key 的归属，也不接受新版重复复合引用", async () => {
    const items = [a,b].map(r => ({ ...r, fields: [{ ...change, status: "applied" }], createdItems: [] }));
    const storage = new api.MemoryBatchJournalStorage(JSON.stringify([{ batchId: "old", items, status: "completed", createdAt: "a", completedAt: "b" }]));
    const j = new api.BatchJournal(storage);
    const original = await storage.read();
    expect(await j.getLatestUndoableBatch()).to.equal(null);
    expect((await j.getHistoryBatches())[0].ambiguous).to.equal(true);
    expect(await j.rollbackLatest({})).to.equal(null);
    expect(await storage.read()).to.equal(original);
    let rejected = false;
    try { await j.startBatch("duplicate", [a,a]); } catch { rejected = true; }
    expect(rejected).to.equal(true);
  });
  it("旧中断不永久封锁新批，较新中断给出可核对的原因", async () => {
    const j = new api.BatchJournal(new api.MemoryBatchJournalStorage());
    await j.startBatch("old", [a]);
    await complete(j, "ok", b);
    api.resetBatchRuntimeForTests({ journal: j });
    try {
      expect(await api.refreshBatchRuntimeCapabilities()).to.include({ incompleteCount: 1, hasUndoableBatch: true, undoBatchId: "ok" });
      await j.startBatch("latest", [a]);
      const caps = await api.refreshBatchRuntimeCapabilities();
      expect(caps).to.include({ hasUndoableBatch: false, undoReason: "incomplete" });
      expect((await j.getHistoryBatches())[0].batchId).to.equal("latest");
    } finally { api.resetBatchRuntimeForTests(); }
  });
  it("撤销出错后中断，重试只处理余项并保留先前失败", async () => {
    const storage = new api.MemoryBatchJournalStorage();
    const j = new api.BatchJournal(storage);
    await j.startBatch("resume", [a,b]);
    for (const ref of [a,b]) {
      await j.planField("resume", ref, change);
      await j.resolveField("resume", ref, "title", "applied");
    }
    await j.finalizeBatch("resume","completed");
    const write = storage.write.bind(storage);
    storage.write = async v => { await write(v); throw new Error("stop"); };
    try { await j.rollbackLatest(port([])); } catch (e) { expect(e.message).to.equal("stop"); }
    storage.write = write;
    const k = new api.BatchJournal(storage);
    const rows = [a,b].map(r => ({ libraryID: r.libraryID, key: r.itemKey, title: "after" }));
    expect(await k.rollbackLatest(port(rows))).to.include({ failed: 1, rolledBack: 1 });
    expect(rows.map(r => r.title)).to.deep.equal(["after","before"]);
    expect((await k.getLatestCompletedBatch()).status).to.equal("rollback-partial");
  });
  it("撤销中断后重新确认仍报告已落盘冲突，不改人工值", async () => {
    const s = new api.MemoryBatchJournalStorage();
    const j = new api.BatchJournal(s);
    await j.startBatch("undo", [a]);
    for (const field of ["title","language"]) {
      await j.planField("undo", a.itemKey, { ...change, field });
      await j.resolveField("undo", a.itemKey, field, "applied");
    }
    await j.finalizeBatch("undo","completed");
    const row = { libraryID: 1, key: a.itemKey, title: "manual", language: "after" };
    const write = s.write.bind(s);
    s.write = async value => { await write(value); throw new Error("stop"); };
    try { await j.rollbackLatest(port([row])); } catch (e) { expect(e.message).to.equal("stop"); }
    s.write = write;
    const restarted = new api.BatchJournal(s);
    const result = await restarted.rollbackLatest(port([row]), { expectedBatchId: "undo" });
    expect(result).to.include({ conflicts: 1, rolledBack: 1 });
    expect(result.items[0].status).to.equal("rollback-conflict");
    expect(row).to.include({ title: "manual", language: "before" });
    expect((await restarted.getLatestCompletedBatch()).status).to.equal("rollback-partial");
  });
});

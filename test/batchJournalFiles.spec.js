const { expect } = require("chai");

describe("按批日志", function () {
  const dir = "/test/zmta-update-metadata/";
  const legacy = dir + "batch-journal.json";
  const index = dir + "batch-index.json";
  const mirror = dir + "batch-index.mirror.json";
  const first = dir + "batch-1.json";
  const a = { libraryID: 1, itemID: 11, itemKey: "SAMEKEY1", title: "甲" };
  const b = { ...a, libraryID: 2, itemID: 22, title: "乙" };
  const field = { field: "title", before: "旧", after: "新" };
  const now = () => "2026-01-01T00:00:00Z";
  let api;
  before(() => { api = { ...Zotero.zmtaAddon.api, ...Zotero.zmtaAddon.testApi }; });

  function disk() {
    const files = new Map();
    const writes = [];
    const host = {
      dataDirectory: "/test",
      join: (...parts) => parts.join("/"),
      exists: async path => files.has(path) || (path + "/" === dir && files.size > 0),
      list: async () => [...files.keys()].map(name => name.slice(dir.length)).reverse(),
      read: async path => {
        if (!files.has(path)) throw new Error("missing");
        return files.get(path);
      },
      ensureDirectory: async () => {},
      write: async (path, value) => {
        writes.push({ path, value });
        files.set(path, value);
      },
      copy: async (source, dest) => {
        expect(files.has(dest)).to.equal(false);
        files.set(dest, files.get(source));
      },
    };
    const open = () => new api.BatchJournal(new api.ZoteroFileBatchJournalStorage(host), now);
    return { files, writes, host, open };
  }

  async function rejects(promise) {
    const error = await promise.then(() => null, error => error);
    expect(error, "操作应被拒绝").to.be.instanceOf(Error);
  }

  async function complete(journal, id, refs = [a]) {
    await journal.startBatch(id, refs);
    for (const ref of refs) {
      await journal.planField(id, ref, field);
      await journal.resolveField(id, ref, "title", "applied");
    }
    await journal.finalizeBatch(id, "completed");
  }

  it("旧单文件只读共存，核对保留计划，重启后可撤销较早批次且不重复导入", async () => {
    const { open, files } = disk();
    const old = new api.MemoryBatchJournalStorage();
    const j = new api.BatchJournal(old, now);
    await complete(j, "old");
    await j.startBatch("stop", [b]);
    await j.planField("stop", b, field);
    files.set(legacy, await old.read());
    expect((await open().getUndoState()).undoReason).to.equal("incomplete");
    const [stop] = await open().getHistoryBatches();
    await open().acknowledgeInterrupted(stop);
    await rejects(open().acknowledgeInterrupted(stop));
    expect(await open().getUndoState()).to.include({ incompleteCount: 0, undoBatchId: "old" });
    const row = { title: "新" };
    expect((await open().rollbackLatest({
      getItem: () => row, getField: item => item.title, setField: (item, key, value) => { item[key] = value; },
      saveItem: async () => {},
    })).rolledBack).to.equal(1);
    expect(row.title).to.equal("旧");
    await complete(open(), "new");
    const history = await open().getHistoryBatches();
    expect(history.map(r => r.status)).to.deep.equal(["completed", "rolled-back", "reviewed"]);
    expect(history[2].items[0].operations[0].status).to.equal("planned");
    expect(files.get(legacy)).to.equal(await old.read());
  });

  it("掉电发生在批次落盘与索引提交之间，按连续文件重建并拦截过期核对", async () => {
    const { open, host, files } = disk();
    await complete(open(), "old");
    const write = host.write;
    host.write = async (path, value) => {
      if (path === index) throw new Error("断电");
      await write(path, value);
    };
    await rejects(open().startBatch("stop", [a]));
    host.write = write;
    const [before] = await open().getHistoryBatches();
    expect(before.batchId).to.equal("stop");
    expect(JSON.parse(files.get(index)).slots).to.equal(2);
    await open().planField("stop", a, field);
    await rejects(open().acknowledgeInterrupted(before));
    files.delete(index);
    expect((await open().getUndoState()).undoReason).to.equal("incomplete");
    expect(JSON.parse(files.get(index)).slots).to.equal(2);
    files.set(index, "{");
    expect((await open().getHistoryBatches()).length).to.equal(2);
    expect(files.get(index + ".corrupt-1")).to.equal("{");
    expect(JSON.parse(files.get(index)).slots).to.equal(2);
    files.delete(dir + "batch-2.json");
    await rejects(open().rollbackLatest({}));
    files.set(index, "{");
    await rejects(open().startBatch("other", [a]));
    expect(files.has(dir + "batch-2.json")).to.equal(false);
    expect(JSON.parse(files.get(mirror)).slots).to.equal(2);
  });

  it("损坏分批文件保留原始字节和完好历史，拒绝覆盖、跳批或重复备份", async () => {
    const { open, files } = disk();
    await complete(open(), "a");
    await complete(open(), "b");
    for (const value of ["", "{", "{}", new Uint8Array([255])]) {
      files.set(first, value);
      await rejects(open().startBatch("c", [b]));
      await rejects(open().getUndoState());
      let warning = false;
      expect((await open().getHistoryBatches(() => { warning = true; })).map(r => r.batchId)).to.deep.equal(["b"]);
      expect(warning).to.equal(true);
      expect(files.get(first)).to.equal(value);
    }
    expect([...files.keys()].filter(path => path.includes(".corrupt-"))).to.have.length(4);
    expect(files.get(first + ".corrupt-4")).to.deep.equal(new Uint8Array([255]));
  });

  it("缺失旧文件可起步，损坏旧文件备份失败或读取异常都不能开始", async () => {
    const { open, host, files, writes } = disk();
    expect(await open().getHistoryBatches()).to.deep.equal([]);
    files.set(legacy, "bad");
    await rejects(open().startBatch("bad", [a]));
    expect(files.get(legacy + ".corrupt-1")).to.equal("bad");
    files.set(legacy, " ");
    host.copy = async () => { throw new Error("只读"); };
    await rejects(open().startBatch("new", [a]));
    host.read = async () => { throw new Error("磁盘异常"); };
    await rejects(open().getHistoryBatches());
    expect(writes).to.have.length(0);
    expect(files.get(legacy)).to.equal(" ");
  });

  it("跨库同 key 撤销中断后只回退余项，已记冲突累计且保留人工值", async () => {
    const { open, host } = disk();
    await complete(open(), "two", [a, b]);
    const rows = [null, { title: "手改" }, { title: "新" }];
    const seen = [];
    const port = {
      getItem: library => { seen.push(library); return rows[library]; },
      getField: item => item.title, setField: (item, key, value) => { item[key] = value; },
      saveItem: async () => {},
    };
    const write = host.write;
    host.write = async (...args) => { await write(...args); throw new Error("断电"); };
    await rejects(open().rollbackLatest(port));
    host.write = write;
    expect(await open().rollbackLatest(port)).to.include({ conflicts: 1, rolledBack: 1, failed: 0 });
    expect(seen).to.deep.equal([1, 2]);
    expect(rows.slice(1).map(r => r.title)).to.deep.equal(["手改", "旧"]);
    expect((await open().getLatestCompletedBatch()).status).to.equal("rollback-partial");
  });

  it("写入结果未落盘时只读展示最新状态，重启看到计划，后续操作先补写", async () => {
    const { open, host, writes } = disk();
    const j = open();
    await j.startBatch("pending", [a]);
    await j.planField("pending", a, field);
    const count = writes.length;
    const write = host.write;
    host.write = async () => { throw new Error("磁盘已满"); };
    await rejects(j.resolveField("pending", a, "title", "applied"));
    expect((await j.getHistoryBatches())[0].items[0].operations[0].status).to.equal("applied");
    expect((await open().getHistoryBatches())[0].items[0].operations[0].status).to.equal("planned");
    expect(writes.length).to.equal(count);
    await rejects(j.finalizeBatch("pending", "completed"));
    host.write = write;
    await j.finalizeBatch("pending", "completed");
    expect((await open().getLatestUndoableBatch()).items[0].fields[0].status).to.equal("applied");
  });

  it("连续 100 批三字段只写当前批与小索引，末批写量不随历史增长", async function () {
    this.timeout(15000);
    const { open, writes } = disk();
    const j = open();
    const bytes = [];
    for (let i = 1; i <= 100; i++) {
      const id = String(i).padStart(3, "0");
      const cb = api.createJournalCallback(j, new Map([["1:SAMEKEY1", {
        providerId: "test", sourceURL: "https://example.test/", identifiers: [], fetchedAt: now(),
      }]]));
      const start = writes.length;
      await j.startBatch(id, [a]);
      for (const identity of ["title", "date", "language"]) {
        for (const status of ["planned", "applied"]) {
          await cb({ ...a, batchId: id, identity, kind: "field", status, before: "旧", after: "新" });
        }
      }
      await j.finalizeBatch(id, "completed");
      const part = writes.slice(start);
      expect(part).to.have.length(11);
      expect(part.every(w => w.path === index || w.path === mirror || w.path === dir + "batch-" + i + ".json")).to.equal(true);
      bytes.push(part.reduce((n, w) => n + new TextEncoder().encode(w.value).length, 0));
    }
    expect(bytes[99]).to.be.lessThan(bytes[0] + 40);
    expect(await open().getHistoryBatches()).to.have.length(100);
  });
});

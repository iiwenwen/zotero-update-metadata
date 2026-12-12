const { expect } = require("chai");

describe("匹配、写前原值与日志边界", function () {
  let api;
  before(() => { api = { ...Zotero.zmtaAddon.api, ...Zotero.zmtaAddon.testApi }; });
  const doi = "10.1000/example";
  const url = "https://example.test/book";
  const ref = { itemID: 11, libraryID: 1, itemKey: "BK000011", title: "Book", itemType: "book" };
  const first = "9780306406157", other = "9780140328721";
  async function web(fields, returned) {
    const route = api.createURLWebRoute({ translator: { translateDetailed: async () => ({
      item: { itemType: "book", libraryCatalog: "Example", title: "Book", ...returned },
    }) } });
    return route.attempt({ item: { ...ref, fields: { url, title: "Book", ...fields } }, url, doi: fields.DOI || null, attempt: 1 });
  }
  it("ISBN-10 和等价 ISBN-13 匹配，校验位错误或字母乱入不能证明身份", async () => {
    for (const ISBN of ["9780306406158", "0306406153", "9780bad306406157", "X123456789"]) {
      const result = await web({ ISBN }, { ISBN, title: "Other" });
      expect(result.evidence.outcome, ISBN).to.equal("identity-evidence-missing");
    }
    const same = await web({ ISBN: "0-306-40615-2" }, { ISBN: first, title: "Other" });
    expect(same.evidence.outcome).to.equal("candidate");
    expect(same.candidate.identityReview).to.equal(undefined);
  });
  it("DOI 相同也不能放行 Web、Search 或豆瓣的 ISBN 冲突", async () => {
    const fields = { ISBN: first, DOI: doi };
    const returned = { ISBN: other, DOI: doi, itemType: "book" };
    expect((await web(fields, returned)).evidence.outcome).to.equal("identifier-conflict");
    const route = api.createDOISearchRoute({ translator: { translateDOI: async () => ({ item: returned, sourceId: "test" }) } });
    const result = await route.attempt({ item: { ...ref, fields }, doi, attempt: 1 });
    expect(result.evidence.outcome).to.equal("identifier-conflict");
    const douban = api.createDoubanProvider();
    const item = { ...ref, fields: { ...fields, url: "https://book.douban.com/subject/123/" } };
    const request = { item, identifiers: douban.resolveIdentifiers(item) };
    const candidate = douban.transform({ translatedItem: { ...returned, url: item.fields.url }, fetchedAt: "2026" }, request);
    expect(() => douban.verify(candidate, request)).to.throw(/ISBN/);
  });
  it("空出版社使用期刊名，写前仍绑定原出版物字段", async () => {
    const fields = { publisher: "   ", publicationTitle: "Journal" };
    const result = await web(fields, { ...fields, publisher: "" });
    expect(result.candidate.identityReview.localEvidence.at(-1).sourceField).to.equal("publicationTitle");
    const data = { ...fields, title: "Book", url, publicationTitle: "Changed" };
    const run = await apply(result.candidate, data);
    expect(run.saves).to.equal(0);
    expect(run.result.failed).to.equal(1);
  });
  async function apply(candidate, data, hook, confirmed = true) {
    let saves = 0;
    const item = { id: ref.itemID, key: ref.itemKey, libraryID: 1, itemType: "book", isRegularItem: () => true,
      getField: k => data[k] ?? "", setField: (k,v) => { data[k] = v; }, saveTx: async () => { saves++; } };
    const preview = api.candidateToBatchPreview(item, candidate, () => "valid");
    const selection = { ...preview, fields: preview.fields.filter(f => f.defaultChecked), identityConfirmed: confirmed };
    const result = await api.applyBatch([selection], { getItem: async () => item, onOperationStatus: hook,
      port: { getField: (i,k) => i.getField(k), setField: (i,k,v) => i.setField(k,v), saveItem: i => i.saveTx() } });
    return { result, saves };
  }
  it("明确空 DOI 经组合确认可补齐，未确认及等待期间人工填入同一个或不同 DOI 均不写", async () => {
    const local = { DOI: "", date: "2025", title: "Book", url };
    const { candidate } = await web(local, { DOI: doi, date: "2025", language: "en" });
    expect((await apply(candidate, { ...local }, undefined, false)).saves).to.equal(0);
    const data = { ...local };
    expect((await apply(candidate, data)).saves).to.equal(1);
    expect(data).to.include({ DOI: doi, language: "en" });
    for (const manual of [doi,"10.1234/other","manual"]) {
      const changed = { ...local };
      const run = await apply(candidate, changed, async e => { if (e.status === "planned") changed.DOI = manual; });
      expect(run.saves).to.equal(0);
      expect(changed).to.deep.equal({ ...local, DOI: manual });
    }
  });
  it("来源未提供 DOI 时也保留审核后人工新增的 DOI", async () => {
    const { candidate } = await web({ ISBN: first }, { ISBN: first, language: "en" });
    expect((await apply(candidate, { url, ISBN: first, DOI: doi })).saves).to.equal(0);
  });
  it("零字节日志不能当成不存在，更不能被下一批覆盖", async () => {
    const storage = new api.MemoryBatchJournalStorage("");
    let error;
    try { await new api.BatchJournal(storage).startBatch("new", [ref]); } catch (e) { error = e; }
    expect(error).to.be.instanceOf(Error);
    expect(await storage.read()).to.equal("");
    expect(await new api.BatchJournal(new api.MemoryBatchJournalStorage()).getHistoryBatches()).to.deep.equal([]);
  });
  it("同源三字段只写一次证据，去掉地址参数并保留撤销所需的 URL 原值", async () => {
    const storage = new api.MemoryBatchJournalStorage();
    let writes = 0;
    const write = storage.write.bind(storage);
    storage.write = async value => { writes++; await write(value); };
    const j = new api.BatchJournal(storage);
    await j.startBatch("one",[ref]);
    const sourceURL = "https://user@example.test/doc?token=private#fragment";
    const ev = { providerId: "web", sourceURL, sourceId: sourceURL, fetchedAt: "2026", identifiers: [{ type: "url", value: sourceURL }] };
    const record = api.createJournalCallback(j, new Map([["1:BK000011",ev]]));
    for (const status of ["planned","applied"]) for (const identity of ["url","title","language"]) {
      await record({ ...ref, kind: "field", status, batchId: "one", identity, before: url+"?original", after: "new" });
    }
    const done = await j.finalizeBatch("one","completed");
    expect(writes).to.equal(9);
    expect(done.items[0].fields[0].before).to.equal(url+"?original");
    expect(done.items[0].sourceEvidence.sourceURL).to.equal("https://example.test/doc");
    expect(await storage.read()).not.to.match(/private|fragment|user@/);
    expect(ev.sourceURL).to.equal(sourceURL);
  });
  it("结果和历史不拼接宿主原始异常", async () => {
    const { candidate } = await web({ ISBN: first }, { ISBN: first, language: "en" });
    const error = new Error("PRIVATE INTERNAL PATH");
    const run = await api.applyBatch([{ ...ref, candidate, fields: [], attachments: [], notes: [] }], { getItem: async () => { throw error; } });
    expect(JSON.stringify(run)).not.to.include(error.message);
    const j = new api.BatchJournal(new api.MemoryBatchJournalStorage());
    await j.startBatch("one", [ref]);
    await j.planField("one",ref,{ field: "language", before: "", after: "en" });
    await j.resolveField("one",ref,"language","applied");
    await j.finalizeBatch("one","completed");
    const undo = await j.rollbackLatest({ getItem: async () => { throw error; } });
    expect(undo.failed).to.equal(1);
    expect(JSON.stringify([undo, await j.getHistoryBatches()])).not.to.include(error.message);
  });
});

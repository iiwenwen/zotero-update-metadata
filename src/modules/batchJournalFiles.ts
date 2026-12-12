import { isJournalRecord, parseRecords, type RecordStorage } from "./batchJournal";
import type { BatchJournalRecord } from "./batchTypes";

export interface BatchJournalFileHost {
  dataDirectory: string;
  join(...parts: string[]): string;
  exists(path: string): Promise<boolean>;
  list(directory: string): Promise<string[]>;
  read(path: string): Promise<string | Uint8Array>;
  ensureDirectory(path: string): Promise<void>;
  write(path: string, value: string): Promise<void>;
  copy(source: string, destination: string): Promise<void>;
}

function defaultFileHost(): BatchJournalFileHost {
  return {
    dataDirectory: Zotero.DataDirectory.dir,
    join: (...parts) => PathUtils.join(...parts),
    exists: path => IOUtils.exists(path),
    list: async directory => (await IOUtils.getChildren(directory)).map(path => PathUtils.filename(path)),
    read: path => IOUtils.read(path),
    ensureDirectory: path => IOUtils.makeDirectory(path, { ignoreExisting: true }),
    write: async (path, value) => {
      await IOUtils.writeUTF8(path, value, { tmpPath: path + ".tmp", flush: true });
    },
    copy: (source, destination) => IOUtils.copy(source, destination, { noOverwrite: true }),
  };
}

interface Entry {
  slot: number;
  legacy: boolean;
  record: BatchJournalRecord;
}

interface Index {
  slots: number;
  legacyCount: number;
}

function parseIndex(raw: string): Index {
  const value: Index = JSON.parse(raw);
  if (!Number.isSafeInteger(value?.slots) || value.slots < 0 ||
      !Number.isSafeInteger(value.legacyCount) || value.legacyCount < 0) throw new Error("批次索引无效");
  return value;
}

function sameBytes(a: string | Uint8Array, b: string | Uint8Array) {
  if (typeof a === "string" || typeof b === "string") return a === b;
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

// 文件名中的连续序号决定开始顺序。索引只保存文件数量，用于检测尾部丢失。
// 旧日志只读。对旧批次的核对或撤销另存一份，读取时在原位置替换。
export class ZoteroFileBatchJournalStorage implements RecordStorage {
  private readonly directory: string;
  private readonly indexPaths: string[];
  private readonly legacyPath: string;
  private entries = new Map<string, number>();
  private index?: Index;
  private legacyIds = new Set<string>();

  constructor(private readonly host: BatchJournalFileHost = defaultFileHost()) {
    this.directory = host.join(host.dataDirectory, "zmta-update-metadata");
    this.indexPaths = ["batch-index.json", "batch-index.mirror.json"].map(name => host.join(this.directory, name));
    this.legacyPath = host.join(this.directory, "batch-journal.json");
  }

  private path(slot: number) {
    return this.host.join(this.directory, `batch-${slot}.json`);
  }

  // I/O 错误直接上报。只有实际读出的内容无法解码或校验时才备份原始字节。
  private async read<T>(path: string, parse: (raw: string) => T): Promise<T | null> {
    const bytes = await this.host.read(path);
    try {
      return parse(typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      for (let i = 1; ; i++) {
        const backup = path + ".corrupt-" + i;
        if (!await this.host.exists(backup)) {
          await this.host.copy(path, backup);
          break;
        }
        if (sameBytes(bytes, await this.host.read(backup))) break;
      }
      return null;
    }
  }

  private readEntry(slot: number) {
    return this.read(this.path(slot), raw => {
      const entry: Entry = JSON.parse(raw);
      if (entry?.slot !== slot || typeof entry.legacy !== "boolean" || !isJournalRecord(entry.record)) {
        throw new Error("批次文件无效");
      }
      return entry;
    });
  }

  async readRecords(onDamage?: () => void): Promise<BatchJournalRecord[]> {
    this.index = undefined;
    const names = await this.host.exists(this.directory) ? await this.host.list(this.directory) : [];
    const slots = names.filter(name => /^batch-\d+\.json$/.test(name))
      .map(name => Number(name.slice(6, -5))).sort((a, b) => a - b);
    // 双份计数独立校验。单份损坏也不能把缺失的尾批当成从未写过。
    const indexes = await Promise.all(this.indexPaths.map(async path =>
      await this.host.exists(path) ? this.read(path, parseIndex) : undefined));
    const legacy = await this.host.exists(this.legacyPath)
      ? await this.read(this.legacyPath, parseRecords) : [];
    let damaged = !legacy || (indexes.includes(null) && !indexes.some(Boolean)) ||
      indexes.some(index => index && (index.slots > slots.length || index.legacyCount !== legacy?.length));
    const records = new Map<string, BatchJournalRecord>();
    for (const record of legacy ?? []) {
      if (records.has(record.batchId)) damaged = true;
      else records.set(record.batchId, record);
    }
    const entries = new Map<string, number>();
    for (const [i, slot] of slots.entries()) {
      if (slot !== i + 1) damaged = true;
      const entry = await this.readEntry(slot);
      if (!entry) { damaged = true; continue; }
      const { batchId, createdAt } = entry.record;
      const old = records.get(batchId);
      if (entries.has(batchId) || entry.legacy !== Boolean(old) || (old && createdAt !== old.createdAt)) {
        damaged = true;
        continue;
      }
      records.set(batchId, entry.record);
      entries.set(batchId, slot);
    }
    if (damaged) {
      if (!onDamage) throw new Error("批次日志损坏或缺失，已停止写入");
      onDamage();
    } else {
      const rebuilt = { slots: slots.length, legacyCount: legacy?.length ?? 0 };
      // 批次文件先落盘。索引缺失、损坏或掉电后滞后时，根据连续文件重建。
      for (const [i, index] of indexes.entries()) {
        if (slots.length && index?.slots !== slots.length) {
          await this.host.write(this.indexPaths[i], JSON.stringify(rebuilt));
        }
      }
      this.index = rebuilt;
      this.entries = entries;
      this.legacyIds = new Set(legacy?.map(record => record.batchId));
    }
    return [...records.values()];
  }

  async readRecord(batchId: string): Promise<BatchJournalRecord> {
    const slot = this.index && this.entries.get(batchId);
    if (slot) {
      const current = await this.readEntry(slot);
      if (!current || current.record.batchId !== batchId) throw new Error("批次文件已损坏或变化");
      return current.record;
    }
    const record = (await this.readRecords()).find(record => record.batchId === batchId);
    if (!record) throw new Error("找不到批次");
    return record;
  }

  async writeRecord(record: BatchJournalRecord): Promise<void> {
    if (!this.index) await this.readRecords();
    const index = this.index!;
    const existing = this.entries.get(record.batchId);
    const slot = existing ?? index.slots + 1;
    const entry: Entry = {
      slot,
      legacy: this.legacyIds.has(record.batchId),
      record,
    };
    const path = this.path(slot);
    if (existing) {
      const current = await this.readEntry(slot);
      if (!current || current.record.batchId !== record.batchId) throw new Error("批次文件已损坏或变化");
    } else {
      await this.host.ensureDirectory(this.directory);
      if (await this.host.exists(path)) throw new Error("批次顺序已变化");
    }
    await this.host.write(path, JSON.stringify(entry));
    this.entries.set(record.batchId, slot);
    if (!existing) {
      index.slots = slot;
      for (const path of this.indexPaths) await this.host.write(path, JSON.stringify(index));
    }
  }
}

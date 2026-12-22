import { Database } from "bun:sqlite";
import { closeSync, openSync, writeSync } from "node:fs";

/** Overwrite the root page of one table of a closed SQLite file. */
export function damageTable(path: string, table: string): void {
  const db = new Database(path);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const { page_size: size } = db.query("PRAGMA page_size").get() as { page_size: number };
  const { rootpage } = db
    .query("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { rootpage: number };
  db.close();
  const fd = openSync(path, "r+");
  writeSync(fd, Buffer.alloc(size, 0xaa), 0, size, (rootpage - 1) * size);
  closeSync(fd);
}

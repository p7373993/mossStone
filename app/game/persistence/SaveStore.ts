"use client";

import { parseGameSave, type GameSaveV1 } from "./saveSchema";

const DATABASE_NAME = "moss-and-stone";
const DATABASE_VERSION = 1;
const STORE_NAME = "saves";
const ACTIVE_KEY = "active";

export type SaveLoadResult = {
  save: GameSaveV1 | null;
  recoveredFromCorruption: boolean;
};

export type SaveReadResult =
  | { found: false }
  | { found: true; value: unknown };

export interface SaveDriver {
  read(key: string): Promise<SaveReadResult>;
  write(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  quarantine(activeKey: string, corruptKey: string, raw: unknown): Promise<void>;
}

export class SaveStoreError extends Error {
  readonly code = "storage-full" as const;

  constructor(cause: unknown) {
    super("Local save storage is full.", { cause });
    this.name = "SaveStoreError";
  }
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed."));
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction was aborted."));
  });
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is not available in this environment."));
      return;
    }

    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => reject(request.error ?? new Error("Unable to open IndexedDB."));
  });
}

class IndexedDbSaveDriver implements SaveDriver {
  async read(key: string): Promise<SaveReadResult> {
    const database = await openDatabase();
    try {
      const transaction = database.transaction(STORE_NAME, "readonly");
      const store = transaction.objectStore(STORE_NAME);
      const valueRequest = store.get(key);
      const keyRequest = store.getKey(key);
      const [value, storedKey] = await Promise.all([
        requestResult(valueRequest),
        requestResult(keyRequest),
        transactionComplete(transaction),
      ]);
      return storedKey === undefined ? { found: false } : { found: true, value };
    } finally {
      database.close();
    }
  }

  async write(key: string, value: unknown): Promise<void> {
    const database = await openDatabase();
    try {
      const transaction = database.transaction(STORE_NAME, "readwrite");
      const request = transaction.objectStore(STORE_NAME).put(value, key);
      await Promise.all([requestResult(request), transactionComplete(transaction)]);
    } finally {
      database.close();
    }
  }

  async delete(key: string): Promise<void> {
    const database = await openDatabase();
    try {
      const transaction = database.transaction(STORE_NAME, "readwrite");
      const request = transaction.objectStore(STORE_NAME).delete(key);
      await Promise.all([requestResult(request), transactionComplete(transaction)]);
    } finally {
      database.close();
    }
  }

  async quarantine(activeKey: string, corruptKey: string, raw: unknown): Promise<void> {
    const database = await openDatabase();
    try {
      const transaction = database.transaction(STORE_NAME, "readwrite");
      const store = transaction.objectStore(STORE_NAME);
      const copy = store.put(raw, corruptKey);
      const remove = store.delete(activeKey);
      await Promise.all([
        requestResult(copy),
        requestResult(remove),
        transactionComplete(transaction),
      ]);
    } finally {
      database.close();
    }
  }
}

function isQuotaExceeded(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "QuotaExceededError";
}

export class SaveStore {
  constructor(
    private readonly driver: SaveDriver = new IndexedDbSaveDriver(),
    private readonly now: () => number = Date.now,
  ) {}

  async load(): Promise<SaveLoadResult> {
    const active = await this.driver.read(ACTIVE_KEY);
    if (!active.found) return { save: null, recoveredFromCorruption: false };

    try {
      return { save: parseGameSave(active.value), recoveredFromCorruption: false };
    } catch {
      await this.quarantine(active.value);
      return { save: null, recoveredFromCorruption: true };
    }
  }

  async save(save: GameSaveV1): Promise<void> {
    const validated = parseGameSave(save);
    try {
      await this.driver.write(ACTIVE_KEY, validated);
    } catch (error) {
      if (isQuotaExceeded(error)) throw new SaveStoreError(error);
      throw error;
    }
  }

  async clearActive(): Promise<void> {
    await this.driver.delete(ACTIVE_KEY);
  }

  async quarantine(raw: unknown): Promise<string> {
    const corruptKey = `corrupt-${this.now()}`;
    await this.driver.quarantine(ACTIVE_KEY, corruptKey, raw);
    return corruptKey;
  }
}

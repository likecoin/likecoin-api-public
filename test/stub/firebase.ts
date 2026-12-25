/* eslint-disable @typescript-eslint/no-unused-vars, no-use-before-define */
import cloneDeep from 'lodash.clonedeep';
import type { CollectionReference, Firestore } from 'firebase-admin/firestore';
import type { Storage } from 'firebase-admin/storage';
import type { UserData, LikerIdHandleData } from '../../src/types/user';
import type {
  NFTBookListingInfo,
  NFTBookCMSTag,
  BookPurchaseCartData,
  NFTBookUserData,
  PlusGiftCartData,
} from '../../src/types/book';
import type { LikeNFTISCNData } from '../../src/types/nft';
import type { TxData, ArweaveTxData } from '../../src/types/transaction';
import type {
  ConfigData,
  OAuthClientInfo,
} from '../../src/types/firestore';

// Stub a Firestore Timestamp-like object whose closure remembers the captured Date,
// so toDate() and toMillis() are consistent across re-reads.
function makeTimestampStub(d: Date) {
  return { toDate: () => d, toMillis: () => d.getTime() };
}

// Timestamp stand-in for test fixtures; response filters call `.toMillis()`.
export const makeTimestampFromMillis = (millis: number) => makeTimestampStub(new Date(millis));

// Sentinel distinct from null,
// so the stub can distinguish a null write from a FieldValue.delete().
// Matches real Firestore: null is stored as null, only the delete sentinel removes the field.
export const FIELD_VALUE_DELETE = Symbol('__FIELD_VALUE_DELETE__');

const INCREMENT_AMOUNT = Symbol('__INCREMENT_AMOUNT__');

// Recurses into maps, where real callers nest increments too.
function resolveIncrement(value: any, current?: any): unknown {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return value;
  const amount = value[INCREMENT_AMOUNT];
  if (amount !== undefined) return (typeof current === 'number' ? current : 0) + amount;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, resolveIncrement(item, current?.[key])]),
  );
}

// Mock firebase-admin types
const admin = {
  firestore: {
    FieldValue: {
      serverTimestamp: () => makeTimestampStub(new Date()),
      increment: (n: number) => ({ [INCREMENT_AMOUNT]: n }),
      arrayUnion: (...items: unknown[]) => items,
      arrayRemove: (...items: unknown[]) => items,
      delete: () => FIELD_VALUE_DELETE,
    },
    Timestamp: {
      now: () => makeTimestampStub(new Date()),
      fromDate: (d: Date) => makeTimestampStub(d),
      fromMillis: (ms: number) => makeTimestampStub(new Date(ms)),
    },
    Filter: {
      where: (field: string, op: string, value: unknown) => ({
        type: 'where', field, op, value,
      }),
      or: (...filters: unknown[]) => ({ type: 'or', filters }),
    },
  },
};

export { admin };
export const { FieldValue, Timestamp, Filter } = admin.firestore;

interface StubData {
  id: string;
  collection?: Record<string, StubData[]>;
  [key: string]: unknown;
}

let userData: StubData[] = [];
let likerNftData: StubData[] = [];
// Not JSON-backed: seeded per-test. Kept as stable references (mutated in place on reset, see
// resetTestData) so `dbData` and their collections never lose the binding. `txData`,
// `likeNftBookData` and `likeNftBookUserData` are in `dbData` so collectionGroup() reaches
// their subcollections (e.g. plusUsage, plusReadingPayouts).
const txData: StubData[] = [];
const likeNftBookData: StubData[] = [];
const likeNftBookUserData: StubData[] = [];
const configData: StubData[] = [];
const likerIdHandleData: StubData[] = [];

// Load test data
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
  userData = require('../data/user.json').users || [];
  // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
  likerNftData = require('../data/likernft.json').likernft || [];
} catch (e) {
  // Test data files may not exist, that's okay
}

// Reset function to restore initial data
export function resetTestData() {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    userData = require('../data/user.json').users || [];
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    likerNftData = require('../data/likernft.json').likernft || [];
  } catch (e) {
    // Ignore errors
  }
  // Clear per-test seeded (non-JSON) collections in place — keep the array references intact.
  txData.length = 0;
  likeNftBookData.length = 0;
  likeNftBookUserData.length = 0;
  configData.length = 0;
  likerIdHandleData.length = 0;
}

function docData(obj: StubData): any {
  const res: any = {
    ...obj,
  };
  delete res.id;
  return res;
}

function docUpdate(
  data: StubData[],
  id: string,
  obj: StubData,
  updateData: Partial<StubData>,
): Promise<void> {
  if (Object.values(updateData).some((v) => typeof v === 'undefined')) {
    throw new Error('Some value is undefined.');
  }
  const index = data.findIndex((d) => d.id === id);
  if (index === -1) throw new Error('not found');
  // Apply Firestore-style dot-paths against nested maps.
  // FIELD_VALUE_DELETE (from FieldValue.delete()) removes the field;
  // plain `null` is stored as null, matching real Firestore semantics.
  Object.entries(updateData).forEach(([key, value]) => {
    if (key.includes('.')) {
      const parts = key.split('.');
      const leaf = parts.pop() as string;
      let cursor: any = obj;
      parts.forEach((p) => {
        if (cursor[p] == null) {
          cursor[p] = {};
        } else if (typeof cursor[p] !== 'object') {
          throw new Error(`Cannot use dot-path update: intermediate field "${p}" is not a map`);
        }
        cursor = cursor[p];
      });
      if (value === FIELD_VALUE_DELETE) {
        delete cursor[leaf];
      } else {
        cursor[leaf] = resolveIncrement(value, cursor[leaf]);
      }
    } else if (value === FIELD_VALUE_DELETE) {
      // eslint-disable-next-line no-param-reassign
      delete (obj as any)[key];
    } else {
      // eslint-disable-next-line no-param-reassign
      (obj as any)[key] = resolveIncrement(value, (obj as any)[key]);
    }
  });
  return Promise.resolve();
}

function docDelete(data: StubData[], { id }: { id: string }): void {
  const index = data.findIndex((obj) => obj.id === id);
  data.splice(index, 1);
}

function docSet(
  data: StubData[],
  id: string,
  setData: Partial<StubData>,
  config: any = {},
): Promise<void> {
  if (Object.values(setData).some((v) => typeof v === 'undefined')) {
    throw new Error('Some value is undefined.');
  }
  const obj = data.find((d) => d.id === id);
  if (obj && config && config.merge) {
    return docUpdate(data, id, obj, setData);
  }
  const pushData: StubData = {
    ...Object.fromEntries(
      Object.entries(setData).map(([key, value]) => [key, resolveIncrement(value)]),
    ),
    id,
  } as StubData;
  data.push(pushData);
  return Promise.resolve();
}

function querySnapshotDocs(inputData: StubData[], originalData: StubData[]): any[] {
  const data = inputData;
  return data.map((d) => {
    const docObj = {
      id: d.id,
      ref: {
        get: () => collectionDoc(originalData, d.id).get(),
        set: async (setData: Partial<StubData>, config = {}) => (
          docSet(originalData, d.id, setData, config)
        ),
        create: async (setData: Partial<StubData>) => {
          const existing = originalData.find((item) => item.id === d.id);
          if (existing) {
            const error = new Error('Document already exists');
            (error as any).code = 6;
            throw error;
          }
          return docSet(originalData, d.id, setData);
        },
        update: async (updateData: Partial<StubData>) => (
          docUpdate(originalData, d.id, d, updateData)
        ),
        delete: async () => docDelete(originalData, { id: d.id }),
        collection: (id: string) => createCollection(d.collection?.[id] || []),
      },
      data: () => docData(d),
      exists: true,
    };
    return docObj;
  });
}

// Resolve a (possibly dotted) field path against a doc, mirroring Firestore's nested-map traversal.
// Returns undefined when any segment is missing.
function resolveField(d: StubData, field: string): unknown {
  if (!field.includes('.')) return d[field];
  return field.split('.').reduce<any>((acc, f) => (acc == null ? acc : acc[f]), d);
}

// Evaluate one where() clause against a doc. Range ops exclude docs missing the field,
// matching Firestore (a missing field never satisfies an inequality / equality / membership).
function matchesWhereClause(d: StubData, field: string, op: string, value: any): boolean {
  const v = resolveField(d, field);
  switch (op) {
    case '==': return v === value;
    case '!=': return v !== undefined && v !== value;
    case '>': return v !== undefined && (v as any) > value;
    case '>=': return v !== undefined && (v as any) >= value;
    case '<': return v !== undefined && (v as any) < value;
    case '<=': return v !== undefined && (v as any) <= value;
    case 'in': return v !== undefined && (value as any[]).includes(v);
    case 'array-contains': return Array.isArray(v) && (v as any[]).includes(value);
    case 'array-contains-any':
      return Array.isArray(v) && (value as any[]).some((x) => (v as any[]).includes(x));
    default: throw new Error(`stub firestore: unsupported where operator '${op}'`);
  }
}

// Evaluate a Filter descriptor (see admin.firestore.Filter above) against a doc.
function matchesFilter(d: StubData, filter: any): boolean {
  if (filter.type === 'or') return filter.filters.some((f: any) => matchesFilter(d, f));
  return matchesWhereClause(d, filter.field, filter.op, filter.value);
}

function collectionWhere(data: StubData[], field: any = '', op = '', value: any = ''): any {
  let whereData: StubData[];
  if (field && typeof field === 'object') {
    // where(Filter.or(...)) form: a single composite filter, no op/value args.
    whereData = data.filter((d) => matchesFilter(d, field));
  } else {
    // Empty op (orderBy/startAt/limit call this with no clause) means no filtering.
    whereData = op ? data.filter((d) => matchesWhereClause(d, field, op, value)) : data;
  }
  const docs = querySnapshotDocs(whereData, data);
  const queryObj = {
    where: (sField: string, sOp: string, sValue: any) => (
      collectionWhere(whereData, sField, sOp, sValue)
    ),
    // Ordering is a no-op here: docs come back in insertion order.
    orderBy: () => queryObj,
    startAt: () => queryObj,
    startAfter: () => queryObj,
    endBefore: () => queryObj,
    limit: () => queryObj,
    offset: () => queryObj,
    // Projection is a no-op here: returned docs still carry every field.
    select: () => queryObj,
    // Counts the where()-filtered docs; unlike Firestore it ignores orderBy and
    // limit, so it cannot model orderBy dropping docs missing the sorted field.
    count: () => ({
      get: () => Promise.resolve({ data: () => ({ count: docs.length }) }),
    }),
    get: () => Promise.resolve({
      size: docs.length,
      docs,
      empty: docs.length === 0,
      forEach: (f: (doc: any) => void) => docs.forEach(f),
    }),
  };
  return queryObj;
}

function collectionDoc(data: StubData[], id: string): any {
  let docObj: any;
  const obj = data.find((d) => d.id === id);
  if (obj) {
    const cloneObj = cloneDeep(obj);
    docObj = {
      exists: true,
      id: obj.id,
      data: () => docData(cloneObj),
    };
    if (!obj.collection) {
      obj.collection = {};
    }
  } else {
    docObj = {
      exists: false,
      id,
      data: () => undefined,
    };
  }

  return {
    get: async function get() {
      return Promise.resolve({
        ...docObj,
        ref: this,
      });
    },
    set: async (setData: Partial<StubData>, config = {}) => docSet(data, id, setData, config),
    create: async (setData: Partial<StubData>) => {
      const existing = data.find((item) => item.id === id);
      if (existing) {
        const error = new Error('Document already exists');
        (error as any).code = 6;
        throw error;
      }
      return docSet(data, id, setData);
    },
    update: async (updateData: Partial<StubData>) => {
      // Looked up at call time, so a ref taken before create() can still update.
      const current = obj || data.find((item) => item.id === id);
      if (current) {
        return docUpdate(data, id, current, updateData);
      }
      const error = new Error('Document not found');
      (error as any).code = 5;
      throw error;
    },
    delete: async () => {
      if (obj) {
        return docDelete(data, obj);
      }
      throw new Error('Doc not exists for deletion.');
    },
    collection: (collectionId: string) => {
      if (obj) {
        if (!obj.collection) {
          obj.collection = {};
        }
        if (!obj.collection[collectionId]) {
          obj.collection[collectionId] = [];
        }
        return createCollection(obj.collection[collectionId]);
      }
      return createCollection([]);
    },
  };
}

function createCollection(data: StubData[]): any {
  return {
    where: (field: string, op: string, value: any) => collectionWhere(data, field, op, value),
    doc: (id: string) => collectionDoc(data, id),
    // ID-only listing, mirroring CollectionReference#listDocuments (refs, no doc reads).
    listDocuments: () => Promise.resolve(data.map((d) => ({ id: d.id }))),
    get: () => {
      const docs = querySnapshotDocs(data, data);
      return Promise.resolve({
        size: docs.length,
        docs,
        empty: docs.length === 0,
        forEach: (f: (doc: any) => void) => docs.forEach(f),
      });
    },
    orderBy: (sField: string, order: 'asc' | 'desc' = 'asc') => collectionWhere(data),
    startAt: () => collectionWhere(data),
    startAfter: () => collectionWhere(data),
    limit: () => collectionWhere(data),
    select: () => collectionWhere(data),
  };
}

const dbData: StubData[][] = [
  userData,
  txData,
  likerNftData,
  likeNftBookData,
  likeNftBookUserData,
];

export const userCollection = createCollection(userData) as
  CollectionReference<UserData>;
export const txCollection = createCollection(txData) as
  CollectionReference<TxData>;
export const configCollection = createCollection(configData) as
  CollectionReference<ConfigData>;
export const oAuthClientCollection = createCollection([]) as
  CollectionReference<OAuthClientInfo>;
export const likeNFTCollection = createCollection(likerNftData) as
  CollectionReference<LikeNFTISCNData>;
export const likeNFTBookCartCollection = createCollection([]) as
  CollectionReference<BookPurchaseCartData>;
export const likeNFTBookCollection = createCollection(likeNftBookData) as
  CollectionReference<NFTBookListingInfo>;
export const likeNFTBookCMSTagCollection = createCollection([]) as
  CollectionReference<NFTBookCMSTag>;
export const likeNFTBookUserCollection = createCollection(likeNftBookUserData) as
  CollectionReference<NFTBookUserData>;
export const iscnArweaveTxCollection = createCollection([]) as
  CollectionReference<ArweaveTxData>;
export const likePlusGiftCartCollection = createCollection([]) as
  CollectionReference<PlusGiftCartData>;
export const likerIdHandleCollection = createCollection(likerIdHandleData) as
  CollectionReference<LikerIdHandleData>;

// Firestore serialises conflicting transactions, so the stub runs them one at a time.
let lastTransaction: Promise<unknown> = Promise.resolve();

function runTransaction(updateFunc: (transaction: any) => Promise<any>): Promise<any> {
  const run = lastTransaction.then(() => updateFunc({
    get: (ref: any) => ref.get(),
    create: (ref: any, data: any) => ref.create(data),
    // Real Transaction.set writes over an existing doc (and honours merge);
    // only create() rejects one.
    set: (ref: any, data: any, config = {}) => ref.set(data, config),
    update: (ref: any, data: any) => ref.update(data),
    delete: (ref: any) => ref.delete(),
  }));
  lastTransaction = run.catch(() => undefined);
  return run;
}

function createDb(): Firestore {
  return {
    runTransaction: (updateFunc: (transaction: any) => Promise<any>) => runTransaction(updateFunc),
    batch: () => {
      // Real Firestore batches are atomic: if any op fails at commit, none land.
      // Two-phase commit: run every op's precheck against pre-batch state first,
      // then apply mutations only if all prechecks pass.
      type BatchOp = {
        precheck: () => Promise<void>;
        apply: () => Promise<unknown>;
      };
      const ops: BatchOp[] = [];
      return {
        get: (ref: any) => ref.get(),
        create: (ref: any, data: any) => {
          ops.push({
            precheck: async () => {
              const snap = await ref.get();
              if (snap.exists) {
                const error = new Error('Document already exists');
                (error as any).code = 6;
                throw error;
              }
            },
            apply: () => ref.create(data),
          });
        },
        set: (ref: any, data: any, config = {}) => {
          // batch.set() always succeeds (overwrites or merges) — no precheck needed.
          ops.push({
            precheck: async () => {},
            apply: () => ref.set(data, config),
          });
        },
        update: (ref: any, data: any) => {
          ops.push({
            precheck: async () => {
              const snap = await ref.get();
              if (!snap.exists) {
                const error = new Error('Document not found');
                (error as any).code = 5;
                throw error;
              }
            },
            apply: () => ref.update(data),
          });
        },
        delete: (ref: any) => {
          // Real Firestore allows deleting a missing doc, but this stub's ref.delete() throws;
          // swallow the not-found case to match real behavior.
          ops.push({
            precheck: async () => {},
            apply: async () => {
              try {
                await ref.delete();
              } catch (e: any) {
                if (e?.message === 'Doc not exists for deletion.') return;
                throw e;
              }
            },
          });
        },
        commit: async () => {
          // eslint-disable-next-line no-restricted-syntax
          for (const op of ops) {
            // eslint-disable-next-line no-await-in-loop
            await op.precheck();
          }
          // eslint-disable-next-line no-restricted-syntax
          for (const op of ops) {
            // eslint-disable-next-line no-await-in-loop
            await op.apply();
          }
        },
      };
    },
    recursiveDelete: async (ref: any) => {
      // Simple recursive delete implementation
      const snapshot = await ref.get();
      if (snapshot.exists) {
        await ref.delete();
      }
      return Promise.resolve();
    },
    collectionGroup: (group: string) => {
      // Flatten every `group` subcollection across roots, tagging each doc with its owning
      // doc id so `doc.ref.parent.parent.id` resolves (settlement reads the book classId
      // from a plusUsage doc this way). Real Firestore exposes the full ref chain; the stub
      // only carries the one hop callers actually use.
      const entries: Array<{ d: StubData; parentId: string }> = [];
      const collect = (owner: StubData) => {
        if (!owner.collection) return;
        if (owner.collection[group]) {
          owner.collection[group].forEach((d) => entries.push({ d, parentId: owner.id }));
        }
        Object.values(owner.collection).forEach((c) => c.forEach(collect));
      };
      dbData.forEach((root) => root.forEach(collect));
      // Build a chainable query that keeps the parentId tagging through where() so a filtered
      // collection-group snapshot still resolves doc.ref.parent.parent.id (real Firestore does).
      const makeQuery = (rows: Array<{ d: StubData; parentId: string }>): any => {
        const docs = rows.map((row) => {
          const { d, parentId } = row;
          return {
            id: d.id,
            data: () => docData(d),
            exists: true,
            ref: {
              parent: { parent: { id: parentId } },
              // Settlement descends from a plusUsage group doc into its readers grain.
              // Lazily attach like collectionDoc does, so writes through this ref persist.
              collection: (collectionId: string) => {
                if (!d.collection) d.collection = {};
                if (!d.collection[collectionId]) d.collection[collectionId] = [];
                return createCollection(d.collection[collectionId]);
              },
            },
          };
        });
        return {
          get: () => Promise.resolve({
            size: docs.length,
            docs,
            empty: docs.length === 0,
            forEach: (f: (doc: any) => void) => docs.forEach(f),
          }),
          where: (field: string, op: string, value: any) => (
            makeQuery(rows.filter(({ d }) => matchesWhereClause(d, field, op, value)))
          ),
        };
      };
      return makeQuery(entries);
    },
  } as unknown as Firestore;
}

export const db = createDb();
export const bucket = {} as ReturnType<Storage['bucket']>;

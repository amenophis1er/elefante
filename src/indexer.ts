import type { DatabaseSync } from "node:sqlite";
import type { Memory, MemoryMeta, MemoryType, SearchResult } from "./types.js";
import { readAccess, snapshot, transaction, withIndex } from "./local-state.js";
import { listMemoryFiles, listMisplacedFiles, memoryToMeta, readMemory, readMemoryFile, touchMemory, type SkippedFile } from "./memory.js";

// --- Stop words ---

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from",
  "has", "he", "in", "is", "it", "its", "of", "on", "or", "she",
  "that", "the", "to", "was", "were", "will", "with", "this",
  "but", "they", "have", "had", "what", "when", "where", "who",
  "which", "how", "not", "no", "do", "does", "did", "can", "could",
  "would", "should", "may", "might", "shall", "must", "if", "then",
  "than", "so", "just", "about", "also", "been", "into", "more",
  "some", "such", "very", "only", "over", "own", "same", "out",
]);

// --- Stemmer (lightweight suffix stripping) ---

const SUFFIX_RULES: [string, string][] = [
  ["ience", ""],     // persistence → persist, resilience → resili
  ["ence", ""],      // persistence → persist (if ience didn't match)
  ["ance", ""],      // performance → perform
  ["ies", "y"],      // memories → memory, dependencies → dependency
  ["ves", "f"],      // halves → half
  ["ses", "s"],      // databases → database (keep trailing s for words ending in se)
  ["tion", ""],      // authentication → authentica
  ["sion", ""],      // permission → permis
  ["ment", ""],      // environment → environ
  ["ness", ""],      // staleness → stale
  ["able", ""],      // configurable → configur
  ["ible", ""],      // accessible → access
  ["ing", ""],       // testing → test
  ["ful", ""],       // powerful → power
  ["ous", ""],       // dangerous → danger
  ["ive", ""],       // recursive → recurs
  ["ly", ""],        // quickly → quick
  ["ed", ""],        // configured → configur
  ["er", ""],        // linter → lint
  ["es", ""],        // branches → branch
  ["s", ""],         // tests → test
];

export function stem(word: string): string {
  if (word.length < 4) return word;
  for (const [suffix, replacement] of SUFFIX_RULES) {
    if (word.endsWith(suffix) && word.length - suffix.length + replacement.length >= 3) {
      return word.slice(0, -suffix.length) + replacement;
    }
  }
  return word;
}

// --- Synonym dictionary ---

// A Map, because a plain object also "contains" inherited names such as "constructor"
const SYNONYMS = new Map<string, string[]>(Object.entries({
  db: ["database"],
  database: ["db"],
  auth: ["authentication", "authorization"],
  authentication: ["auth"],
  authorization: ["auth"],
  env: ["environment"],
  environment: ["env"],
  config: ["configuration"],
  configuration: ["config"],
  repo: ["repository"],
  repository: ["repo"],
  deps: ["dependencies"],
  dependencies: ["deps"],
  infra: ["infrastructure"],
  infrastructure: ["infra"],
  k8s: ["kubernetes"],
  kubernetes: ["k8s"],
  js: ["javascript"],
  javascript: ["js"],
  ts: ["typescript"],
  typescript: ["ts"],
  pkg: ["package"],
  fn: ["function"],
  func: ["function"],
  dir: ["directory"],
  err: ["error"],
  msg: ["message"],
  dev: ["development"],
  prod: ["production"],
  api: ["endpoint", "interface"],
}));

// --- Tokenizer ---

export function extractKeywords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w))
    .filter((v, i, a) => a.indexOf(v) === i);
}

/** Extract keywords with stemming applied */
function extractStemmedKeywords(text: string): string[] {
  const raw = extractKeywords(text);
  const stemmed = raw.map(stem);
  // Return unique union of raw + stemmed
  return [...new Set([...raw, ...stemmed])];
}

/** Expand a list of keywords with synonyms. Also expands raw query words (pre-filter) to catch short abbreviations like 'db'. */
function expandWithSynonyms(keywords: string[], rawQueryWords?: string[]): string[] {
  const expanded = new Set(keywords);
  // Also check raw query words for synonym matches (catches short words like 'db' that were filtered out)
  if (rawQueryWords) {
    for (const w of rawQueryWords) {
      const lower = w.toLowerCase();
      const syns = SYNONYMS.get(lower);
      if (syns) {
        expanded.add(lower);
        for (const s of syns) expanded.add(s);
      }
    }
  }
  for (const kw of keywords) {
    const syns = SYNONYMS.get(kw);
    if (syns) for (const s of syns) expanded.add(s);
  }
  return [...expanded];
}

export function extractTrigrams(text: string): string[] {
  const cleaned = text.toLowerCase().replace(/[^\w\s]/g, "").replace(/\s+/g, " ");
  const trigrams: Set<string> = new Set();
  const words = cleaned.split(" ").filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  for (const word of words) {
    for (let i = 0; i <= word.length - 3; i++) {
      trigrams.add(word.substring(i, i + 3));
    }
  }
  return [...trigrams];
}

// --- Index ---

/** Field weights for scoring */
const FIELD_WEIGHTS = { name: 10, tags: 8, description: 5, body: 1 };

/** Fuzzy matching: three-letter pieces of every word, from all fields */
const TRIGRAM_FIELD = "trigram";

function extractTerms(memory: Memory): Record<string, Iterable<string>> {
  const tags = memory.tags.map((tag) => tag.toLowerCase());
  const allText = [memory.name, memory.description ?? "", memory.tags.join(" "), memory.body].join(" ");
  return {
    name: extractStemmedKeywords(memory.name),
    description: extractStemmedKeywords(memory.description ?? ""),
    tags: new Set([...tags, ...tags.map(stem)]),
    body: extractStemmedKeywords(memory.body),
    [TRIGRAM_FIELD]: extractTrigrams(allText),
  };
}

/** Brings the index in line with the Markdown files, however they were changed. */
function refresh(db: DatabaseSync, everything = false): void {
  const files = listMemoryFiles();
  const rows = db.prepare("SELECT path, stamp FROM memories UNION ALL SELECT path, stamp FROM unreadable").all() as {
    path: string;
    stamp: string;
  }[];
  const indexed = new Map(rows.map((r) => [r.path, r.stamp]));

  const outdated = files.filter((f) => everything || indexed.get(f.path) !== f.stamp);
  const present = new Set(files.map((f) => f.path));
  const gone = [...indexed.keys()].filter((path) => !present.has(path));
  if (outdated.length === 0 && gone.length === 0) return;

  const unreadable: { path: string; stamp: string; reason: string }[] = [];
  const entries = outdated.flatMap(({ path, type, id, stamp }) => {
    try {
      const memory = readMemoryFile(path, type, id);
      return [{ path, stamp, meta: JSON.stringify(memoryToMeta(memory)), terms: extractTerms(memory) }];
    } catch (err) {
      unreadable.push({ path, stamp, reason: String((err as Error).cause ?? err) });
      return [];
    }
  });

  const deletePostings = db.prepare("DELETE FROM postings WHERE doc = (SELECT doc FROM memories WHERE path = ?)");
  const deleteMemory = db.prepare("DELETE FROM memories WHERE path = ?");
  const deleteUnreadable = db.prepare("DELETE FROM unreadable WHERE path = ?");
  const addUnreadable = db.prepare("INSERT OR REPLACE INTO unreadable (path, stamp, reason) VALUES (?, ?, ?)");
  const addMemory = db.prepare("INSERT INTO memories (path, stamp, meta) VALUES (?, ?, ?)");
  const addPosting = db.prepare("INSERT OR IGNORE INTO postings (term, field, doc) VALUES (?, ?, ?)");

  transaction(db, () => {
    if (everything) db.exec("DELETE FROM postings; DELETE FROM memories; DELETE FROM unreadable;");
    for (const path of [...gone, ...outdated.map((f) => f.path)]) {
      deletePostings.run(path);
      deleteMemory.run(path);
      deleteUnreadable.run(path);
    }
    for (const { path, stamp, reason } of unreadable) addUnreadable.run(path, stamp, reason);
    for (const { path, stamp, meta, terms } of entries) {
      const doc = addMemory.run(path, stamp, meta).lastInsertRowid;
      for (const [field, words] of Object.entries(terms)) {
        for (const word of words) addPosting.run(word, field, doc);
      }
    }
  });
}

/** Builds the index again from the Markdown files. Only needed if it is ever wrong. */
export async function rebuildIndex(): Promise<void> {
  withIndex((db) => refresh(db, true));
}

/** Files in the memory folders that are not used as memories, so nobody wonders where they are. */
export function listSkippedFiles(): SkippedFile[] {
  const skipped: SkippedFile[] = [];
  listMemoryFiles(skipped);
  const unreadable = withIndex((db) => {
    refresh(db);
    return db.prepare("SELECT path, reason FROM unreadable ORDER BY path").all() as unknown as SkippedFile[];
  });
  return [...skipped, ...listMisplacedFiles(), ...unreadable.map((file) => ({ ...file }))];
}

export function countMemories(): number {
  return withIndex((db) => {
    refresh(db);
    return (db.prepare("SELECT count(*) AS count FROM memories").get() as { count: number }).count;
  });
}

function loadMetas(db: DatabaseSync): Map<number, MemoryMeta> {
  const rows = db.prepare("SELECT doc, meta FROM memories ORDER BY doc").all() as { doc: number; meta: string }[];
  return new Map(rows.map((r) => [r.doc, JSON.parse(r.meta) as MemoryMeta]));
}

// --- BM25 scoring ---

function idf(docFreq: number, totalDocs: number): number {
  if (docFreq === 0 || totalDocs === 0) return 0;
  return Math.log((totalDocs - docFreq + 0.5) / (docFreq + 0.5) + 1);
}

// --- Search ---

export async function search(
  query: string,
  filters?: { type?: MemoryType; profile?: string },
  limit: number = 10
): Promise<SearchResult[]> {
  const queryWords = query.toLowerCase().replace(/[^\w\s-]/g, " ").split(/\s+/).filter(Boolean);
  const queryRaw = extractKeywords(query);
  const queryStemmed = queryRaw.map(stem);
  const queryExpanded = expandWithSynonyms([...new Set([...queryRaw, ...queryStemmed])], queryWords);
  const queryTrigrams = extractTrigrams(query);

  const { scores, metaMap } = withIndex((db) => {
    refresh(db);
    return snapshot(db, () => {
      const metas = loadMetas(db);
      const find = db.prepare("SELECT doc, field FROM postings WHERE term = ?");
      const matches = (term: string) =>
        (find.all(term) as { doc: number; field: string }[]).filter((m) => metas.has(m.doc));

      const scores = new Map<string, number>();
      const addScore = (doc: number, points: number) => {
        const { id } = metas.get(doc)!;
        scores.set(id, (scores.get(id) ?? 0) + points);
      };

      // Field-weighted keyword scoring with BM25 IDF
      for (const term of queryExpanded) {
        const found = matches(term).filter((m) => m.field !== TRIGRAM_FIELD);
        const termIdf = idf(new Set(found.map((m) => m.doc)).size, metas.size);
        for (const { doc, field } of found) {
          addScore(doc, termIdf * FIELD_WEIGHTS[field as keyof typeof FIELD_WEIGHTS]);
        }
      }

      // Trigram scoring (low weight, helps with fuzzy/prefix matching)
      for (const trigram of queryTrigrams) {
        for (const { doc, field } of matches(trigram)) {
          if (field === TRIGRAM_FIELD) addScore(doc, 0.3);
        }
      }

      return { scores, metaMap: new Map([...metas.values()].map((m) => [m.id, m])) };
    });
  });

  // Exact title match bonus
  const queryLower = query.toLowerCase().trim();

  for (const [id, meta] of metaMap) {
    if (!scores.has(id)) continue;
    const nameLower = meta.name.toLowerCase();
    if (nameLower === queryLower) {
      // Exact match
      scores.set(id, (scores.get(id) ?? 0) + 50);
    } else if (nameLower.includes(queryLower)) {
      // Substring match in title
      scores.set(id, (scores.get(id) ?? 0) + 20);
    }
  }

  // Phrase proximity bonus: if query has 2+ words, bonus when they appear in name/description
  if (queryRaw.length >= 2) {
    const phraseStr = queryRaw.join(" ");
    for (const [id, meta] of metaMap) {
      if (!scores.has(id)) continue;
      const nameLower = meta.name.toLowerCase();
      const descLower = (meta.description ?? "").toLowerCase();
      if (nameLower.includes(phraseStr)) {
        scores.set(id, (scores.get(id) ?? 0) + 15);
      } else if (descLower.includes(phraseStr)) {
        scores.set(id, (scores.get(id) ?? 0) + 8);
      }
    }
  }

  // Apply filters and boosts
  const nowMs = Date.now();
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
  const results: { id: string; score: number }[] = [];

  for (const [id, rawScore] of scores) {
    const meta = metaMap.get(id);
    if (!meta) continue;

    // Apply filters
    if (filters?.type && meta.type !== filters.type) continue;
    if (filters?.profile === "__global__") {
      if (meta.profile !== null) continue;
    } else if (filters?.profile) {
      if (meta.profile !== filters.profile && meta.profile !== null) continue;
    }

    // Recency boost
    const ageMs = nowMs - new Date(meta.updated_at).getTime();
    const recencyFactor = Math.min(1, Math.max(0, 1 - ageMs / thirtyDaysMs)); // a date can be in the future
    let score = rawScore * (1 + 0.1 * recencyFactor);

    // Importance boost
    score *= 1 + 0.05 * meta.importance;

    results.push({ id, score });
  }

  results.sort((a, b) => b.score - a.score);
  const topResults = results.slice(0, limit);

  const searchResults: SearchResult[] = [];
  for (const { id, score } of topResults) {
    const memory = readMemory(id);
    if (memory) {
      searchResults.push({ memory, score });
      touchMemory(id);
    }
  }

  return searchResults;
}

// --- List ---

export function listMemories(
  filters?: {
    type?: MemoryType;
    profile?: string;
    sort?: "updated" | "importance" | "created";
  },
  limit: number = 20,
  offset: number = 0
): MemoryMeta[] {
  const access = readAccess();
  let results = withIndex((db) => {
    refresh(db);
    return [...loadMetas(db).values()];
  }).map((m) => ({ ...m, ...access.get(m.id) }));

  if (filters?.type) {
    results = results.filter((m) => m.type === filters.type);
  }
  if (filters?.profile === "__global__") {
    results = results.filter((m) => m.profile === null);
  } else if (filters?.profile) {
    results = results.filter(
      (m) => m.profile === filters.profile || m.profile === null
    );
  }

  const sort = filters?.sort ?? "updated";
  results.sort((a, b) => {
    if (sort === "importance") return b.importance - a.importance;
    if (sort === "created") return b.created_at.localeCompare(a.created_at);
    return b.updated_at.localeCompare(a.updated_at);
  });

  return results.slice(offset, offset + limit);
}

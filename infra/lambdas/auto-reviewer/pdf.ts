// Pure-Node PDF text extraction for citation excerpts (issue #43896). No external packages: parse the object
// structure, inflate FlateDecode streams with a hard output cap, read ToUnicode CMaps, and interpret the content
// stream text operators (BT/ET, Tj, TJ, ', ", Td/TD/Tm/T*). Anything image-only or otherwise unextractable yields an
// explicit note so the reviewer never receives raw FlateDecode bytes as prompt text.
import { isMainThread, parentPort, workerData, Worker } from "node:worker_threads";
import { inflateSync } from "node:zlib";

/** Per-stream decompressed byte cap (also bounded by the total below). */
export const PDF_MAX_STREAM_BYTES = 4 * 1024 * 1024;
/** Total decompressed bytes across all streams in one PDF. */
export const PDF_MAX_TOTAL_DECOMPRESSED_BYTES = 16 * 1024 * 1024;
export const PDF_MAX_OBJECTS = 10_000;
export const PDF_MAX_PAGES = 500;
/** Full-text cap: enough for the full ~450k-char pinned SHRINCS security-analysis PDF (131 pages). */
export const PDF_MAX_TEXT_CHARS = 1_000_000;
export const PDF_MAX_CMAP_ENTRIES = 100_000;
export const PDF_MAX_CMAP_RANGES = 1024;
/** How long one PDF extraction may run in its worker before the caller gets the explicit fallback note. */
export const PDF_EXTRACTION_TIMEOUT_MS = 8_000;

export const PDF_UNEXTRACTABLE_NOTE =
  "[PDF text extraction unavailable: no extractable text was found (the PDF may be scanned or image-only). Cite a text source or supply the page text.]";
export const PDF_TIMEOUT_NOTE =
  `[PDF text extraction unavailable: extraction exceeded the safety time limit (${PDF_EXTRACTION_TIMEOUT_MS} ms).]`;

export interface PdfExtraction {
  text: string;
  pages: number;
  note?: string;
}

/** True when the path (or URL path) names a PDF file, ignoring query and fragment. */
export function isPdfPath(pathOrUrl: string): boolean {
  const clean = pathOrUrl.split(/[?#]/)[0] ?? "";
  return /\.pdf$/i.test(clean);
}

const PDF_HEADER_RE = /^%PDF-[12]\.\d(?:\r\n|\r|\n)/;
const PDF_STRUCTURE_RE = /(?:\bendobj\b|\bstartxref\b|%%EOF)/;

function isPdfDocumentText(text: string): boolean {
  if (!PDF_HEADER_RE.test(text)) return false;
  // Require real document structure, so a text/code file that merely mentions or starts with "%PDF-" is not
  // misclassified as a PDF and replaced by an extraction note.
  return PDF_STRUCTURE_RE.test(text);
}

/** True when the bytes begin with a real PDF header and document structure (not `%PDF-` text mentioned later). */
export function hasPdfMagic(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 1024))).toString("latin1");
  if (!PDF_HEADER_RE.test(head)) return false;
  const text = Buffer.from(bytes).toString("latin1");
  return PDF_STRUCTURE_RE.test(text);
}

/** True when text (as returned by a string fetch mock or leaky decode) is an undecoded PDF document. */
export function looksLikeRawPdfText(text: string): boolean {
  return isPdfDocumentText(text);
}

export function isPdfCitation(pathOrUrl: string, bytes: Uint8Array): boolean {
  return isPdfPath(pathOrUrl) || hasPdfMagic(bytes);
}

/** Decode a fetched citation body: PDFs are extracted, everything else is UTF-8. */
export function decodeCitationBytes(bytes: Uint8Array, pathOrUrl: string): string {
  if (!isPdfCitation(pathOrUrl, bytes)) return Buffer.from(bytes).toString("utf8");
  const extraction = extractPdfText(bytes);
  return withExtractionNote(extraction);
}

/** Decode a fetched citation body off the event loop (PDF extraction runs in a worker thread). */
export async function decodeCitationBytesAsync(
  bytes: Uint8Array,
  pathOrUrl: string,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
  if (!isPdfCitation(pathOrUrl, bytes)) return Buffer.from(bytes).toString("utf8");
  return withExtractionNote(await extractPdfTextAsync(bytes, opts));
}

/** Extract PDF text from a raw PDF string (defense in depth for callers that pass an undecoded body). */
export function extractPdfTextFromString(rawPdfText: string): string {
  return withExtractionNote(extractPdfText(Buffer.from(rawPdfText, "latin1")));
}

export async function extractPdfTextFromStringAsync(
  rawPdfText: string,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
  return withExtractionNote(await extractPdfTextAsync(Buffer.from(rawPdfText, "latin1"), opts));
}

function withExtractionNote(extraction: PdfExtraction): string {
  if (extraction.text.trim().length === 0) return extraction.note ?? PDF_UNEXTRACTABLE_NOTE;
  return extraction.note ? `${extraction.text}\n\n${extraction.note}` : extraction.text;
}

// ---------------------------------------------------------------- PDF structural parsing

interface PdfObject {
  num: number;
  dict: string;
  stream?: Buffer;
  value?: string;
}

interface DecodeState {
  totalDecompressed: number;
  bomb: boolean;
  truncated: boolean;
  unsupportedFilter: boolean;
  decodeErrors: number;
}

function isWsCode(code: number): boolean {
  return code === 0 || code === 9 || code === 10 || code === 12 || code === 13 || code === 32;
}

function isDelimiterCode(code: number): boolean {
  return (
    code === 40 || code === 41 || code === 60 || code === 62 || code === 91 || code === 93 ||
    code === 123 || code === 125 || code === 47 || code === 37
  );
}

function skipWsAndComments(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (isWsCode(code)) { i++; continue; }
    if (code === 37) {
      while (i < text.length && text.charCodeAt(i) !== 10 && text.charCodeAt(i) !== 13) i++;
      continue;
    }
    break;
  }
  return i;
}

function skipLiteralString(text: string, start: number): number {
  let i = start + 1;
  let depth = 1;
  while (i < text.length && depth > 0) {
    const ch = text[i++]!;
    if (ch === "\\") {
      if (text[i] === "\r" && text[i + 1] === "\n") i += 2;
      else if (i < text.length) i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
  }
  return i;
}

function skipHexString(text: string, start: number): number {
  const end = text.indexOf(">", start + 1);
  return end < 0 ? text.length : end + 1;
}

interface ScanBudget {
  remaining: number;
}

function findDictEnd(text: string, start: number, budget?: ScanBudget): number {
  if (!text.startsWith("<<", start)) return -1;
  let i = start;
  let depth = 0;
  while (i < text.length) {
    if (budget && --budget.remaining < 0) return -2;
    const ch = text[i]!;
    if (ch === "%") {
      while (i < text.length && text.charCodeAt(i) !== 10 && text.charCodeAt(i) !== 13) i++;
      continue;
    }
    if (ch === "(") {
      const next = skipLiteralString(text, i);
      if (budget) budget.remaining -= next - i;
      if (budget && budget.remaining < 0) return -2;
      i = next;
      continue;
    }
    if (ch === "<") {
      if (text[i + 1] === "<") { depth++; i += 2; continue; }
      const next = skipHexString(text, i);
      if (budget) budget.remaining -= next - i;
      if (budget && budget.remaining < 0) return -2;
      i = next;
      continue;
    }
    if (ch === ">" && text[i + 1] === ">") {
      depth--;
      i += 2;
      if (depth <= 0) return i;
      continue;
    }
    i++;
  }
  return -1;
}

/** Simple numeric objects (`N 0 obj 123 endobj`), used to resolve indirect `/Length` and similar references. */
function scanNumericValues(raw: string): Map<number, number> {
  const values = new Map<number, number>();
  const pattern = /(\d+)\s+\d+\s+obj\b\s*(\d+)\s*endobj\b/g;
  let count = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw)) !== null && count < PDF_MAX_OBJECTS * 4) {
    const value = Number(match[2]);
    if (Number.isSafeInteger(value) && value >= 0) {
      values.set(Number(match[1]), value);
      count++;
    }
  }
  return values;
}

function directStreamLength(dict: string, numeric: Map<number, number>): number | undefined {
  const match = /\/Length\s+(\d+)(?:\s+(\d+)\s+R\b)?/.exec(dict);
  if (!match) return undefined;
  const length = match[2] !== undefined ? numeric.get(Number(match[2])) : Number(match[1]);
  return length !== undefined && Number.isSafeInteger(length) && length >= 0 ? length : undefined;
}

function scanObjects(raw: string, buf: Buffer): { objects: Map<number, PdfObject>; truncated: boolean } {
  const objects = new Map<number, PdfObject>();
  const numeric = scanNumericValues(raw);
  // Bound total dictionary scanning even when a malformed document is full of unclosed "<<": the cost stays
  // linear in the input size instead of rescanning the tail once per object header.
  const budget: ScanBudget = { remaining: Math.max(1_000_000, Math.min(16_000_000, raw.length * 4)) };
  let truncated = false;
  let cursor = 0;
  const headerPattern = /(\d+)\s+(\d+)\s+obj\b/g;
  while (objects.size < PDF_MAX_OBJECTS) {
    headerPattern.lastIndex = cursor;
    const match = headerPattern.exec(raw);
    if (!match) break;
    const num = Number(match[1]);
    const headerEnd = match.index + match[0].length;
    let pos = skipWsAndComments(raw, headerEnd);
    if (raw.startsWith("<<", pos)) {
      const dictEnd = findDictEnd(raw, pos, budget);
      if (dictEnd === -2) { truncated = true; break; }
      if (dictEnd < 0) { cursor = headerEnd; continue; }
      const dict = raw.slice(pos, dictEnd);
      pos = skipWsAndComments(raw, dictEnd);
      let stream: Buffer | undefined;
      let afterObject = pos;
      if (raw.startsWith("stream", pos) && !/[A-Za-z0-9]/.test(raw[pos + 6] ?? "")) {
        let dataStart = pos + 6;
        if (raw[dataStart] === "\r" && raw[dataStart + 1] === "\n") dataStart += 2;
        else if (raw[dataStart] === "\n" || raw[dataStart] === "\r") dataStart += 1;
        else dataStart = skipWsAndComments(raw, dataStart);
        const length = directStreamLength(dict, numeric);
        let dataEnd = -1;
        let afterStream = -1;
        if (length !== undefined && dataStart + length <= buf.length) {
          const candidate = dataStart + length;
          const after = skipWsAndComments(raw, candidate);
          if (raw.startsWith("endstream", after)) {
            dataEnd = candidate;
            afterStream = after + "endstream".length;
          }
        }
        if (dataEnd < 0) {
          const endstream = raw.indexOf("endstream", dataStart);
          if (endstream < 0) {
            dataEnd = buf.length;
            afterStream = buf.length;
          } else {
            dataEnd = endstream;
            if (dataEnd > dataStart && raw[dataEnd - 1] === "\n") dataEnd--;
            if (dataEnd > dataStart && raw[dataEnd - 1] === "\r") dataEnd--;
            afterStream = endstream + "endstream".length;
          }
        }
        stream = buf.subarray(dataStart, Math.max(dataStart, dataEnd));
        afterObject = afterStream;
      }
      const endobj = raw.indexOf("endobj", afterObject);
      cursor = endobj >= 0 ? endobj + "endobj".length : afterObject;
      objects.set(num, { num, dict, ...(stream ? { stream } : {}) });
    } else {
      const endobj = raw.indexOf("endobj", pos);
      const value = raw.slice(pos, endobj >= 0 ? endobj : raw.length);
      cursor = endobj >= 0 ? endobj + "endobj".length : raw.length;
      objects.set(num, { num, dict: "", value });
    }
  }
  if (objects.size >= PDF_MAX_OBJECTS) truncated = true;
  return { objects, truncated };
}

/** Extract a top-level value (inline dictionary, array, name, or number/ref token) from a dictionary string. */
function dictValue(dict: string, key: string): string | undefined {
  if (!dict.startsWith("<<")) return undefined;
  let i = 2;
  const end = dict.length - 2;
  while (i < end) {
    i = skipWsAndComments(dict, i);
    if (i >= end) break;
    if (dict.charCodeAt(i) !== 47) { i = skipDictValue(dict, i); continue; }
    let nameEnd = i + 1;
    while (nameEnd < dict.length) {
      const code = dict.charCodeAt(nameEnd);
      if (isWsCode(code) || isDelimiterCode(code)) break;
      nameEnd++;
    }
    const name = dict.slice(i + 1, nameEnd);
    i = skipWsAndComments(dict, nameEnd);
    const valueStart = i;
    const valueEnd = skipDictValue(dict, valueStart);
    if (name === key) return dict.slice(valueStart, valueEnd);
    i = valueEnd;
  }
  return undefined;
}

function skipDictValue(dict: string, start: number, depth = 0): number {
  if (start >= dict.length) return dict.length;
  const ch = dict[start]!;
  if (ch === "<" && dict[start + 1] === "<") {
    const end = findDictEnd(dict, start);
    return end > 0 ? end : dict.length;
  }
  if (ch === "[") return skipArray(dict, start, depth + 1);
  if (ch === "(") return skipLiteralString(dict, start);
  if (ch === "<") return skipHexString(dict, start);
  if (ch === "/") {
    let i = start + 1;
    while (i < dict.length && !isWsCode(dict.charCodeAt(i)) && !isDelimiterCode(dict.charCodeAt(i))) i++;
    return i;
  }
  let i = start;
  while (i < dict.length && !isWsCode(dict.charCodeAt(i)) && !isDelimiterCode(dict.charCodeAt(i))) i++;
  return i === start ? start + 1 : i;
}

function skipArray(text: string, start: number, depth = 0): number {
  if (depth > 64) return text.length;
  let i = start + 1;
  while (i < text.length) {
    i = skipWsAndComments(text, i);
    if (i >= text.length) return text.length;
    const ch = text[i]!;
    if (ch === "]") return i + 1;
    if (ch === "(") { i = skipLiteralString(text, i); continue; }
    if (ch === "<" && text[i + 1] === "<") { const end = findDictEnd(text, i); i = end > 0 ? end : text.length; continue; }
    if (ch === "<") { i = skipHexString(text, i); continue; }
    if (ch === "[") { i = skipArray(text, i, depth + 1); continue; }
    i = skipDictValue(text, i, depth + 1);
  }
  return text.length;
}

function refFrom(dict: string, key: string): number | undefined {
  const match = new RegExp(`/${key}\\s+(\\d+)\\s+\\d+\\s+R\\b`).exec(dict);
  return match ? Number(match[1]) : undefined;
}

function refsFrom(dict: string, key: string): number[] {
  const arrayMatch = new RegExp(`/${key}\\s*\\[([^\\]]*)\\]`).exec(dict);
  if (arrayMatch) {
    return [...arrayMatch[1]!.matchAll(/(\d+)\s+\d+\s+R\b/g)].map((m) => Number(m[1]));
  }
  const ref = refFrom(dict, key);
  return ref === undefined ? [] : [ref];
}

function namesIn(text: string): string[] {
  return [...text.matchAll(/\/([A-Za-z0-9._-]+)/g)].map((m) => m[1]!);
}

/** `/Filter` names; resolves an indirect filter object (`/Filter 8 0 R`) and array filters (`[/FlateDecode]`). */
function filterNames(dict: string, objects: Map<number, PdfObject>): string[] {
  const match = /\/Filter\s*(\[[^\]]*\]|\d+\s+\d+\s+R\b|\/[A-Za-z0-9._-]+)/.exec(dict);
  if (!match) return [];
  const raw = match[1]!;
  const ref = /^(\d+)\s+\d+\s+R\b/.exec(raw);
  if (ref) {
    const target = objects.get(Number(ref[1]));
    if (!target) return [];
    const value = target.value ?? target.dict;
    if (!value.startsWith("/") && !value.startsWith("[")) return [];
    return namesIn(value);
  }
  return namesIn(raw);
}

function isTooLargeError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ERR_BUFFER_TOO_LARGE") return true;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" && /larger than|maxOutputLength|Cannot create a Buffer/i.test(message);
}

const PDF_MAX_OBJSTM_HEADER_BYTES = 256 * 1024;
const PDF_MAX_CMAP_ENTRY_CHARS = 256;
const PDF_MAX_CMAP_VALUE_BYTES = 2 * 1024 * 1024;

function expandObjectStreams(
  objects: Map<number, PdfObject>,
  decodeStream: (obj: PdfObject) => Buffer | undefined,
  state: DecodeState,
): void {
  const objectStreams = [...objects.values()].filter((obj) => /\/Type\s*\/ObjStm\b/.test(obj.dict));
  for (const obj of objectStreams) {
    if (objects.size >= PDF_MAX_OBJECTS) { state.truncated = true; break; }
    const stream = decodeStream(obj);
    if (!stream) continue;
    const text = stream.toString("latin1");
    const countMatch = /\/N\s+(\d+)/.exec(obj.dict);
    const firstMatch = /\/First\s+(\d+)/.exec(obj.dict);
    const count = countMatch ? Number(countMatch[1]) : 0;
    const first = firstMatch ? Number(firstMatch[1]) : 0;
    if (!Number.isFinite(count) || !Number.isFinite(first) || count <= 0 || first <= 0 || first > text.length) continue;
    const remainingObjects = Math.max(0, PDF_MAX_OBJECTS - objects.size);
    const maxPairs = Math.min(count, remainingObjects);
    if (maxPairs <= 0) { state.truncated = true; break; }
    // Collect at most maxPairs + 1 pairs lazily (one extra for nextStart) without materializing all regex matches.
    const headerSlice = text.slice(0, Math.min(first, PDF_MAX_OBJSTM_HEADER_BYTES));
    const pairs: Array<[number, number]> = [];
    const pairRe = /(\d+)\s+(\d+)/g;
    let pm: RegExpExecArray | null;
    while (pairs.length <= maxPairs && (pm = pairRe.exec(headerSlice)) !== null) {
      pairs.push([Number(pm[1]), Number(pm[2])]);
    }
    const limit = Math.min(maxPairs, pairs.length);
    for (let k = 0; k < limit; k++) {
      if (objects.size >= PDF_MAX_OBJECTS) { state.truncated = true; break; }
      const num = pairs[k]![0];
      const offset = pairs[k]![1];
      if (objects.has(num)) continue;
      const start = first + offset;
      const nextStart = k + 1 < pairs.length ? first + pairs[k + 1]![1] : text.length;
      if (start < 0 || start >= text.length) continue;
      const body = text.slice(start, Math.max(start, Math.min(text.length, nextStart))).trim();
      if (body.startsWith("<<")) {
        const end = findDictEnd(body, 0);
        objects.set(num, { num, dict: end > 0 ? body.slice(0, end) : body });
      } else {
        objects.set(num, { num, dict: "", value: body });
      }
    }
  }
}

// ---------------------------------------------------------------- ToUnicode CMaps and fonts

interface CMapRange {
  width: number;
  low: number;
  high: number;
}

interface PdfCMap {
  ranges: CMapRange[];
  widths: number[];
  entries: Map<string, string>;
}

interface FontInfo {
  cmap?: PdfCMap;
  identity16?: boolean;
}

type CMapToken = { kind: "hex"; hex: string } | { kind: "lbracket" } | { kind: "rbracket" };

function normalizeHex(hex: string): string {
  const lower = hex.replace(/[^0-9A-Fa-f]/g, "").toLowerCase();
  return lower.length % 2 === 1 ? `${lower}0` : lower;
}

function cmapTokens(text: string): CMapToken[] {
  const tokens: CMapToken[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "<") {
      if (text[i + 1] === "<") { i += 2; continue; }
      let j = i + 1;
      let hex = "";
      while (j < text.length && text[j] !== ">") {
        const c = text[j]!;
        if (/[0-9A-Fa-f]/.test(c)) hex += c;
        j++;
      }
      tokens.push({ kind: "hex", hex: normalizeHex(hex) });
      i = j + 1;
    } else if (ch === "[") {
      tokens.push({ kind: "lbracket" });
      i++;
    } else if (ch === "]") {
      tokens.push({ kind: "rbracket" });
      i++;
    } else {
      i++;
    }
  }
  return tokens;
}

function hexToCode(hex: string): number | undefined {
  if (hex.length === 0 || hex.length > 8) return undefined;
  const code = Number.parseInt(hex, 16);
  return Number.isSafeInteger(code) ? code : undefined;
}

function hexToUtf16Units(hex: string): number[] {
  const bytes = Buffer.from(hex, "hex");
  const units: number[] = [];
  for (let i = 0; i + 1 < bytes.length; i += 2) units.push((bytes[i]! << 8) | bytes[i + 1]!);
  return units;
}

function unitsToString(units: number[]): string {
  let out = "";
  for (const unit of units) out += String.fromCharCode(unit & 0xffff);
  return out;
}

function hexToUtf16String(hex: string): string {
  return unitsToString(hexToUtf16Units(hex));
}

function incrementUnits(base: number[], offset: number): string {
  if (base.length === 0) return "";
  const copy = base.slice();
  copy[copy.length - 1] = (copy[copy.length - 1]! + offset) & 0xffff;
  return unitsToString(copy);
}

function parseCMap(raw: string): PdfCMap {
  const ranges: CMapRange[] = [];
  const entries = new Map<string, string>();
  const widths = new Set<number>();
  let totalValueBytes = 0;
  const addEntry = (width: number, code: number, value: string): boolean => {
    if (entries.size >= PDF_MAX_CMAP_ENTRIES || totalValueBytes >= PDF_MAX_CMAP_VALUE_BYTES) return false;
    const clipped = value.length > PDF_MAX_CMAP_ENTRY_CHARS ? value.slice(0, PDF_MAX_CMAP_ENTRY_CHARS) : value;
    const bytes = clipped.length * 2;
    if (totalValueBytes + bytes > PDF_MAX_CMAP_VALUE_BYTES) return false;
    totalValueBytes += bytes;
    entries.set(`${width}:${code}`, clipped);
    return true;
  };

  for (const block of raw.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    const tokens = cmapTokens(block[1]!);
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const lo = tokens[i]!;
      const hi = tokens[i + 1]!;
      if (lo.kind !== "hex" || hi.kind !== "hex" || lo.hex.length === 0 || lo.hex.length !== hi.hex.length) continue;
      const low = hexToCode(lo.hex);
      const high = hexToCode(hi.hex);
      if (low === undefined || high === undefined) continue;
      const width = lo.hex.length / 2;
      if (ranges.length >= PDF_MAX_CMAP_RANGES) break;
      ranges.push({ width, low, high });
      widths.add(width);
    }
  }

  for (const block of raw.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    const tokens = cmapTokens(block[1]!);
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const src = tokens[i]!;
      const dst = tokens[i + 1]!;
      if (src.kind !== "hex" || dst.kind !== "hex" || src.hex.length === 0) continue;
      const code = hexToCode(src.hex);
      if (code === undefined) continue;
      const width = src.hex.length / 2;
      addEntry(width, code, hexToUtf16String(dst.hex));
    }
  }

  for (const block of raw.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const tokens = cmapTokens(block[1]!);
    let i = 0;
    while (i + 2 < tokens.length) {
      const lo = tokens[i]!;
      const hi = tokens[i + 1]!;
      if (lo.kind !== "hex" || hi.kind !== "hex") { i++; continue; }
      const low = hexToCode(lo.hex);
      const high = hexToCode(hi.hex);
      if (low === undefined || high === undefined || lo.hex.length === 0) { i += 2; continue; }
      const width = lo.hex.length / 2;
      const dst = tokens[i + 2]!;
      if (dst.kind === "hex") {
        // Bound destination hex length before UTF-16 expansion so bfrange cannot amplify memory.
        const boundedHex = dst.hex.length > PDF_MAX_CMAP_ENTRY_CHARS * 4 ? dst.hex.slice(0, PDF_MAX_CMAP_ENTRY_CHARS * 4) : dst.hex;
        const base = hexToUtf16Units(boundedHex);
        const cappedHigh = Math.min(high, low + 65_535);
        for (let code = low; code <= cappedHigh; code++) {
          if (!addEntry(width, code, incrementUnits(base, code - low))) break;
        }
        i += 3;
      } else if (dst.kind === "lbracket") {
        i += 3;
        let index = 0;
        while (i < tokens.length && tokens[i]!.kind === "hex") {
          const value = tokens[i]!;
          if (value.kind === "hex" && low + index <= high) {
            addEntry(width, low + index, hexToUtf16String(value.hex));
          }
          index++;
          i++;
        }
        if (tokens[i]?.kind === "rbracket") i++;
      } else {
        i += 2;
      }
    }
  }

  return { ranges, widths: [...widths].sort((a, b) => a - b), entries };
}

function decodeWithCMap(bytes: Uint8Array, cmap: PdfCMap): string {
  const widths = cmap.widths.length > 0 ? cmap.widths : [1];
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    let consumed = false;
    for (const width of widths) {
      if (i + width > bytes.length) continue;
      let code = 0;
      for (let k = 0; k < width; k++) code = code * 256 + (bytes[i + k] ?? 0);
      const inRange = cmap.ranges.some((r) => r.width === width && code >= r.low && code <= r.high);
      const mapped = cmap.entries.get(`${width}:${code}`);
      if (mapped !== undefined) {
        out += mapped;
        i += width;
        consumed = true;
        break;
      }
      if (inRange) {
        i += width;
        consumed = true;
        break;
      }
    }
    if (!consumed) {
      out += String.fromCharCode(bytes[i]!);
      i++;
    }
  }
  return out;
}

function decodeTextBytes(bytes: number[], font: FontInfo | undefined): string {
  const data = Uint8Array.from(bytes);
  if (font?.cmap) return decodeWithCMap(data, font.cmap);
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
    const units: number[] = [];
    for (let i = 2; i + 1 < data.length; i += 2) units.push((data[i]! << 8) | data[i + 1]!);
    return unitsToString(units);
  }
  if (font?.identity16) {
    const units: number[] = [];
    for (let i = 0; i + 1 < data.length; i += 2) units.push((data[i]! << 8) | data[i + 1]!);
    if (data.length % 2 === 1) units.push(data[data.length - 1]!);
    return unitsToString(units);
  }
  return Buffer.from(data).toString("latin1");
}

function fontInfo(
  dict: string,
  objects: Map<number, PdfObject>,
  decodeStream: (obj: PdfObject) => Buffer | undefined,
  cmapCache?: Map<number, PdfCMap | null>,
): FontInfo {
  const info: FontInfo = {};
  const toUnicodeRef = refFrom(dict, "ToUnicode");
  if (toUnicodeRef !== undefined) {
    const cmapObj = objects.get(toUnicodeRef);
    if (cmapObj) {
      const cached = cmapCache?.get(cmapObj.num);
      if (cached !== undefined) {
        if (cached) info.cmap = cached;
      } else {
        const stream = decodeStream(cmapObj);
        let cmap: PdfCMap | null = null;
        if (stream) {
          const parsed = parseCMap(stream.toString("latin1"));
          if (parsed.entries.size > 0 || parsed.ranges.length > 0) cmap = parsed;
        }
        cmapCache?.set(cmapObj.num, cmap);
        if (cmap) info.cmap = cmap;
      }
    }
  }
  if (/\/Subtype\s*\/Type0\b/.test(dict) && /\/Encoding\s*\/(?:Identity-[HV]|Uni[A-Za-z0-9-]+-UCS2|Uni[A-Za-z0-9-]+-UTF16)/.test(dict)) {
    info.identity16 = true;
  }
  if (info.cmap && info.identity16) {
    // A ToUnicode map takes precedence over the raw Identity-H interpretation.
    info.identity16 = undefined;
  }
  return info;
}

function decodePdfName(name: string): string {
  return name.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function resolveDict(
  objects: Map<number, PdfObject>,
  dict: string,
  key: string,
): string | undefined {
  const ref = refFrom(dict, key);
  if (ref !== undefined) {
    const obj = objects.get(ref);
    if (obj) return obj.dict;
  }
  const value = dictValue(dict, key);
  return value?.startsWith("<<") ? value : undefined;
}

function fontsFor(
  resources: string | undefined,
  objects: Map<number, PdfObject>,
  decodeStream: (obj: PdfObject) => Buffer | undefined,
  fontCache?: Map<number, FontInfo>,
  cmapCache?: Map<number, PdfCMap | null>,
): Map<string, FontInfo> {
  const fonts = new Map<string, FontInfo>();
  if (!resources) return fonts;
  const fontDict = resolveDict(objects, resources, "Font");
  if (!fontDict) return fonts;
  for (const match of fontDict.matchAll(/\/([A-Za-z0-9._+#-]+)\s+(\d+)\s+\d+\s+R\b/g)) {
    const num = Number(match[2]);
    const font = objects.get(num);
    if (!font) continue;
    let info = fontCache?.get(num);
    if (!info) {
      info = fontInfo(font.dict, objects, decodeStream, cmapCache);
      fontCache?.set(num, info);
    }
    fonts.set(decodePdfName(match[1]!), info);
  }
  return fonts;
}

// ---------------------------------------------------------------- page tree

interface PageInfo {
  dict: string;
  resources?: string;
}

function collectPages(objects: Map<number, PdfObject>): PageInfo[] {
  const pages: PageInfo[] = [];
  const visited = new Set<number>();
  const catalog = [...objects.values()].find((obj) => /\/Type\s*\/Catalog\b/.test(obj.dict));
  const pagesRef = catalog ? refFrom(catalog.dict, "Pages") : undefined;
  const visit = (num: number, inheritedResources: string | undefined, depth: number) => {
    if (pages.length >= PDF_MAX_PAGES || visited.has(num) || depth > 64) return;
    visited.add(num);
    const obj = objects.get(num);
    if (!obj || !obj.dict) return;
    const ownResources = resolveDict(objects, obj.dict, "Resources");
    const resources = ownResources ?? inheritedResources;
    const type = /\/Type\s*\/([A-Za-z0-9]+)/.exec(obj.dict)?.[1];
    if (type === "Pages") {
      const kids = refsFrom(obj.dict, "Kids");
      for (const kid of kids) visit(kid, resources, depth + 1);
    } else if (type === "Page") {
      pages.push({ dict: obj.dict, ...(resources ? { resources } : {}) });
    }
  };
  if (pagesRef !== undefined) visit(pagesRef, undefined, 0);
  if (pages.length === 0) {
    const fallback = [...objects.values()]
      .filter((obj) => /\/Type\s*\/Page\b/.test(obj.dict))
      .sort((a, b) => a.num - b.num)
      .slice(0, PDF_MAX_PAGES);
    for (const obj of fallback) {
      const resources = resolveDict(objects, obj.dict, "Resources");
      pages.push({ dict: obj.dict, ...(resources ? { resources } : {}) });
    }
  }
  return pages;
}

// ---------------------------------------------------------------- content stream text operators

type Operand =
  | { kind: "string"; bytes: number[] }
  | { kind: "number"; value: number }
  | { kind: "name"; value: string }
  | { kind: "array"; items: Operand[] }
  | { kind: "other" };

interface ParseResult<T> {
  value: T;
  next: number;
}

function parseLiteralString(text: string, start: number): ParseResult<number[]> {
  const bytes: number[] = [];
  let i = start + 1;
  let depth = 1;
  while (i < text.length && depth > 0) {
    const ch = text[i++]!;
    if (ch === "\\") {
      if (i >= text.length) break;
      const esc = text[i++]!;
      switch (esc) {
        case "n": bytes.push(10); break;
        case "r": bytes.push(13); break;
        case "t": bytes.push(9); break;
        case "b": bytes.push(8); break;
        case "f": bytes.push(12); break;
        case "(": bytes.push(40); break;
        case ")": bytes.push(41); break;
        case "\\": bytes.push(92); break;
        case "\r":
          if (text[i] === "\n") i++;
          break;
        case "\n":
          break;
        default:
          if (esc >= "0" && esc <= "7") {
            let octal = esc;
            for (let k = 0; k < 2 && i < text.length && text[i]! >= "0" && text[i]! <= "7"; k++) {
              octal += text[i++]!;
            }
            bytes.push(Number.parseInt(octal, 8) & 0xff);
          } else {
            bytes.push(esc.charCodeAt(0));
          }
      }
      continue;
    }
    if (ch === "(") {
      depth++;
      bytes.push(40);
      continue;
    }
    if (ch === ")") {
      depth--;
      if (depth > 0) bytes.push(41);
      continue;
    }
    bytes.push(ch.charCodeAt(0));
  }
  return { value: bytes, next: i };
}

function parseHexString(text: string, start: number): ParseResult<number[]> {
  let i = start + 1;
  let hex = "";
  while (i < text.length && text[i] !== ">") {
    const ch = text[i]!;
    if (/[0-9A-Fa-f]/.test(ch)) hex += ch;
    i++;
  }
  if (i < text.length) i++;
  if (hex.length % 2 === 1) hex += "0";
  const bytes: number[] = [];
  for (let k = 0; k + 1 < hex.length; k += 2) bytes.push(Number.parseInt(hex.slice(k, k + 2), 16));
  return { value: bytes, next: i };
}

function parseName(text: string, start: number): ParseResult<string> {
  let i = start + 1;
  let raw = "";
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (isWsCode(code) || isDelimiterCode(code)) break;
    raw += text[i]!;
    i++;
  }
  return { value: decodePdfName(raw), next: i };
}

function parseNumberToken(text: string, start: number): ParseResult<number> | undefined {
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if ((ch >= "0" && ch <= "9") || ch === "+" || ch === "-" || ch === ".") i++;
    else break;
  }
  if (i === start) return undefined;
  const value = Number(text.slice(start, i));
  if (!Number.isFinite(value)) return { value: 0, next: i };
  return { value, next: i };
}

function parseArrayOperand(text: string, start: number, depth = 0): ParseResult<Operand> {
  if (depth > 64) return { value: { kind: "other" }, next: text.length };
  const items: Operand[] = [];
  let i = start;
  while (i < text.length) {
    i = skipWsAndComments(text, i);
    if (i >= text.length) break;
    const ch = text[i]!;
    if (ch === "]") return { value: { kind: "array", items }, next: i + 1 };
    if (ch === "(") {
      const parsed = parseLiteralString(text, i);
      items.push({ kind: "string", bytes: parsed.value });
      i = parsed.next;
    } else if (ch === "<") {
      if (text[i + 1] === "<") {
        const end = findDictEnd(text, i);
        i = end > 0 ? end : text.length;
        items.push({ kind: "other" });
      } else {
        const parsed = parseHexString(text, i);
        items.push({ kind: "string", bytes: parsed.value });
        i = parsed.next;
      }
    } else if (ch === "[") {
      const nested = parseArrayOperand(text, i + 1, depth + 1);
      items.push(nested.value);
      i = nested.next;
    } else if (ch === "/") {
      const parsed = parseName(text, i);
      items.push({ kind: "name", value: parsed.value });
      i = parsed.next;
    } else if (ch === "+" || ch === "-" || ch === "." || (ch >= "0" && ch <= "9")) {
      const parsed = parseNumberToken(text, i);
      if (parsed) {
        items.push({ kind: "number", value: parsed.value });
        i = parsed.next;
      } else {
        i++;
      }
    } else {
      i++;
    }
  }
  return { value: { kind: "array", items }, next: i };
}

function numberAt(operands: Operand[], index: number): number | undefined {
  if (index < 0) return undefined;
  const op = operands[index];
  return op?.kind === "number" ? op.value : undefined;
}

function lastString(operands: Operand[]): number[] | undefined {
  for (let i = operands.length - 1; i >= 0; i--) {
    const op = operands[i]!;
    if (op.kind === "string") return op.bytes;
  }
  return undefined;
}

function extractContentText(content: string, fonts: Map<string, FontInfo>, limit: number): string {
  let out = "";
  let currentFont: FontInfo | undefined;
  let hasTm = false;
  let lastX = 0;
  let lastY = 0;

  const append = (text: string) => {
    if (!text || out.length >= limit) return;
    let clean = "";
    for (let k = 0; k < text.length; k++) {
      const code = text.charCodeAt(k);
      if (code === 9 || code === 10 || code === 13 || code >= 32) {
        if (code !== 127) clean += text[k]!;
      }
    }
    if (!clean) return;
    out += clean.slice(0, Math.max(0, limit - out.length));
  };
  const newline = () => {
    if (out.length === 0 || out.endsWith("\n")) return;
    if (out.length < limit) out += "\n";
  };
  const space = () => {
    if (out.length === 0 || /\s$/.test(out)) return;
    if (out.length < limit) out += " ";
  };

  const interpret = (op: string, operands: Operand[]) => {
    switch (op) {
      case "BT":
        hasTm = false;
        break;
      case "ET":
        newline();
        break;
      case "Tf": {
        const nameOp = operands[operands.length - 2];
        if (nameOp?.kind === "name") currentFont = fonts.get(nameOp.value);
        break;
      }
      case "Td":
      case "TD": {
        const ty = numberAt(operands, operands.length - 1);
        const tx = numberAt(operands, operands.length - 2);
        if (ty !== undefined && ty !== 0) newline();
        else if (tx !== undefined && tx !== 0) space();
        break;
      }
      case "Tm": {
        const x = numberAt(operands, operands.length - 2);
        const y = numberAt(operands, operands.length - 1);
        if (hasTm) {
          if (x !== undefined && y !== undefined && y !== lastY) newline();
          else if (x !== undefined && x !== lastX) space();
        }
        if (x !== undefined) lastX = x;
        if (y !== undefined) lastY = y;
        hasTm = true;
        break;
      }
      case "T*":
        newline();
        break;
      case "Tj": {
        const bytes = lastString(operands);
        if (bytes) append(decodeTextBytes(bytes, currentFont));
        break;
      }
      case "TJ": {
        const array = operands[operands.length - 1];
        if (array?.kind === "array") {
          for (const item of array.items) {
            if (item.kind === "string") append(decodeTextBytes(item.bytes, currentFont));
            else if (item.kind === "number" && item.value < -100) space();
          }
        }
        break;
      }
      case "'": {
        newline();
        const bytes = lastString(operands);
        if (bytes) append(decodeTextBytes(bytes, currentFont));
        break;
      }
      case '"': {
        newline();
        const bytes = lastString(operands);
        if (bytes) append(decodeTextBytes(bytes, currentFont));
        break;
      }
      default:
        break;
    }
  };

  let i = 0;
  let operands: Operand[] = [];
  while (i < content.length && out.length < limit) {
    i = skipWsAndComments(content, i);
    if (i >= content.length) break;
    const ch = content[i]!;
    if (ch === "(") {
      const parsed = parseLiteralString(content, i);
      operands.push({ kind: "string", bytes: parsed.value });
      i = parsed.next;
      continue;
    }
    if (ch === "<") {
      if (content[i + 1] === "<") {
        const end = findDictEnd(content, i);
        i = end > 0 ? end : content.length;
        operands.push({ kind: "other" });
      } else {
        const parsed = parseHexString(content, i);
        operands.push({ kind: "string", bytes: parsed.value });
        i = parsed.next;
      }
      continue;
    }
    if (ch === "[") {
      const parsed = parseArrayOperand(content, i + 1);
      operands.push(parsed.value);
      i = parsed.next;
      continue;
    }
    if (ch === "/") {
      const parsed = parseName(content, i);
      operands.push({ kind: "name", value: parsed.value });
      i = parsed.next;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "." || (ch >= "0" && ch <= "9")) {
      const parsed = parseNumberToken(content, i);
      if (parsed) {
        operands.push({ kind: "number", value: parsed.value });
        i = parsed.next;
        continue;
      }
    }
    if (isDelimiterCode(content.charCodeAt(i)) || ch === "]" || ch === ")" || ch === ">") {
      i++;
      continue;
    }
    let j = i;
    while (j < content.length) {
      const code = content.charCodeAt(j);
      if (isWsCode(code) || isDelimiterCode(code)) break;
      j++;
    }
    if (j === i) {
      i++;
      continue;
    }
    const token = content.slice(i, j);
    i = j;
    if (/^[A-Za-z*'"]+$/.test(token)) interpret(token, operands);
    operands = [];
  }
  return out;
}

function sanitizePageText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------------------------------------------------------------- stream filters

function decodeAsciiHex(data: Buffer): Buffer | undefined {
  let hex = "";
  for (const byte of data) {
    if (byte === 62) break; // >
    if ((byte >= 48 && byte <= 57) || (byte >= 65 && byte <= 70) || (byte >= 97 && byte <= 102)) hex += String.fromCharCode(byte);
  }
  if (hex.length % 2 === 1) hex += "0";
  return Buffer.from(hex, "hex");
}

function decodeAscii85(data: Buffer): Buffer | undefined {
  const out: number[] = [];
  let group: number[] = [];
  const flush = (count: number) => {
    if (group.length === 0) return;
    let value = 0;
    for (let i = 0; i < 5; i++) value = value * 85 + (group[i] ?? 84);
    for (let i = 0; i < count - 1; i++) out.push(Math.floor(value / 256 ** (3 - i)) & 0xff);
    group = [];
  };
  for (let i = 0; i < data.length; i++) {
    const byte = data[i]!;
    if (byte === 126 && data[i + 1] === 62) break; // ~>
    if (isWsCode(byte)) continue;
    if (byte === 122 && group.length === 0) { out.push(0, 0, 0, 0); continue; }
    if (byte < 33 || byte > 117) return undefined;
    group.push(byte - 33);
    if (group.length === 5) flush(5);
  }
  if (group.length > 0) flush(group.length);
  return Buffer.from(out);
}

function decodeFilterChain(data: Buffer, filters: string[], state: DecodeState): Buffer | undefined {
  let current = data;
  for (const filter of filters) {
    if (filter === "ASCIIHexDecode" || filter === "AHx") {
      const decoded = decodeAsciiHex(current);
      if (!decoded || decoded.length > PDF_MAX_STREAM_BYTES) { state.bomb = true; return undefined; }
      state.totalDecompressed += decoded.length;
      if (state.totalDecompressed > PDF_MAX_TOTAL_DECOMPRESSED_BYTES) { state.bomb = true; return undefined; }
      current = decoded;
    } else if (filter === "ASCII85Decode" || filter === "A85") {
      const decoded = decodeAscii85(current);
      if (!decoded || decoded.length > PDF_MAX_STREAM_BYTES) { state.bomb = true; return undefined; }
      state.totalDecompressed += decoded.length;
      if (state.totalDecompressed > PDF_MAX_TOTAL_DECOMPRESSED_BYTES) { state.bomb = true; return undefined; }
      current = decoded;
    } else if (filter === "FlateDecode" || filter === "Fl") {
      const remaining = Math.min(PDF_MAX_STREAM_BYTES, PDF_MAX_TOTAL_DECOMPRESSED_BYTES - state.totalDecompressed);
      if (remaining <= 0) { state.bomb = true; return undefined; }
      try {
        const inflated = inflateSync(current, { maxOutputLength: remaining });
        state.totalDecompressed += inflated.length;
        current = inflated;
      } catch (error) {
        if (isTooLargeError(error)) state.bomb = true;
        else state.decodeErrors++;
        return undefined;
      }
    } else {
      state.unsupportedFilter = true;
      return undefined;
    }
  }
  return current;
}

// ---------------------------------------------------------------- extraction entry point

export function extractPdfText(input: Uint8Array): PdfExtraction {
  const buf = Buffer.from(input);
  const raw = buf.toString("latin1");
  const state: DecodeState = {
    totalDecompressed: 0,
    bomb: false,
    truncated: false,
    unsupportedFilter: false,
    decodeErrors: 0,
  };
  const { objects, truncated } = scanObjects(raw, buf);
  if (truncated) state.truncated = true;

  const decodedCache = new Map<number, Buffer | null>();
  const decodeStream = (obj: PdfObject): Buffer | undefined => {
    if (!obj.stream) return undefined;
    const cached = decodedCache.get(obj.num);
    if (cached === null) return undefined;
    if (cached !== undefined) return cached;
    const cache = (value: Buffer | undefined): Buffer | undefined => {
      decodedCache.set(obj.num, value ?? null);
      return value;
    };
    const filters = filterNames(obj.dict, objects);
    if (filters.length === 0) {
      if (state.totalDecompressed + obj.stream.length > PDF_MAX_TOTAL_DECOMPRESSED_BYTES) {
        state.bomb = true;
        return cache(undefined);
      }
      state.totalDecompressed += obj.stream.length;
      return cache(Buffer.from(obj.stream));
    }
    return cache(decodeFilterChain(obj.stream, filters, state));
  };

  expandObjectStreams(objects, decodeStream, state);

  const pages = collectPages(objects);
  const pageTexts: string[] = [];
  const resourceFonts = new Map<string, Map<string, FontInfo>>();
  const fontCache = new Map<number, FontInfo>();
  const cmapCache = new Map<number, PdfCMap | null>();
  let textTruncated = false;
  let totalChars = 0;
  for (let index = 0; index < pages.length && index < PDF_MAX_PAGES; index++) {
    const page = pages[index]!;
    const resourceKey = page.resources ?? "";
    let fonts = resourceFonts.get(resourceKey);
    if (!fonts) {
      fonts = fontsFor(page.resources, objects, decodeStream, fontCache, cmapCache);
      resourceFonts.set(resourceKey, fonts);
    }
    const contentsRefs = refsFrom(page.dict, "Contents");
    const pieces: string[] = [];
    for (const ref of contentsRefs) {
      const contentObj = objects.get(ref);
      if (!contentObj) continue;
      const bytes = decodeStream(contentObj);
      if (!bytes) continue;
      const remainingChars = PDF_MAX_TEXT_CHARS - totalChars - pieces.reduce((sum, piece) => sum + piece.length, 0);
      if (remainingChars <= 0) { textTruncated = true; break; }
      const piece = extractContentText(bytes.toString("latin1"), fonts, remainingChars);
      if (piece.length >= remainingChars) textTruncated = true;
      if (piece) pieces.push(piece);
    }
    const text = sanitizePageText(pieces.join("\n"));
    totalChars += text.length;
    pageTexts.push(text);
    if (totalChars >= PDF_MAX_TEXT_CHARS) {
      textTruncated = true;
      break;
    }
  }

  const notes: string[] = [];
  const hasText = pageTexts.some((text) => text.trim().length > 0);
  if (!hasText) {
    if (state.bomb) {
      return {
        text: "",
        pages: pageTexts.length,
        note:
          "[PDF text extraction unavailable: a compressed stream exceeded the decompression safety limit " +
          `(${PDF_MAX_STREAM_BYTES} bytes per stream / ${PDF_MAX_TOTAL_DECOMPRESSED_BYTES} bytes total).]`,
      };
    }
    if (state.truncated) {
      return {
        text: "",
        pages: pageTexts.length,
        note: `[PDF text extraction unavailable: the document exceeded the parser limit of ${PDF_MAX_OBJECTS} objects.]`,
      };
    }
    if (state.unsupportedFilter) {
      return {
        text: "",
        pages: pageTexts.length,
        note: "[PDF text extraction unavailable: the PDF uses an unsupported stream filter.]",
      };
    }
    return { text: "", pages: pageTexts.length, note: PDF_UNEXTRACTABLE_NOTE };
  }

  let body = pageTexts
    .map((text, index) => `--- Page ${index + 1} ---\n${text || "[no extractable text on this page]"}`)
    .join("\n\n");
  if (body.length > PDF_MAX_TEXT_CHARS) {
    body = body.slice(0, PDF_MAX_TEXT_CHARS);
    textTruncated = true;
  }
  if (textTruncated) notes.push(`[PDF text truncated to ${PDF_MAX_TEXT_CHARS} characters]`);
  if (state.bomb) notes.push("[PDF decompression limit reached; some compressed streams were skipped]");
  if (state.truncated) notes.push(`[PDF parser limit reached at ${PDF_MAX_OBJECTS} objects]`);
  if (state.unsupportedFilter) notes.push("[PDF contains an unsupported stream filter; some streams were skipped]");
  return {
    text: body,
    pages: pageTexts.length,
    ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
  };
}

// ---------------------------------------------------------------- off-thread extraction

const WORKER_FLAG = "__shrincsPdfWorker";

function extractionFailureNote(): string {
  return "[PDF text extraction unavailable: the PDF could not be decoded.]";
}

/** Extract PDF text in a worker thread so CPU-heavy or malformed PDFs cannot block the Lambda event loop or
 *  defeat the citation fetch deadline. A worker aborted or timed out is terminated. */
export function extractPdfTextAsync(
  input: Uint8Array,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<PdfExtraction> {
  const timeoutMs = opts.timeoutMs ?? PDF_EXTRACTION_TIMEOUT_MS;
  if (opts.signal?.aborted) {
    return Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  }
  return new Promise<PdfExtraction>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL(import.meta.url), {
        workerData: { [WORKER_FLAG]: true, input: new Uint8Array(input) },
      });
    } catch {
      resolve({ text: "", pages: 0, note: extractionFailureNote() });
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      worker.removeAllListeners();
      worker.on("error", () => {});
      void worker.terminate().catch(() => {});
      settle();
    };
    const onAbort = () => finish(() => reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish(() => resolve({ text: "", pages: 0, note: PDF_TIMEOUT_NOTE })), timeoutMs);
    worker.once("message", (message: { ok?: boolean; extraction?: PdfExtraction }) => {
      if (message?.ok && message.extraction) finish(() => resolve(message.extraction!));
      else finish(() => resolve({ text: "", pages: 0, note: extractionFailureNote() }));
    });
    worker.once("error", () => finish(() => resolve({ text: "", pages: 0, note: extractionFailureNote() })));
    worker.once("exit", (code) => {
      if (code === 0) return;
      finish(() => resolve({ text: "", pages: 0, note: extractionFailureNote() }));
    });
  });
}

if (!isMainThread && (workerData as { [WORKER_FLAG]?: boolean } | null)?.[WORKER_FLAG]) {
  try {
    const bytes = new Uint8Array((workerData as { input: Uint8Array }).input);
    const extraction = extractPdfText(bytes);
    parentPort?.postMessage({ ok: true, extraction });
  } catch {
    parentPort?.postMessage({ ok: false });
  }
  parentPort?.close();
}

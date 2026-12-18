import { Address, scValToBigInt, xdr } from "@stellar/stellar-sdk";
import { shortAddr } from "../address.js";

/** Items a vec or map shows before the rest collapse into "… N more". */
export const MAX_ITEMS = 4;
/** Characters a string or symbol shows before it is cut with "…". */
export const MAX_STRING_CHARS = 48;
/** Bytes shown in full; a longer value shows its first and last 4. */
export const MAX_FULL_BYTES = 8;
/** How deep vecs and maps open before an inner one reads "[…]" / "{…}". */
export const MAX_DEPTH = 3;

/**
 * One contract-call argument as short plain text, for the signing review of
 * a call Nido doesn't recognize. The output is a value, never a description:
 * addresses shortened, strings and symbols quoted (so text inside one can't
 * pass as the page's own words), integers in plain decimal, bytes as short
 * hex, vecs and maps compact with an ellipsis past MAX_ITEMS.
 *
 * Plain text, not HTML: callers escape it. Never throws: an argument it can't
 * read shows as "(unreadable)", since the /sign/ page feeds this a dApp's XDR.
 */
export function scValDisplay(val: xdr.ScVal): string {
  try {
    return show(val, 0);
  } catch {
    return "(unreadable)";
  }
}

function show(val: xdr.ScVal, depth: number): string {
  switch (val.type) {
    case "scvBool":
      return String(val.b);
    case "scvVoid":
      return "void";
    case "scvU32":
      return String(val.u32);
    case "scvI32":
      return String(val.i32);
    case "scvU64":
    case "scvI64":
    case "scvTimepoint":
    case "scvDuration":
    case "scvU128":
    case "scvI128":
    case "scvU256":
    case "scvI256":
      return scValToBigInt(val).toString();
    case "scvBytes":
      return hex(val.bytes.toBytes());
    case "scvString":
      return quote(val.str.toString());
    case "scvSymbol":
      return quote(val.sym.toString());
    case "scvAddress":
      return shortAddr(Address.fromScAddress(val.address).toString());
    case "scvVec": {
      const items = val.vec ?? [];
      if (depth >= MAX_DEPTH) return items.length ? "[…]" : "[]";
      return `[${capped(items.map((v) => () => show(v, depth + 1)))}]`;
    }
    case "scvMap": {
      const entries = val.map ?? [];
      if (depth >= MAX_DEPTH) return entries.length ? "{…}" : "{}";
      return `{${capped(entries.map((e) => () => `${show(e.key, depth + 1)}: ${show(e.val, depth + 1)}`))}}`;
    }
    case "scvError":
      return "(error value)";
    default:
      return "(contract data)";
  }
}

/** The first MAX_ITEMS of a list, joined, and how many more there are. Each
 *  item renders lazily so a huge vec costs only what it shows. */
function capped(items: (() => string)[]): string {
  const shown = items.slice(0, MAX_ITEMS).map((f) => f());
  const rest = items.length - shown.length;
  if (rest > 0) shown.push(`… ${rest} more`);
  return shown.join(", ");
}

/** Bidirectional controls and invisible characters, which could make a
 *  quoted string display as something other than what it is. */
const HIDDEN = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** JSON quoting escapes quotes, backslashes and control characters, so a
 *  string can't break out of its quotes or start a new line; HIDDEN
 *  characters show as \u escapes too. */
function quote(s: string): string {
  const chars = Array.from(s);
  const cut = chars.length > MAX_STRING_CHARS ? `${chars.slice(0, MAX_STRING_CHARS).join("")}…` : s;
  return JSON.stringify(cut).replace(HIDDEN, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function hex(bytes: Uint8Array): string {
  const h = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  if (bytes.length <= MAX_FULL_BYTES) return `0x${h(bytes)}`;
  return `0x${h(bytes.subarray(0, 4))}…${h(bytes.subarray(-4))} (${bytes.length} bytes)`;
}

export interface TableLabelSessionInput {
  sessionType?: string | null;
  roomNumber?: string | null;
  floorName?: string | null;
  tableNumber: string | null;
  orders: Array<{ tableNumber: string | null }>;
}

interface ParsedTablePart {
  area: string | null;
  table: string;
}

function stripLeadingTablePrefix(value: string): string {
  const trimmed = value.trim();
  const match = /^tables?\b[\s:.-]*(.+)$/i.exec(trimmed);
  if (match && match[1].trim()) {
    return match[1].trim();
  }
  return trimmed;
}

function parseRawTableString(raw: string): ParsedTablePart | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const middleDotIdx = trimmed.lastIndexOf("·");
  if (middleDotIdx !== -1) {
    const areaPart = trimmed.slice(0, middleDotIdx).trim();
    const tablePart = trimmed.slice(middleDotIdx + 1).trim();
    if (areaPart && tablePart) {
      return { area: areaPart, table: stripLeadingTablePrefix(tablePart) };
    }
    const nonEmpty = areaPart || tablePart;
    return nonEmpty ? { area: null, table: stripLeadingTablePrefix(nonEmpty) } : null;
  }

  const dotIdx = trimmed.lastIndexOf(".");
  if (dotIdx !== -1) {
    const areaPart = trimmed.slice(0, dotIdx).trim();
    const tablePart = trimmed.slice(dotIdx + 1).trim();
    if (areaPart && tablePart) {
      return { area: areaPart, table: stripLeadingTablePrefix(tablePart) };
    }
    const nonEmpty = areaPart || tablePart;
    return nonEmpty ? { area: null, table: stripLeadingTablePrefix(nonEmpty) } : null;
  }

  // Handle exact "Table" / "Tables" with no actual table number
  if (/^tables?$/i.test(trimmed)) {
    return null;
  }

  return { area: null, table: stripLeadingTablePrefix(trimmed) };
}

/**
 * Formats the dine-in table label (or hotel room service label) strictly for the Owner Dashboard Table Sessions card.
 *
 * Examples:
 * - "First Floor.T4" / "First Floor · T4" → "First Floor · Table T4"
 * - "T4" / "Table T4"                     → "Table T4"
 * - ["T2", "T6"]                          → "Tables T2, T6"
 * - ["First Floor · T4", "First Floor.T6"]→ "First Floor · Tables T4, T6"
 * - "" / null                             → "Table"
 * - room_service (Floor 2, Room 204)      → "Room Service · Floor 2 · Room 204"
 */
export function formatTableSessionCardLabel(session: TableLabelSessionInput): string {
  if (session.sessionType === "room_service") {
    const roomPart = session.roomNumber?.trim()
      ? `Room ${session.roomNumber.trim()}`
      : session.tableNumber?.trim() || null;
    const parts = [
      "Room Service",
      session.floorName?.trim() || null,
      roomPart,
    ].filter((part): part is string => Boolean(part));
    return parts.join(" · ");
  }

  const rawList = session.orders
    .map((o) => o.tableNumber)
    .filter((t): t is string => t !== null && t.trim() !== "");

  const candidates =
    rawList.length > 0
      ? rawList
      : session.tableNumber && session.tableNumber.trim() !== ""
        ? [session.tableNumber]
        : [];

  const parsed: ParsedTablePart[] = [];
  const seenKeys = new Set<string>();

  for (const candidate of candidates) {
    const part = parseRawTableString(candidate);
    if (!part || !part.table) continue;
    const dedupKey = `${(part.area ?? "").toLowerCase()}::${part.table.toLowerCase()}`;
    if (!seenKeys.has(dedupKey)) {
      seenKeys.add(dedupKey);
      parsed.push(part);
    }
  }

  parsed.sort((a, b) => {
    const areaCmp = (a.area ?? "").localeCompare(b.area ?? "", undefined, {
      numeric: true,
      sensitivity: "base",
    });
    if (areaCmp !== 0) return areaCmp;
    return a.table.localeCompare(b.table, undefined, {
      numeric: true,
      sensitivity: "base",
    });
  });

  if (parsed.length === 0) {
    return "Table";
  }

  if (parsed.length === 1) {
    const { area, table } = parsed[0];
    return area ? `${area} · Table ${table}` : `Table ${table}`;
  }

  const firstArea = parsed[0].area;
  const allSameArea = parsed.every(
    (p) => (p.area ?? "").toLowerCase() === (firstArea ?? "").toLowerCase(),
  );

  if (allSameArea) {
    const joinedTables = parsed.map((p) => p.table).join(", ");
    return firstArea ? `${firstArea} · Tables ${joinedTables}` : `Tables ${joinedTables}`;
  }

  return parsed
    .map((p) => (p.area ? `${p.area} · Table ${p.table}` : `Table ${p.table}`))
    .join(", ");
}

/**
 * Formats a single table string without duplicating the "Table " prefix,
 * and preserves "Room ..." / "Room Service ..." labels cleanly.
 * Examples:
 * - "Table 1"            -> "Table 1"
 * - "1"                  -> "Table 1"
 * - "First Floor · T4"   -> "First Floor · Table T4"
 * - "Room 101"           -> "Room 101"
 * - "Floor 2 · Room 204" -> "Floor 2 · Room 204"
 * - null / ""            -> "Table"
 */
export function formatSingleTableLabel(rawTable: string | null | undefined): string {
  if (!rawTable) return "Table";
  const parsed = parseRawTableString(rawTable);
  if (!parsed || !parsed.table) return "Table";
  if (/^room\b/i.test(parsed.table)) {
    return parsed.area ? `${parsed.area} · ${parsed.table}` : parsed.table;
  }
  return parsed.area ? `${parsed.area} · Table ${parsed.table}` : `Table ${parsed.table}`;
}

/**
 * Splits a session's table label into `{ prefix, label }` without duplicating "Table "
 * when table strings include an area or existing "Table " prefix.
 */
export function splitSessionTableLabel(
  session: TableLabelSessionInput,
): { prefix: string; label: string } {
  if (session.sessionType === "room_service") {
    const label = [
      session.floorName?.trim() || null,
      session.roomNumber?.trim()
        ? `Room ${session.roomNumber.trim()}`
        : session.tableNumber?.trim() || null,
    ]
      .filter((part): part is string => Boolean(part))
      .join(" · ");
    return { prefix: "Room Service ·", label: label || "Room" };
  }

  const rawList = session.orders
    .map((o) => o.tableNumber)
    .filter((t): t is string => t !== null && t.trim() !== "");

  const candidates =
    rawList.length > 0
      ? rawList
      : session.tableNumber && session.tableNumber.trim() !== ""
        ? [session.tableNumber]
        : [];

  const parsed: ParsedTablePart[] = [];
  const seenKeys = new Set<string>();

  for (const candidate of candidates) {
    const part = parseRawTableString(candidate);
    if (!part || !part.table) continue;
    const dedupKey = `${(part.area ?? "").toLowerCase()}::${part.table.toLowerCase()}`;
    if (!seenKeys.has(dedupKey)) {
      seenKeys.add(dedupKey);
      parsed.push(part);
    }
  }

  parsed.sort((a, b) => {
    const areaCmp = (a.area ?? "").localeCompare(b.area ?? "", undefined, {
      numeric: true,
      sensitivity: "base",
    });
    if (areaCmp !== 0) return areaCmp;
    return a.table.localeCompare(b.table, undefined, {
      numeric: true,
      sensitivity: "base",
    });
  });

  if (parsed.length === 0) {
    return { prefix: "Table", label: "" };
  }

  if (parsed.length === 1) {
    const { area, table } = parsed[0];
    return {
      prefix: area ? `${area} · Table` : "Table",
      label: table,
    };
  }

  const firstArea = parsed[0].area;
  const allSameArea = parsed.every(
    (p) => (p.area ?? "").toLowerCase() === (firstArea ?? "").toLowerCase(),
  );

  if (allSameArea) {
    const joinedTables = parsed.map((p) => p.table).join(", ");
    return {
      prefix: firstArea ? `${firstArea} · Tables` : "Tables",
      label: joinedTables,
    };
  }

  return {
    prefix: "",
    label: parsed
      .map((p) => (p.area ? `${p.area} · Table ${p.table}` : `Table ${p.table}`))
      .join(", "),
  };
}


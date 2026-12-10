import fs from "node:fs";
import path from "node:path";
import { formatTableSessionCardLabel, formatSingleTableLabel, splitSessionTableLabel } from "../lib/tableLabel";

function assertEqual(actual: string, expected: string, label: string) {
  if (actual !== expected) {
    throw new Error(`[${label}] Expected "${expected}", got "${actual}"`);
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function run() {
  // 1. Area + dot separator (legacy)
  assertEqual(
    formatTableSessionCardLabel({
      tableNumber: "First Floor.T4",
      orders: [{ tableNumber: "First Floor.T4" }],
    }),
    "First Floor · Table T4",
    "dot separator",
  );

  // 2. Area + middle-dot separator
  assertEqual(
    formatTableSessionCardLabel({
      tableNumber: "First Floor · T4",
      orders: [{ tableNumber: "First Floor · T4" }],
    }),
    "First Floor · Table T4",
    "middle dot separator",
  );

  // 3. Missing area
  assertEqual(
    formatTableSessionCardLabel({
      tableNumber: "T4",
      orders: [{ tableNumber: "T4" }],
    }),
    "Table T4",
    "missing area",
  );

  // 4. Avoid duplicate "Table" prefix
  assertEqual(
    formatTableSessionCardLabel({
      tableNumber: "Table T4",
      orders: [{ tableNumber: "Table T4" }],
    }),
    "Table T4",
    "no duplicate Table prefix without area",
  );
  assertEqual(
    formatTableSessionCardLabel({
      tableNumber: "First Floor · Table T4",
      orders: [{ tableNumber: "First Floor · Table T4" }],
    }),
    "First Floor · Table T4",
    "no duplicate Table prefix with area",
  );

  // 5. Missing table number fallback
  assertEqual(
    formatTableSessionCardLabel({
      tableNumber: null,
      orders: [{ tableNumber: null }],
    }),
    "Table",
    "missing table number",
  );
  assertEqual(
    formatTableSessionCardLabel({
      tableNumber: "  ",
      orders: [],
    }),
    "Table",
    "blank table number",
  );

  // 6. Multi-table sessions
  assertEqual(
    formatTableSessionCardLabel({
      tableNumber: "T2",
      orders: [{ tableNumber: "T2" }, { tableNumber: "T6" }],
    }),
    "Tables T2, T6",
    "multi-table without area",
  );
  assertEqual(
    formatTableSessionCardLabel({
      tableNumber: "First Floor · T4",
      orders: [{ tableNumber: "First Floor.T4" }, { tableNumber: "First Floor · T6" }],
    }),
    "First Floor · Tables T4, T6",
    "multi-table same area with mixed separators",
  );
  assertEqual(
    formatTableSessionCardLabel({
      tableNumber: "First Floor · T4",
      orders: [{ tableNumber: "First Floor · T4" }, { tableNumber: "Rooftop · T2" }],
    }),
    "First Floor · Table T4, Rooftop · Table T2",
    "multi-table across different areas",
  );

  // 7. Deduplicate equivalent separator variants in same session
  assertEqual(
    formatTableSessionCardLabel({
      tableNumber: "First Floor · T4",
      orders: [{ tableNumber: "First Floor.T4" }, { tableNumber: "First Floor · T4" }],
    }),
    "First Floor · Table T4",
    "dedup dot and middle-dot",
  );

  // 8. Hotel Room Service formatting
  assertEqual(
    formatTableSessionCardLabel({
      sessionType: "room_service",
      floorName: "Floor 2",
      roomNumber: "204",
      tableNumber: "Room 204",
      orders: [],
    }),
    "Room Service · Floor 2 · Room 204",
    "room_service with floor and roomNumber",
  );
  assertEqual(
    formatTableSessionCardLabel({
      sessionType: "room_service",
      floorName: null,
      roomNumber: "105",
      tableNumber: "Room 105",
      orders: [],
    }),
    "Room Service · Room 105",
    "room_service without floorName",
  );
  assertEqual(
    formatTableSessionCardLabel({
      sessionType: "room_service",
      floorName: "Top Floor",
      roomNumber: "  ",
      tableNumber: "Room 301",
      orders: [],
    }),
    "Room Service · Top Floor · Room 301",
    "room_service blank roomNumber falls back to tableNumber",
  );

  // 9. Scope contract check: Dashboard.tsx uses formatTableSessionCardLabel ONLY once (Table Sessions card)
  const dashboardSrc = fs.readFileSync(
    path.resolve(import.meta.dirname, "../pages/Dashboard.tsx"),
    "utf-8",
  );
  const cardMatches = dashboardSrc.match(/formatTableSessionCardLabel\(/g) ?? [];
  assert(
    cardMatches.length === 1,
    `Expected formatTableSessionCardLabel to be called once in Dashboard.tsx (Table Sessions card only), found ${cardMatches.length}`,
  );
  const deriveMatches = dashboardSrc.match(/deriveSessionTableLabel\(/g) ?? [];
  assert(
    deriveMatches.length === 3,
    `Expected deriveSessionTableLabel to remain untouched at the 3 other surfaces (attach dropdown, proof modal, view bill modal), found ${deriveMatches.length}`,
  );

  // 10. Single table label helper avoids "Table Table X"
  assertEqual(formatSingleTableLabel("Table 1"), "Table 1", "single table already prefixed");
  assertEqual(formatSingleTableLabel("table 12"), "Table 12", "single table lowercase prefix");
  assertEqual(formatSingleTableLabel("T4"), "Table T4", "single table unprefixed");
  assertEqual(formatSingleTableLabel("First Floor · Table 1"), "First Floor · Table 1", "single table area already prefixed");
  assertEqual(formatSingleTableLabel("First Floor · T4"), "First Floor · Table T4", "single table area unprefixed");
  assertEqual(formatSingleTableLabel("Room 101"), "Room 101", "single table preserves Room 101 without Table prefix");
  assertEqual(formatSingleTableLabel("Floor 2 · Room 204"), "Floor 2 · Room 204", "single table preserves area + Room without Table prefix");
  assertEqual(formatSingleTableLabel(null), "Table", "single table null fallback");

  // 11. splitSessionTableLabel avoids "Table Area · Table X" in attach dropdown, proof modal, and bill modal
  const singleAreaPrefixed = splitSessionTableLabel({
    tableNumber: "First Floor · Table 1",
    orders: [{ tableNumber: "First Floor · Table 1" }],
  });
  assertEqual(
    [singleAreaPrefixed.prefix, singleAreaPrefixed.label].filter(Boolean).join(" "),
    "First Floor · Table 1",
    "splitSessionTableLabel single area already prefixed",
  );

  const singleAreaDotPrefixed = splitSessionTableLabel({
    tableNumber: "First Floor.Table 1",
    orders: [],
  });
  assertEqual(
    [singleAreaDotPrefixed.prefix, singleAreaDotPrefixed.label].filter(Boolean).join(" "),
    "First Floor · Table 1",
    "splitSessionTableLabel single area dot fallback already prefixed",
  );

  const multiTableSameArea = splitSessionTableLabel({
    tableNumber: "First Floor · T1",
    orders: [{ tableNumber: "First Floor · Table 1" }, { tableNumber: "First Floor · T2" }],
  });
  assertEqual(
    [multiTableSameArea.prefix, multiTableSameArea.label].filter(Boolean).join(" "),
    "First Floor · Tables 1, T2",
    "splitSessionTableLabel multi-table same area",
  );

  const multiTableMixedAreas = splitSessionTableLabel({
    tableNumber: "First Floor · T1",
    orders: [{ tableNumber: "First Floor · Table 1" }, { tableNumber: "Rooftop · T2" }],
  });
  assertEqual(
    [multiTableMixedAreas.prefix, multiTableMixedAreas.label].filter(Boolean).join(" "),
    "First Floor · Table 1, Rooftop · Table T2",
    "splitSessionTableLabel multi-table mixed areas",
  );

  const roomServiceSplit = splitSessionTableLabel({
    sessionType: "room_service",
    floorName: "Floor 2",
    roomNumber: "204",
    tableNumber: "Room 204",
    orders: [],
  });
  assertEqual(
    [roomServiceSplit.prefix, roomServiceSplit.label].filter(Boolean).join(" "),
    "Room Service · Floor 2 · Room 204",
    "splitSessionTableLabel room_service",
  );

  console.log("✅ All Table Sessions card label assertions (including hotel room_service) passed!");
}

run();

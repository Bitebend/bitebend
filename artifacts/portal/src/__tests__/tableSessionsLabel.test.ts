import fs from "node:fs";
import path from "node:path";
import { formatTableSessionCardLabel } from "../lib/tableLabel";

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

  // 8. Scope contract check: Dashboard.tsx uses formatTableSessionCardLabel ONLY once (Table Sessions card)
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

  console.log("✅ All 10 Table Sessions card label assertions passed!");
}

run();

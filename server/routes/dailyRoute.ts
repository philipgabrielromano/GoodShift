import type { Express, Request, Response } from "express";
import type { RowDataPacket } from "mysql2";
import ExcelJS from "exceljs";
import { z } from "zod";
import { mysqlPool } from "../mysql";
import { errorStatus } from "../errors";
import { requireFeatureAccess } from "../middleware";
import { storage } from "../storage";
import { db } from "../db";
import { eq } from "drizzle-orm";
import { truckRoutes, truckRouteLocations, locations, WAREHOUSES, WAREHOUSE_LABELS, TRAILER_MANIFEST_CATEGORIES } from "@shared/schema";

const MANIFEST_ITEM_NAMES = new Set<string>(TRAILER_MANIFEST_CATEGORIES.flatMap(c => c.items as readonly string[]));
import { getUserAllowedLocationNames } from "./orders";

// Allowed origin labels for manifests created from a daily route. The route
// is always Warehouse → store stops, so only the two warehouses are valid
// "From" locations. Kept as a Set for O(1) membership checks.
const WAREHOUSE_LOCATION_LABELS = new Set<string>(WAREHOUSES.map(w => WAREHOUSE_LABELS[w]));

// All "requested" fields the order form collects, grouped for the matrix
// rows. Order is meaningful (it's how rows render top-to-bottom in both the
// GUI and the Excel export). Snake-case names match the MySQL columns.
type DailyField = {
  key: string;        // camelCase for JSON / React keys
  snake: string;      // MySQL column name
  label: string;
  category: string;
};

const DAILY_FIELDS: DailyField[] = [
  // Equipment
  { key: "totesRequested",       snake: "totes_requested",       label: "Totes",          category: "Equipment" },
  { key: "durosRequested",       snake: "duros_requested",       label: "Duros",          category: "Equipment" },
  { key: "blueBinsRequested",    snake: "blue_bins_requested",   label: "Blue Bins",      category: "Equipment" },
  { key: "gaylordsRequested",    snake: "gaylords_requested",    label: "Gaylords",       category: "Equipment" },
  { key: "palletsRequested",     snake: "pallets_requested",     label: "Pallets",        category: "Equipment" },
  { key: "containersRequested",  snake: "containers_requested",  label: "Containers",     category: "Equipment" },

  // Specific gaylords
  { key: "apparelGaylordsRequested",     snake: "apparel_gaylords_requested",     label: "Apparel Gaylords",     category: "Gaylords (Specific)" },
  { key: "waresGaylordsRequested",       snake: "wares_gaylords_requested",       label: "Wares Gaylords",       category: "Gaylords (Specific)" },
  { key: "electricalGaylordsRequested",  snake: "electrical_gaylords_requested",  label: "Electrical Gaylords",  category: "Gaylords (Specific)" },
  { key: "accessoriesGaylordsRequested", snake: "accessories_gaylords_requested", label: "Accessories Gaylords", category: "Gaylords (Specific)" },
  { key: "booksGaylordsRequested",       snake: "books_gaylords_requested",       label: "Books Gaylords",       category: "Gaylords (Specific)" },
  { key: "shoesGaylordsRequested",       snake: "shoes_gaylords_requested",       label: "Shoes Gaylords",       category: "Gaylords (Specific)" },
  { key: "furnitureGaylordsRequested",   snake: "furniture_gaylords_requested",   label: "Furniture Gaylords",   category: "Gaylords (Specific)" },

  // Seasonal
  { key: "savedWinterRequested",     snake: "saved_winter_requested",     label: "Saved Winter",     category: "Seasonal" },
  { key: "savedSummerRequested",     snake: "saved_summer_requested",     label: "Saved Summer",     category: "Seasonal" },
  { key: "savedHalloweenRequested",  snake: "saved_halloween_requested",  label: "Saved Halloween",  category: "Seasonal" },
  { key: "savedChristmasRequested",  snake: "saved_christmas_requested",  label: "Saved Christmas",  category: "Seasonal" },

];

interface DailyRouteOrderRow extends RowDataPacket {
  id: number;
  location: string;
  status: string;
  // All the requested columns we care about — we SELECT * for simplicity since
  // the row size is bounded.
  [key: string]: unknown;
}

interface RouteStopShape {
  locationId: number;
  locationName: string;     // canonical name (locations.name)
  matchKey: string;         // what orders.location stores (orderFormName ?? name)
  sequence: number;
}

interface RouteShape {
  id: number;
  name: string;
  isActive: boolean;
  stops: RouteStopShape[];
}

interface DailyStop {
  locationId: number | null; // null for unrouted matches
  locationName: string;      // shown in column header
  orderId: number | null;    // null if no order from this stop today
  values: Record<string, number>; // fieldKey -> qty (0 if missing)
  notes: string;             // joined notes from all of this stop's orders ("" if none)
}

interface DailyRouteGroup {
  routeId: number | null;    // null for the "Unrouted" group
  routeName: string;
  stops: DailyStop[];
}

interface DailyRouteData {
  date: string;
  fields: DailyField[];
  groups: DailyRouteGroup[];
  totalOrders: number;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Normalize a location string for matching orders.location against route
// stop match keys. Lower-cases, trims, and collapses internal whitespace so
// minor casing/spacing drift between the orders table and the routes config
// (e.g. "Strongsville " vs "strongsville") still matches the right route
// instead of falling into the "Unrouted" bucket.
function normalizeKey(raw: string | null | undefined): string {
  return String(raw ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

async function loadRoutes(): Promise<RouteShape[]> {
  // Fetch all routes (active first, then by name) with their stops in
  // sequence order. We pull orderFormName here so we can match orders.location
  // (which stores orderFormName ?? name, not just name).
  const routes = await db
    .select()
    .from(truckRoutes)
    .orderBy(truckRoutes.isActive, truckRoutes.name);

  if (routes.length === 0) return [];

  const stops = await db
    .select({
      routeId: truckRouteLocations.routeId,
      locationId: truckRouteLocations.locationId,
      sequence: truckRouteLocations.sequence,
      name: locations.name,
      orderFormName: locations.orderFormName,
    })
    .from(truckRouteLocations)
    .leftJoin(locations, eq(truckRouteLocations.locationId, locations.id));

  const stopsByRoute = new Map<number, RouteStopShape[]>();
  for (const s of stops) {
    const arr = stopsByRoute.get(s.routeId) || [];
    const fallbackName = s.name ?? `(deleted location #${s.locationId})`;
    arr.push({
      locationId: s.locationId,
      locationName: fallbackName,
      matchKey: (s.orderFormName ?? s.name ?? fallbackName) as string,
      sequence: s.sequence,
    });
    stopsByRoute.set(s.routeId, arr);
  }

  return routes
    .filter(r => r.isActive)
    .map(r => ({
      id: r.id,
      name: r.name,
      isActive: r.isActive,
      stops: (stopsByRoute.get(r.id) || []).sort(
        (a, b) => a.sequence - b.sequence || a.locationName.localeCompare(b.locationName),
      ),
    }));
}

async function loadDailyRouteData(date: string, allowedLocations: string[] | null = null): Promise<DailyRouteData> {
  const routes = await loadRoutes();

  // SELECT only the columns we need (id, location, and every requested field)
  // for the day's approved Transfer-and-Receive orders. Submitted/Denied are
  // excluded because the operator only routes what's actually going out.
  // When allowedLocations is a non-null array, restrict to only those stores.
  const requestedCols = DAILY_FIELDS.map(f => f.snake).join(", ");
  const params: unknown[] = [date];
  let locationClause = "";
  if (allowedLocations !== null) {
    if (allowedLocations.length === 0) {
      // No assigned locations — return an empty result immediately.
      return { date, fields: DAILY_FIELDS, groups: [], totalOrders: 0 };
    }
    locationClause = `AND location IN (${allowedLocations.map(() => "?").join(", ")})`;
    params.push(...allowedLocations);
  }
  const sql = `
    SELECT id, location, status, notes, ${requestedCols}
    FROM orders
    WHERE order_date = ?
      AND order_type = 'Transfer and Receive'
      AND status = 'approved'
      ${locationClause}
    ORDER BY location ASC, id ASC
  `;
  const [rows] = await mysqlPool.query<DailyRouteOrderRow[]>(sql, params);

  // Map orders by their normalized location string. If a location somehow
  // has multiple approved Transfer-and-Receive orders for the same day, sum
  // the requested values so the matrix shows the combined draw on the truck.
  // We retain the original (display) name so unrouted rows show the human
  // form rather than the lower-cased key. Notes from multiple orders at the
  // same location are joined with " | " so the operator sees every comment.
  const ordersByLocation = new Map<
    string,
    { displayName: string; ids: number[]; values: Record<string, number>; notes: string[] }
  >();
  for (const row of rows) {
    const display = String(row.location || "").trim();
    const key = normalizeKey(display);
    if (!key) continue;
    let bucket = ordersByLocation.get(key);
    if (!bucket) {
      bucket = { displayName: display, ids: [], values: {}, notes: [] };
      for (const f of DAILY_FIELDS) bucket.values[f.key] = 0;
      ordersByLocation.set(key, bucket);
    }
    bucket.ids.push(Number(row.id));
    const noteRaw = typeof row.notes === "string" ? row.notes.trim() : "";
    if (noteRaw) bucket.notes.push(noteRaw);
    for (const f of DAILY_FIELDS) {
      const raw = row[f.snake];
      const n = typeof raw === "number" ? raw : raw == null ? 0 : Number(raw);
      bucket.values[f.key] += Number.isFinite(n) ? n : 0;
    }
  }

  // When the caller is location-scoped, build a set of normalized keys they
  // are allowed to see so we can exclude stops for other stores from the
  // response. This prevents org-wide route topology from leaking even when
  // those stops have zero order values.
  const allowedKeySet: Set<string> | null =
    allowedLocations !== null
      ? new Set(allowedLocations.map(normalizeKey))
      : null;

  // Track which order locations we've assigned to a route so we can collect
  // the rest into the "Unrouted" group.
  const claimed = new Set<string>();
  const groups: DailyRouteGroup[] = [];

  for (const route of routes) {
    const stops: DailyStop[] = [];
    for (const stop of route.stops) {
      const stopKey = normalizeKey(stop.matchKey);
      // For scoped users: only include stops in their allowed set.
      if (allowedKeySet !== null && !allowedKeySet.has(stopKey)) continue;
      const bucket = ordersByLocation.get(stopKey);
      if (bucket) claimed.add(stopKey);
      const values: Record<string, number> = {};
      for (const f of DAILY_FIELDS) values[f.key] = bucket?.values[f.key] ?? 0;
      stops.push({
        locationId: stop.locationId,
        // Show the canonical name in the column header — operators recognize
        // this from the routes config, not the order-form alias.
        locationName: stop.locationName,
        // If the same location has 2+ orders, expose the first id (the GUI
        // can fetch others via /orders if needed). For Excel we just need a
        // qty, so this is fine.
        orderId: bucket?.ids[0] ?? null,
        values,
        notes: bucket?.notes.join(" | ") ?? "",
      });
    }
    // For scoped users, omit route groups that have no visible stops.
    if (stops.length > 0) {
      groups.push({ routeId: route.id, routeName: route.name, stops });
    }
  }

  // Anything left over: orders whose location string didn't match any active
  // route's match key. These still need to be visible to the operator —
  // hiding them silently would lose orders.
  const unrouted: DailyStop[] = [];
  ordersByLocation.forEach((bucket, key) => {
    if (claimed.has(key)) return;
    const values: Record<string, number> = {};
    for (const f of DAILY_FIELDS) values[f.key] = bucket.values[f.key];
    unrouted.push({
      locationId: null,
      locationName: bucket.displayName,
      orderId: bucket.ids[0],
      values,
      notes: bucket.notes.join(" | "),
    });
  });
  unrouted.sort((a, b) => a.locationName.localeCompare(b.locationName));
  if (unrouted.length > 0) {
    groups.push({ routeId: null, routeName: "Unrouted", stops: unrouted });
  }

  return {
    date,
    fields: DAILY_FIELDS,
    groups,
    totalOrders: rows.length,
  };
}

function buildWorkbook(data: DailyRouteData): ExcelJS.Workbook {
  const wb = new ExcelJS.Workbook();
  wb.creator = "GoodShift";
  wb.created = new Date();

  const ws = wb.addWorksheet(`Daily Route ${data.date}`, {
    views: [{ state: "frozen", xSplit: 1, ySplit: 3 }],
  });

  // Aggregate stops by location: one row per location, summing equipment
  // quantities across any orders that hit that location on the date. Route
  // grouping is intentionally collapsed — operators want a single
  // location × equipment grid, not a per-route breakdown. Notes from any
  // stop sharing a location name are concatenated (de-duped) so the
  // operator never loses a comment.
  type LocRow = { locationName: string; values: Record<string, number>; notes: string[] };
  const byName = new Map<string, LocRow>();
  const locationOrder: string[] = [];
  for (const g of data.groups) {
    for (const stop of g.stops) {
      const existing = byName.get(stop.locationName);
      const stopNote = (stop.notes ?? "").trim();
      if (existing) {
        // Same location appears on multiple routes (e.g. North Olmsted is on
        // both Box Truck Cleveland and West Cleveland Route). Each duplicate
        // stop holds the SAME values pulled from the same orders bucket in
        // loadDailyRouteData — summing them double-counts the shipment in
        // the Excel export. Just merge any non-duplicate notes.
        if (stopNote && !existing.notes.includes(stopNote)) existing.notes.push(stopNote);
      } else {
        byName.set(stop.locationName, {
          locationName: stop.locationName,
          values: { ...stop.values },
          notes: stopNote ? [stopNote] : [],
        });
        locationOrder.push(stop.locationName);
      }
    }
  }
  const locationRows: LocRow[] = locationOrder.map(n => byName.get(n)!);

  // Group fields by category so we can write category band headers that
  // span their equipment columns (matches the GUI layout).
  const sections: Array<{ category: string; fields: DailyField[] }> = [];
  {
    let current: { category: string; fields: DailyField[] } | null = null;
    for (const f of data.fields) {
      if (!current || current.category !== f.category) {
        current = { category: f.category, fields: [f] };
        sections.push(current);
      } else {
        current.fields.push(f);
      }
    }
  }
  const allFields = sections.flatMap(s => s.fields);
  const totalCol = 2 + allFields.length; // col 1 = Location, then one col per field, then Total
  const notesCol = totalCol + 1;          // last column = free-text Notes from the order(s)

  // Row 1: Title
  ws.getCell(1, 1).value = `Daily Route — ${data.date}`;
  ws.getCell(1, 1).font = { bold: true, size: 14 };
  ws.mergeCells(1, 1, 1, Math.max(notesCol, 1));

  // Row 2: Category band — each category name spans its equipment columns.
  // We apply fill + borders to every cell in the merged range, not just the
  // top-left, because exceljs only renders borders on individual cells —
  // not the conceptual merged range — so without this the right edge of a
  // multi-column category band ends up missing.
  let cursor = 2;
  for (const section of sections) {
    const startCol = cursor;
    const endCol = cursor + section.fields.length - 1;
    const cell = ws.getCell(2, startCol);
    cell.value = section.category;
    cell.font = { bold: true };
    cell.alignment = { horizontal: "center" };
    if (endCol > startCol) ws.mergeCells(2, startCol, 2, endCol);
    for (let c = startCol; c <= endCol; c += 1) {
      const cc = ws.getCell(2, c);
      cc.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE5E7EB" } };
      cc.border = {
        top: { style: "thin" }, bottom: { style: "thin" },
        left: { style: "thin" }, right: { style: "thin" },
      };
    }
    cursor = endCol + 1;
  }
  // Style the Total + Notes cells on row 2 to match the band.
  if (allFields.length > 0) {
    for (const c of [totalCol, notesCol]) {
      const tc = ws.getCell(2, c);
      tc.value = "";
      tc.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE5E7EB" } };
      tc.border = {
        top: { style: "thin" }, bottom: { style: "thin" },
        left: { style: "thin" }, right: { style: "thin" },
      };
    }
  }

  // Row 3: Column headers (Location | each equipment field | Total | Notes)
  ws.getCell(3, 1).value = "Location";
  ws.getCell(3, 1).font = { bold: true };
  allFields.forEach((field, i) => {
    const c = ws.getCell(3, 2 + i);
    c.value = field.label;
    c.font = { bold: true };
    c.alignment = { horizontal: "center", wrapText: true };
  });
  ws.getCell(3, totalCol).value = "Total";
  ws.getCell(3, totalCol).font = { bold: true };
  ws.getCell(3, totalCol).alignment = { horizontal: "center" };
  ws.getCell(3, notesCol).value = "Notes";
  ws.getCell(3, notesCol).font = { bold: true };
  ws.getCell(3, notesCol).alignment = { horizontal: "center" };

  // Body: one row per location. Track per-equipment running totals so we
  // can emit a "Grand Total" row at the bottom.
  const colTotals: number[] = allFields.map(() => 0);
  let grandTotal = 0;
  let row = 4;
  for (const locRow of locationRows) {
    ws.getCell(row, 1).value = locRow.locationName;
    let rowTotal = 0;
    allFields.forEach((field, i) => {
      const v = Number(locRow.values[field.key] ?? 0);
      const cell = ws.getCell(row, 2 + i);
      cell.value = v === 0 ? null : v;
      cell.alignment = { horizontal: "right" };
      rowTotal += v;
      colTotals[i] += v;
    });
    const tc = ws.getCell(row, totalCol);
    tc.value = rowTotal === 0 ? null : rowTotal;
    tc.font = { bold: true };
    tc.alignment = { horizontal: "right" };
    const noteCell = ws.getCell(row, notesCol);
    const joined = locRow.notes.join(" | ");
    noteCell.value = joined ? joined : null;
    noteCell.alignment = { horizontal: "left", wrapText: true, vertical: "top" };
    grandTotal += rowTotal;
    row += 1;
  }

  // Grand totals row (bold, light-gray fill, top border) so the operator
  // can sight-read totals per equipment column and overall in a glance.
  if (locationRows.length > 0) {
    const labelCell = ws.getCell(row, 1);
    labelCell.value = "Total";
    labelCell.font = { bold: true };
    labelCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE5E7EB" } };
    labelCell.border = { top: { style: "medium" } };
    allFields.forEach((_, i) => {
      const cell = ws.getCell(row, 2 + i);
      const v = colTotals[i];
      cell.value = v === 0 ? null : v;
      cell.font = { bold: true };
      cell.alignment = { horizontal: "right" };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE5E7EB" } };
      cell.border = { top: { style: "medium" } };
    });
    const gtc = ws.getCell(row, totalCol);
    gtc.value = grandTotal === 0 ? null : grandTotal;
    gtc.font = { bold: true };
    gtc.alignment = { horizontal: "right" };
    gtc.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE5E7EB" } };
    gtc.border = { top: { style: "medium" } };
    // Match the styling on the Notes cell so the footer band looks contiguous.
    const ntc = ws.getCell(row, notesCol);
    ntc.value = null;
    ntc.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE5E7EB" } };
    ntc.border = { top: { style: "medium" } };
  }

  // Column widths
  ws.getColumn(1).width = 28;
  for (let i = 0; i < allFields.length; i++) ws.getColumn(2 + i).width = 14;
  ws.getColumn(totalCol).width = 12;
  ws.getColumn(notesCol).width = 48; // notes can be long — give them room

  return wb;
}

export function registerDailyRouteRoutes(app: Express) {
  app.get(
    "/api/daily-route",
    requireFeatureAccess("orders.view_all"),
    async (req, res) => {
      try {
        const date = String(req.query.date || "").trim();
        if (!DATE_RE.test(date)) {
          return res.status(400).json({ message: "date must be YYYY-MM-DD" });
        }
        const user = (req.session as any)?.user;
        const allowedLocations = await getUserAllowedLocationNames(user);
        const data = await loadDailyRouteData(date, allowedLocations);
        res.json(data);
      } catch (err) {
        console.error("[DailyRoute] Load error:", err);
        res.status(errorStatus(err)).json({ message: "Failed to load daily route" });
      }
    },
  );

  // POST /api/daily-route/create-manifest
  // Body: { date, routeId, fromLocation, notes? }
  // Pre-fills a trailer manifest from one route's aggregated daily-route
  // data. Refuses to create a duplicate when a manifest for the same
  // (routeId, date) already exists; the response includes the existing
  // manifest's id so the client can link to it.
  app.post(
    "/api/daily-route/create-manifest",
    requireFeatureAccess("trailer_manifest.edit"),
    async (req, res) => {
      try {
        const user = getSessionUser(req);
        if (!user) return res.status(401).json({ message: "Authentication required" });

        const parsed = createManifestSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({ message: parsed.error.issues[0].message });
        }
        const { date, routeId, fromLocation, toLocation, trailerNumber, driverUserId, itemQuantities, notes } = parsed.data;

        const filteredItems: Record<string, number> = {};
        for (const [name, qty] of Object.entries(itemQuantities ?? {})) {
          if (qty > 0) filteredItems[name] = qty;
        }
        if (Object.keys(filteredItems).length === 0) {
          return res.status(400).json({
            message: "At least one item must have a quantity greater than 0.",
          });
        }

        let resolvedToLocation = toLocation;
        if (routeId) {
          const data = await loadDailyRouteData(date);
          const group = data.groups.find(g => g.routeId === routeId);
          if (group) resolvedToLocation = resolvedToLocation || group.routeName;
        }
        if (!resolvedToLocation) {
          return res.status(400).json({ message: "A destination (To) is required." });
        }

        let driverName: string | null = null;
        if (driverUserId) {
          const driverUser = await storage.getUser(driverUserId);
          driverName = driverUser?.name ?? driverUser?.email ?? null;
        }

        const result = await storage.createTrailerManifestFromDailyRoute({
          forDate: date,
          fromLocation,
          toLocation: resolvedToLocation,
          routeId: routeId ?? null,
          trailerNumber: trailerNumber ?? null,
          driverUserId: driverUserId ?? null,
          driverName,
          notes: notes ?? null,
          itemQuantities: filteredItems,
          user,
        });

        if (result.existingManifestId) {
          return res.status(409).json({
            message: "A trailer manifest for this route and date already exists.",
            existingManifestId: result.existingManifestId,
          });
        }

        return res.status(201).json({ id: result.created!.id });
      } catch (err: any) {
        if (typeof err?.message === "string" && err.message.startsWith("Unknown routeId")) {
          return res.status(400).json({ message: err.message });
        }
        console.error("[DailyRoute] Create manifest error:", err);
        res.status(errorStatus(err)).json({ message: "Failed to create manifest from daily route" });
      }
    },
  );

  app.get(
    "/api/daily-route/manifests",
    requireFeatureAccess("orders.view_all"),
    async (req, res) => {
      try {
        const date = String(req.query.date || "").trim();
        if (!DATE_RE.test(date)) {
          return res.status(400).json({ message: "date must be YYYY-MM-DD" });
        }
        const user = (req.session as any)?.user;
        const allowedLocations = await getUserAllowedLocationNames(user);
        const manifests = await storage.getTrailerManifestsByServiceDate(date);

        // For unrestricted users (admin / approvers) return all manifests.
        // For store-scoped users, filter to manifests whose route serves at
        // least one of the user's allowed locations. Manifests with no routeId
        // are org-level artifacts and are hidden from store-scoped users.
        if (allowedLocations !== null) {
          if (allowedLocations.length === 0) {
            return res.json([]);
          }
          const allowedSet = new Set(allowedLocations.map(normalizeKey));
          const routes = await loadRoutes();
          const allowedRouteIds = new Set(
            routes
              .filter(r => r.stops.some(s => allowedSet.has(normalizeKey(s.matchKey))))
              .map(r => r.id),
          );
          return res.json(manifests.filter(m => m.routeId !== null && allowedRouteIds.has(m.routeId)));
        }

        res.json(manifests);
      } catch (err) {
        console.error("[DailyRoute] Manifests lookup error:", err);
        res.status(errorStatus(err)).json({ message: "Failed to look up manifests for date" });
      }
    },
  );

  app.get(
    "/api/daily-route/export",
    requireFeatureAccess("orders.view_all"),
    async (req, res: Response) => {
      try {
        const date = String(req.query.date || "").trim();
        if (!DATE_RE.test(date)) {
          return res.status(400).json({ message: "date must be YYYY-MM-DD" });
        }
        const user = (req.session as any)?.user;
        const allowedLocations = await getUserAllowedLocationNames(user);
        const data = await loadDailyRouteData(date, allowedLocations);
        const wb = buildWorkbook(data);
        res.setHeader(
          "Content-Type",
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        );
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="daily-route-${date}.xlsx"`,
        );
        await wb.xlsx.write(res);
        res.end();
      } catch (err) {
        console.error("[DailyRoute] Export error:", err);
        if (!res.headersSent) {
          res.status(errorStatus(err)).json({ message: "Failed to export daily route" });
        } else {
          res.end();
        }
      }
    },
  );
}

// Mapping from daily-route field keys to trailer-manifest item names. Only
// fields we can map confidently are listed — production / seasonal / donor
// rows have no clean equivalent in TRAILER_MANIFEST_CATEGORIES, so we
// deliberately leave them unmapped (the manifest detail page exposes every
// item for the operator to fill in by hand).
//
// Multiple daily-route fields can map to the same manifest item (e.g. all
// the per-category gaylord requests sum into "Empty Gaylords"). The
// aggregator below honors that automatically.
const FIELD_TO_MANIFEST_ITEM: Record<string, string> = {
  totesRequested:               "Empty Totes",
  durosRequested:               "Empty Duros",
  blueBinsRequested:            "Empty Blue Bins",
  gaylordsRequested:            "Empty Gaylords",
  palletsRequested:             "Empty Pallets",
  containersRequested:          "Empty Containers",
  apparelGaylordsRequested:     "Empty Gaylords",
  waresGaylordsRequested:       "Empty Gaylords",
  electricalGaylordsRequested:  "Empty Gaylords",
  accessoriesGaylordsRequested: "Empty Gaylords",
  booksGaylordsRequested:       "Empty Gaylords",
  shoesGaylordsRequested:       "Empty Gaylords",
  furnitureGaylordsRequested:   "Empty Gaylords",
};

// Sum every stop's per-field quantities for one route group, then translate
// into manifest item names. Returns {itemName: qty}. Only items with a
// non-zero total are included so the caller can show a meaningful preview.
function aggregateRouteAsManifestItems(group: DailyRouteGroup): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const stop of group.stops) {
    for (const [fieldKey, manifestItem] of Object.entries(FIELD_TO_MANIFEST_ITEM)) {
      const v = Number(stop.values[fieldKey] ?? 0);
      if (!Number.isFinite(v) || v <= 0) continue;
      totals[manifestItem] = (totals[manifestItem] ?? 0) + v;
    }
  }
  return totals;
}

const createManifestSchema = z.object({
  date: z.string().regex(DATE_RE, "date must be YYYY-MM-DD"),
  routeId: z.number().int().positive().nullable().optional(),
  fromLocation: z
    .string()
    .trim()
    .min(1, "fromLocation is required")
    .max(200)
    .refine(v => WAREHOUSE_LOCATION_LABELS.has(v), {
      message: `fromLocation must be one of: ${Array.from(WAREHOUSE_LOCATION_LABELS).join(", ")}`,
    }),
  toLocation: z.string().trim().min(1).max(200).optional(),
  trailerNumber: z.string().trim().max(100).nullable().optional().transform(v => v === "__none__" ? null : v),
  driverUserId: z.number().int().positive().nullable().optional(),
  // Item names must be real manifest items: a misspelled name used to be
  // dropped silently, producing an all-zero manifest.
  itemQuantities: z.record(
    z.string().refine(n => MANIFEST_ITEM_NAMES.has(n), { error: issue => `Unknown manifest item: ${issue.input}` }),
    z.number().int().min(0).max(99999),
  ),
  notes: z.string().trim().max(500).nullable().optional(),
});

function getSessionUser(req: Request): { id: number; name: string } | null {
  const u = (req.session as any)?.user;
  if (!u) return null;
  return { id: u.id, name: u.name || u.email || "Unknown" };
}

// Keep the helper accessible for other routes (e.g., a future
// "create manifests from this route" endpoint can re-use the same loader so
// we don't drift between the screen view and the manifest source data).
export { loadDailyRouteData, DAILY_FIELDS };
export type { DailyRouteData, DailyRouteGroup, DailyStop, DailyField };

// Team Calendar — API routes under /api/cal/*.
// Reads and writes ONLY the "Team Calendar" Notion database. TH Test Team's "Test List" is read-only:
// new dated entries there are copied in (matched by the Source URL), and nothing is ever written back.
// Removing an event on the website ticks "Removed" (kept so it is not re-imported) instead of deleting it.
const CAL_DB = "42cba2f4965881c09fbcf9693ae4aa1b";        // Team Calendar
const TESTLIST_DB = "35fba2f49658807b9588f01a606b05d9";   // TH Test Team › Task List › Test List (read-only)
const SYNC_EVERY_MS = 5 * 60 * 1000;

module.exports = function makeCalApi({ notion, queryAll }) {
  const text = p => { const t = (p && (p.title || p.rich_text)) || []; const s = t.map(x => x.plain_text).join(""); return s || null; };
  const sel = p => (p && (p.select || p.status) && (p.select || p.status).name) || null;
  const appUrl = id => "https://app.notion.com/" + id.replace(/-/g, "");
  const hex = u => ((String(u || "").replace(/-/g, "").match(/[0-9a-f]{32}/i) || [""])[0]).toLowerCase();
  const rich = s => ({ rich_text: s ? [{ text: { content: String(s).slice(0, 2000) } }] : [] });
  const clean = s => (s == null ? "" : String(s).trim());

  function mapEvent(pg) {
    const p = pg.properties;
    const d = (p["Date"] && p["Date"].date) || {};
    return {
      id: pg.id, url: appUrl(pg.id),
      name: text(p["Name"]) || "(untitled)",
      start: d.start || null, end: d.end || null,
      jobType: sel(p["Job Type"]), status: sel(p["Status"]), priority: sel(p["Priority"]),
      system: text(p["System"]), testType: text(p["Test Type"]), location: text(p["Location"]),
      poc: text(p["POC"]), notes: text(p["Notes"]),
      removed: !!(p["Removed"] && p["Removed"].checkbox),
      source: (p["Source"] && p["Source"].url) || null
    };
  }

  // Copy dated Test List entries that are not in the calendar yet (including ones removed here).
  let lastSync = 0, syncing = null, syncError = null;
  async function syncFromTestList(calPages) {
    const have = new Set(calPages.map(pg => hex(pg.properties["Source"] && pg.properties["Source"].url)).filter(Boolean));
    const src = await queryAll(TESTLIST_DB);
    let added = 0;
    for (const pg of src) {
      const p = pg.properties;
      const d = p["Date"] && p["Date"].date;
      if (!d || !d.start || have.has(hex(pg.id))) continue;
      const props = {
        "Name": { title: [{ text: { content: text(p["Name"]) || "(untitled)" } }] },
        "Date": { date: { start: d.start, end: d.end || null } },
        "Source": { url: appUrl(pg.id) }
      };
      const jt = sel(p["Job Type"]), st = sel(p["Status"]), pr = sel(p["Priolity"]);
      if (jt) props["Job Type"] = { select: { name: jt } };
      if (st) props["Status"] = { select: { name: st } };
      if (pr) props["Priority"] = { select: { name: pr } };
      for (const [from, to] of [["System", "System"], ["Test Type", "Test Type"], ["POC", "POC"]]) {
        const v = text(p[from]); if (v) props[to] = rich(v);
      }
      const loc = p["Location "] || p["Location"];
      const locVal = loc ? (loc.url || text(loc)) : null;
      if (locVal) props["Location"] = rich(locVal);
      await notion("POST", "/pages", { parent: { database_id: CAL_DB }, properties: props });
      have.add(hex(pg.id));
      added++;
    }
    return added;
  }

  async function data(forceSync) {
    let pages = await queryAll(CAL_DB);
    if (forceSync || Date.now() - lastSync > SYNC_EVERY_MS) {
      if (!syncing) syncing = syncFromTestList(pages)
        .then(n => { syncError = null; lastSync = Date.now(); return n; })
        .catch(err => { syncError = String(err.message || err); lastSync = Date.now(); return 0; })
        .finally(() => { syncing = null; });
      const added = await syncing;
      if (added) pages = await queryAll(CAL_DB);
    }
    const events = pages.map(mapEvent).filter(e => !e.removed && e.start)
      .sort((a, b) => a.start.localeCompare(b.start));
    return { events, syncError, synced: lastSync ? new Date(lastSync).toISOString() : null };
  }

  function eventProps(b) {
    const name = clean(b.name);
    if (!name) throw new Error("name is required");
    if (!/^\d{4}-\d{2}-\d{2}/.test(b.start || "")) throw new Error("start date is required");
    let start = b.start, end = b.end || null;
    if (end && end < start) throw new Error("end date is before the start date");
    if (end === start) end = null;
    const sel2 = v => clean(v) ? { select: { name: clean(v) } } : { select: null };
    return {
      "Name": { title: [{ text: { content: name.slice(0, 200) } }] },
      "Date": { date: { start, end } },
      "Job Type": sel2(b.jobType), "Status": sel2(b.status), "Priority": sel2(b.priority),
      "System": rich(clean(b.system)), "Test Type": rich(clean(b.testType)), "Location": rich(clean(b.location)),
      "POC": rich(clean(b.poc)), "Notes": rich(clean(b.notes))
    };
  }

  // Only pages that belong to the Team Calendar may be edited through this API.
  async function assertCalPage(id) {
    const pg = await notion("GET", "/pages/" + id);
    if (!pg.parent || hex(pg.parent.database_id) !== CAL_DB) throw new Error("not a Team Calendar event");
  }

  async function handle(req, body) {
    const route = req.method + " " + req.url.slice("/api/cal".length).split("?")[0];
    if (route === "GET /data") return data(/[?&]sync=1/.test(req.url));
    if (route === "POST /event") {
      const props = eventProps(body);
      if (body.id) {
        await assertCalPage(body.id);
        await notion("PATCH", "/pages/" + body.id, { properties: props });
        return { ok: true, id: body.id };
      }
      const pg = await notion("POST", "/pages", { parent: { database_id: CAL_DB }, properties: props });
      return { ok: true, id: pg.id };
    }
    if (route === "POST /remove") {
      if (!body.id) throw new Error("id is required");
      await assertCalPage(body.id);
      await notion("PATCH", "/pages/" + body.id, { properties: { "Removed": { checkbox: true } } });
      return { ok: true };
    }
    return null;
  }

  return { handle };
};

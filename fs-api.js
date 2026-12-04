// Cap.Dev FS equipment — API routes under /api/fs/*, ported from the standalone fs-checkout app.
// FS DB is read-only except /register, which only creates new rows. Writes go to the FS Borrow Log.
const FS_STOCK_DB = "415ba2f49658800fba2ecdd33f3de830";   // FS DB (Cap.Dev equipment)
const FS_LOG_DB = "6c16dd5dc1224b63921e32ef267329a1";     // FS Borrow Log

module.exports = function makeFsApi({ notion, notionUpload, queryAll }) {
  const text = p => { const t = (p && (p.title || p.rich_text)) || []; const s = t.map(x => x.plain_text).join(""); return s || null; };
  const sel = p => (p && p.select && p.select.name) || null;
  const num = p => (p && typeof p.number === "number") ? p.number : null;
  const date = p => (p && p.date && p.date.start) || null;
  const appUrl = id => "https://app.notion.com/" + id.replace(/-/g, "");
  const rich = s => ({ rich_text: [{ text: { content: s } }] });
  const today = () => new Date().toISOString().slice(0, 10);

  function mapItem(pg) {
    const p = pg.properties;
    return {
      id: pg.id, url: appUrl(pg.id),
      name: text(p["Name"]), no: num(p["No."]),
      serial: text(p["Serial Number"]), remarks: text(p["Remarks"]),
      group: sel(p["Group"]) || "Ungrouped", location: sel(p["Location"]), status: sel(p["Status"])
    };
  }
  function mapRecord(pg) {
    const p = pg.properties;
    const rel = p["Item"] && p["Item"].relation && p["Item"].relation[0];
    return {
      id: pg.id, url: appUrl(pg.id), created: pg.created_time,
      item: rel ? rel.id : null,
      group: text(p["Group"]), batch: text(p["Batch"]),
      borrower: text(p["Borrower"]), project: text(p["Project"]), dest: text(p["Destination"]),
      note: text(p["Note"]), status: sel(p["Status"]),
      bon: date(p["Borrowed On"]), due: date(p["Due Back"]), ron: date(p["Returned On"])
    };
  }
  async function data() {
    const [stock, log] = await Promise.all([queryAll(FS_STOCK_DB), queryAll(FS_LOG_DB)]);
    const items = stock.map(mapItem).sort((a, b) => (a.no || 9e9) - (b.no || 9e9));
    const records = log.map(mapRecord).sort((a, b) => b.created.localeCompare(a.created));
    return { items, records };
  }

  async function handle(req, body) {
    const route = req.method + " " + req.url.slice("/api/fs".length);
    if (route === "GET /data") return data();
    if (route === "POST /borrow") {
      // body.items: [{id, name, group}] — one log record per item, tied by a batch id.
      if (!Array.isArray(body.items) || !body.items.length) throw new Error("items are required");
      if (!body.borrower) throw new Error("borrower is required");
      const batch = today().replace(/-/g, "") + "-" + Math.random().toString(36).slice(2, 7).toUpperCase();
      for (const it of body.items) {
        if (!it.id) throw new Error("item id missing");
        const props = {
          "Record": { title: [{ text: { content: (it.name || "Item") + " · " + body.borrower + " · " + today() } }] },
          "Item": { relation: [{ id: it.id }] },
          "Item Link": { url: appUrl(it.id) },
          "Borrower": rich(body.borrower),
          "Batch": rich(batch),
          "Status": { select: { name: "Borrowed" } },
          "Borrowed On": { date: { start: today() } }
        };
        if (it.group) props["Group"] = rich(it.group);
        if (body.due) props["Due Back"] = { date: { start: body.due } };
        if (body.project) props["Project"] = rich(body.project);
        if (body.dest) props["Destination"] = rich(body.dest);
        if (body.note) props["Note"] = rich(body.note);
        await notion("POST", "/pages", { parent: { database_id: FS_LOG_DB }, properties: props });
      }
      return { ok: true, batch, count: body.items.length };
    }
    if (route === "POST /register") {
      // Creates a NEW row in FS DB; never edits existing rows. No. is auto-assigned.
      if (!body.name) throw new Error("name is required");
      const stock = await queryAll(FS_STOCK_DB);
      const nextNo = stock.reduce((m, pg) => Math.max(m, num(pg.properties["No."]) || 0), 0) + 1;
      const props = {
        "Name": { title: [{ text: { content: body.name } }] },
        "No.": { number: nextNo },
        "Department": { select: { name: "Cap.dev" } },
        "Status": { select: { name: "Ready for use" } }
      };
      if (body.serial) props["Serial Number"] = rich(body.serial);
      if (body.group) props["Group"] = { select: { name: body.group } };
      if (body.location) props["Location"] = { select: { name: body.location } };
      if (body.remarks) props["Remarks"] = rich(body.remarks);
      let extra = {};
      const photos = Array.isArray(body.photos) ? body.photos.slice(0, 8) : [];
      if (photos.length) {
        const base = body.name.replace(/[^\w.-]+/g, "_") || "item";
        const children = [];
        for (let i = 0; i < photos.length; i++) {
          const fid = await notionUpload(photos[i], base + "-" + (i + 1) + ".jpg");
          children.push({ object: "block", type: "image", image: { type: "file_upload", file_upload: { id: fid } } });
        }
        extra = { children };
      }
      const pg = await notion("POST", "/pages",
        Object.assign({ parent: { database_id: FS_STOCK_DB }, properties: props }, extra));
      return { ok: true, id: pg.id, url: appUrl(pg.id), no: nextNo };
    }
    if (route === "POST /return") {
      const ids = Array.isArray(body.recordIds) ? body.recordIds : (body.recordId ? [body.recordId] : []);
      if (!ids.length || !body.borrower) throw new Error("recordIds and borrower are required");
      for (const id of ids) {
        await notion("PATCH", "/pages/" + id, { properties: {
          "Status": { select: { name: "Returned" } },
          "Returned On": { date: { start: today() } },
          "Borrower": rich(body.borrower)
        }});
      }
      return { ok: true, count: ids.length };
    }
    return null;
  }

  // Sheets for the combined Excel export.
  async function sheets() {
    const { items, records } = await data();
    const byId = new Map(items.map(it => [it.id, it]));
    const open = new Map();
    for (const r of records) if (r.item && r.status === "Borrowed" && !r.ron && !open.has(r.item)) open.set(r.item, r);
    const t = today();
    const avail = it => { const r = open.get(it.id); if (r) return (r.due && r.due < t) ? "Overdue" : "Borrowed"; return it.status === "Spoil" ? "Spoil" : "Available"; };
    return [{
      name: "FS Inventory",
      columns: [
        { header: "No.", type: "number", width: 6 }, { header: "Item", width: 34 }, { header: "Group", width: 20 },
        { header: "Serial Number", width: 20 }, { header: "Location", width: 14 }, { header: "Status", width: 14 },
        { header: "Availability", width: 12 }, { header: "Borrower", width: 18 }, { header: "Project", width: 18 },
        { header: "Borrowed On", type: "date", width: 12 }, { header: "Due Back", type: "date", width: 12 },
        { header: "Remarks", width: 30 }, { header: "Notion", type: "link", width: 10 }
      ],
      rows: items.map(it => { const r = open.get(it.id) || {}; return [
        it.no, it.name, it.group, it.serial, it.location, it.status, avail(it), r.borrower, r.project,
        r.bon, r.due, it.remarks, { text: "Open", url: it.url }]; })
    }, {
      name: "FS Borrow Log",
      columns: [
        { header: "Batch", width: 16 }, { header: "Item No.", type: "number", width: 8 }, { header: "Item", width: 34 },
        { header: "Group", width: 20 }, { header: "Borrower", width: 18 }, { header: "Project", width: 18 },
        { header: "Destination", width: 18 }, { header: "Status", width: 11 }, { header: "Borrowed On", type: "date", width: 12 },
        { header: "Due Back", type: "date", width: 12 }, { header: "Returned On", type: "date", width: 12 },
        { header: "Overdue", width: 9 }, { header: "Note", width: 30 }, { header: "Notion", type: "link", width: 10 }
      ],
      rows: records.map(r => { const it = byId.get(r.item) || {}; return [
        r.batch, it.no, it.name, r.group || it.group, r.borrower, r.project, r.dest, r.status, r.bon, r.due, r.ron,
        (r.status === "Borrowed" && !r.ron && r.due && r.due < t) ? "Yes" : "", r.note, { text: "Open", url: r.url }]; })
    }];
  }

  return { handle, sheets };
};

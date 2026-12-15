// Supabase Edge Function: import-google-calendar
// Paste this into Supabase Dashboard -> Edge Functions -> Create a new function -> "import-google-calendar"
// (Turn "Verify JWT" OFF so the GitHub Pages frontend can trigger it directly)
//
// Reuses your existing Edge Function Secrets:
//   GOOGLE_SERVICE_ACCOUNT_EMAIL
//   GOOGLE_PRIVATE_KEY
//   GOOGLE_CALENDAR_ID
// Optional secret:
//   GOOGLE_EXTRA_CALENDAR_IDS = comma-separated extra Google Calendar IDs (overrides default world holidays list)

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

const DEFAULT_WORLD_HOLIDAY_CALENDARS = [
  "en.indian#holiday@group.v.calendar.google.com",
  "en.usa#holiday@group.v.calendar.google.com",
  "en.uk#holiday@group.v.calendar.google.com",
  "en.canadian#holiday@group.v.calendar.google.com",
  "en.australian#holiday@group.v.calendar.google.com",
  "en.japanese#holiday@group.v.calendar.google.com",
  "en.china#holiday@group.v.calendar.google.com",
  "en.german#holiday@group.v.calendar.google.com",
  "en.french#holiday@group.v.calendar.google.com",
  "en.brazilian#holiday@group.v.calendar.google.com",
  "en.mexican#holiday@group.v.calendar.google.com",
  "en.south_korea#holiday@group.v.calendar.google.com",
  "en.singapore#holiday@group.v.calendar.google.com",
  "en.islamic#holiday@group.v.calendar.google.com",
  "en.christian#holiday@group.v.calendar.google.com",
  "en.jewish#holiday@group.v.calendar.google.com",
  "en.hinduism#holiday@group.v.calendar.google.com",
];

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes =
    typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const cleaned = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN [A-Z ]+-----/g, "")
    .replace(/-----END [A-Z ]+-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

async function getGoogleAccessToken(
  serviceAccountEmail: string,
  privateKeyPem: string
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claimSet = base64UrlEncode(
    JSON.stringify({
      iss: serviceAccountEmail,
      scope: "https://www.googleapis.com/auth/calendar.readonly",
      aud: "https://oauth2.googleapis.com/token",
      exp: now + 3600,
      iat: now,
    })
  );

  const unsignedJwt = `${header}.${claimSet}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsignedJwt)
  );
  const jwt = `${unsignedJwt}.${base64UrlEncode(new Uint8Array(signature))}`;

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });

  if (!tokenRes.ok) {
    throw new Error(`Google OAuth error (${tokenRes.status}): ${await tokenRes.text()}`);
  }
  const tokenJson = await tokenRes.json();
  return tokenJson.access_token;
}

function pickHolidayEmoji(title: string): string {
  const t = title.toLowerCase();
  if (t.includes("diwali") || t.includes("deepavali")) return "🪔";
  if (t.includes("holi")) return "🎨";
  if (t.includes("christmas") || t.includes("xmas")) return "🎄";
  if (t.includes("new year") || t.includes("lunar") || t.includes("tet")) return "🎆";
  if (t.includes("eid") || t.includes("ramadan") || t.includes("muharram")) return "🌙";
  if (t.includes("hanukkah") || t.includes("chanukah")) return "🕎";
  if (t.includes("easter")) return "🐣";
  if (t.includes("halloween")) return "🎃";
  if (t.includes("valentine")) return "❤️";
  if (t.includes("thanksgiving")) return "🦃";
  if (t.includes("mother")) return "💐";
  if (t.includes("father")) return "👔";
  if (t.includes("independence") || t.includes("republic") || t.includes("national") || t.includes("bastille")) return "🏁";
  if (t.includes("carnival")) return "🎭";
  if (t.includes("earth")) return "🌍";
  if (t.includes("solstice") || t.includes("equinox")) return "☀️";
  return "🎉";
}

function parseGoogleEventTimes(ev: any): { startIso: string; endIso: string; dateKey: string } | null {
  if (ev.start?.dateTime) {
    const startMs = new Date(ev.start.dateTime).getTime();
    let endMs = ev.end?.dateTime ? new Date(ev.end.dateTime).getTime() : startMs + 30 * 60 * 1000;
    if (isNaN(startMs)) return null;
    if (isNaN(endMs) || endMs <= startMs) endMs = startMs + 30 * 60 * 1000;
    return {
      startIso: new Date(startMs).toISOString(),
      endIso: new Date(endMs).toISOString(),
      dateKey: new Date(startMs).toISOString().slice(0, 10),
    };
  }
  if (ev.start?.date) {
    // All-day event (e.g. "2026-12-25" -> full day 00:00:00Z to 23:59:59Z)
    const startDateStr = ev.start.date;
    const startMs = new Date(`${startDateStr}T00:00:00.000Z`).getTime();
    // Google Calendar all-day end.date is exclusive (next day), so subtract 1 second
    let endMs = ev.end?.date
      ? new Date(`${ev.end.date}T00:00:00.000Z`).getTime() - 1000
      : startMs + 24 * 60 * 60 * 1000 - 1000;
    if (isNaN(startMs)) return null;
    if (isNaN(endMs) || endMs <= startMs) endMs = startMs + 24 * 60 * 60 * 1000 - 1000;
    return {
      startIso: new Date(startMs).toISOString(),
      endIso: new Date(endMs).toISOString(),
      dateKey: startDateStr,
    };
  }
  return null;
}

async function fetchCalendarEvents(
  accessToken: string,
  calendarId: string,
  timeMin: string,
  timeMax: string
): Promise<any[]> {
  const url =
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events` +
    `?singleEvents=true&orderBy=startTime&maxResults=250` +
    `&timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    console.warn(`Skipping calendar ${calendarId} (${res.status})`);
    return [];
  }
  const data = await res.json();
  return Array.isArray(data.items) ? data.items : [];
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }

  try {
    const serviceAccountEmail = Deno.env.get("GOOGLE_SERVICE_ACCOUNT_EMAIL");
    const privateKey = Deno.env.get("GOOGLE_PRIVATE_KEY");
    const primaryCalendarId = Deno.env.get("GOOGLE_CALENDAR_ID");
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!serviceAccountEmail || !privateKey || !primaryCalendarId || !supabaseUrl || !serviceRoleKey) {
      return new Response(
        JSON.stringify({ error: "Missing required secrets." }),
        { status: 500, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } }
      );
    }

    // Optional query/body param: days ahead (default 60 days so the board stays clean & fast)
    let daysAhead = 60;
    try {
      const url = new URL(req.url);
      const qDays = Number(url.searchParams.get("days"));
      if (qDays >= 1 && qDays <= 365) daysAhead = qDays;
    } catch (_) {}

    const now = new Date();
    const startOfToday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const endWindow = new Date(startOfToday.getTime() + daysAhead * 24 * 60 * 60 * 1000);
    const timeMin = startOfToday.toISOString();
    const timeMax = endWindow.toISOString();

    const accessToken = await getGoogleAccessToken(serviceAccountEmail, privateKey);

    // Fetch existing tasks from Supabase to avoid duplicates
    const existingRes = await fetch(
      `${supabaseUrl}/rest/v1/tasks?select=id,title,start_time,google_event_id`,
      {
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
        },
      }
    );
    const existingTasks: any[] = existingRes.ok ? await existingRes.json() : [];

    const existingEventIds = new Set<string>();
    const existingTitleDateKeys = new Set<string>();

    for (const t of existingTasks) {
      if (t.google_event_id) {
        const parts = String(t.google_event_id).split("|");
        for (const p of parts) {
          if (p) existingEventIds.add(p);
        }
        existingEventIds.add(String(t.google_event_id));
      }
      if (t.title && t.start_time) {
        const dKey = new Date(t.start_time).toISOString().slice(0, 10);
        existingTitleDateKeys.add(`${String(t.title).toLowerCase().trim()}|${dKey}`);
      }
    }

    const extraEnv = (Deno.env.get("GOOGLE_EXTRA_CALENDAR_IDS") || "").trim();
    const holidayCalendars = extraEnv
      ? extraEnv.split(",").map((s) => s.trim()).filter(Boolean)
      : DEFAULT_WORLD_HOLIDAY_CALENDARS;

    const toInsert: any[] = [];
    let skippedCount = 0;

    // 1. Fetch personal primary calendar events
    const personalEvents = await fetchCalendarEvents(accessToken, primaryCalendarId, timeMin, timeMax);
    for (const ev of personalEvents) {
      if (!ev || ev.status === "cancelled" || !ev.summary) continue;
      const summary = String(ev.summary).trim();
      const desc = String(ev.description || "");
      // Skip our own Progress Board synced events & end-reminder markers
      if (summary.startsWith("⏰ Ends:") || desc.includes("Synced from Progress Task & Reminder Board")) {
        skippedCount++;
        continue;
      }

      const times = parseGoogleEventTimes(ev);
      if (!times) continue;

      const dedupeKey = `${summary.toLowerCase()}|${times.dateKey}`;
      if ((ev.id && existingEventIds.has(ev.id)) || existingTitleDateKeys.has(dedupeKey)) {
        skippedCount++;
        continue;
      }

      if (ev.id) existingEventIds.add(ev.id);
      existingTitleDateKeys.add(dedupeKey);

      toInsert.push({
        title: summary,
        emoji: "📅",
        created_at: new Date().toISOString(),
        start_time: times.startIso,
        end_time: times.endIso,
        completed: false,
        progress_mode: "time",
        manual_percent: 0,
        google_event_id: ev.id || null,
      });
    }

    // 2. Fetch worldwide holidays & festivals in parallel and deduplicate
    const holidayResults = await Promise.all(
      holidayCalendars.map((calId) =>
        fetchCalendarEvents(accessToken, calId, timeMin, timeMax).then((items) => ({
          calId,
          items,
        }))
      )
    );

    for (const { calId, items } of holidayResults) {
      for (const ev of items) {
        if (!ev || ev.status === "cancelled" || !ev.summary) continue;
        const summary = String(ev.summary).trim();
        const times = parseGoogleEventTimes(ev);
        if (!times) continue;

        const extId = `ext:${calId}:${ev.id || summary}`;
        const dedupeKey = `${summary.toLowerCase()}|${times.dateKey}`;
        if (existingEventIds.has(extId) || existingTitleDateKeys.has(dedupeKey)) {
          skippedCount++;
          continue;
        }

        existingEventIds.add(extId);
        existingTitleDateKeys.add(dedupeKey);

        toInsert.push({
          title: summary,
          emoji: pickHolidayEmoji(summary),
          created_at: new Date().toISOString(),
          start_time: times.startIso,
          end_time: times.endIso,
          completed: false,
          progress_mode: "time",
          manual_percent: 0,
          google_event_id: extId,
        });
      }
    }

    // Sort chronologically before inserting
    toInsert.sort(
      (a, b) =>
        new Date(a.start_time).getTime() - new Date(b.start_time).getTime() ||
        a.title.localeCompare(b.title)
    );

    if (toInsert.length > 0) {
      const insertRes = await fetch(`${supabaseUrl}/rest/v1/tasks`, {
        method: "POST",
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify(toInsert),
      });
      if (!insertRes.ok) {
        throw new Error(`Supabase insert failed: ${await insertRes.text()}`);
      }
    }

    return new Response(
      JSON.stringify({
        ok: true,
        imported: toInsert.length,
        skipped: skippedCount,
        daysAhead,
      }),
      { status: 200, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } }
    );
  } catch (err) {
    console.error("import-google-calendar error:", err);
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
      { status: 500, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } }
    );
  }
});

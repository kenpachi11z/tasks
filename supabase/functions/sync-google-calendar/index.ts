// Supabase Edge Function: sync-google-calendar
// Paste this into Supabase Dashboard -> Edge Functions -> Create a new function -> "sync-google-calendar"
//
// Required Edge Function Secrets (Supabase Dashboard -> Edge Functions -> Secrets):
//   GOOGLE_SERVICE_ACCOUNT_EMAIL  = your-service-account@your-project.iam.gserviceaccount.com
//   GOOGLE_PRIVATE_KEY            = -----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n
//   GOOGLE_CALENDAR_ID            = your-email@gmail.com (the calendar shared with the service account)
//
// Automatically provided by Supabase:
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY

interface TaskRecord {
  id: string;
  title: string;
  emoji?: string | null;
  created_at?: string | null;
  start_time: string;
  end_time: string;
  completed?: boolean;
  google_event_id?: string | null;
}

interface WebhookPayload {
  type: "INSERT" | "UPDATE" | "DELETE";
  table: string;
  schema: string;
  record: TaskRecord | null;
  old_record: TaskRecord | null;
}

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
      scope: "https://www.googleapis.com/auth/calendar.events",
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
    const errText = await tokenRes.text();
    throw new Error(`Google OAuth token error (${tokenRes.status}): ${errText}`);
  }

  const tokenJson = await tokenRes.json();
  return tokenJson.access_token;
}

function shouldAlertAtStart(task: TaskRecord): boolean {
  const startMs = new Date(task.start_time).getTime();
  const createdMs = task.created_at
    ? new Date(task.created_at).getTime()
    : Date.now();
  // Only alert at start if scheduled > 60s in the future (upcoming/pending task),
  // not for immediate Start Now / Pomodoro timers
  return startMs - createdMs > 60_000 || startMs > Date.now() + 60_000;
}

function buildCalendarEvent(task: TaskRecord) {
  const prefix = task.emoji ? `${task.emoji} ` : "";
  const suffix = task.completed ? " ✅" : "";
  const startOverrides = shouldAlertAtStart(task)
    ? [{ method: "popup", minutes: 0 }]
    : [];
  return {
    summary: `${prefix}${task.title}${suffix}`,
    description: "Synced from Progress Task & Reminder Board",
    start: { dateTime: new Date(task.start_time).toISOString() },
    end: { dateTime: new Date(task.end_time).toISOString() },
    reminders: {
      useDefault: false,
      overrides: startOverrides,
    },
  };
}

function buildEndReminderEvent(task: TaskRecord) {
  const prefix = task.emoji ? `${task.emoji} ` : "";
  const suffix = task.completed ? " ✅" : "";
  const endIso = new Date(task.end_time).toISOString();
  return {
    summary: `⏰ Ends: ${prefix}${task.title}${suffix}`,
    description: "Task end reminder synced from Progress Task & Reminder Board",
    start: { dateTime: endIso },
    end: { dateTime: endIso },
    reminders: {
      useDefault: false,
      overrides: [{ method: "popup", minutes: 0 }],
    },
  };
}

function parseEventIds(raw?: string | null): {
  mainId: string | null;
  endId: string | null;
} {
  if (!raw) return { mainId: null, endId: null };
  const [mainId, endId] = raw.split("|");
  return { mainId: mainId || null, endId: endId || null };
}

function formatEventIds(mainId: string | null, endId: string | null): string {
  return endId ? `${mainId || ""}|${endId}` : mainId || "";
}

async function upsertCalendarEvent(
  baseUrl: string,
  authHeaders: Record<string, string>,
  existingId: string | null,
  body: Record<string, unknown>
): Promise<string | null> {
  if (existingId) {
    const res = await fetch(`${baseUrl}/${encodeURIComponent(existingId)}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify(body),
    });
    if (res.ok) return existingId;
    if (res.status !== 404 && res.status !== 410) {
      throw new Error(`GCal UPDATE failed: ${await res.text()}`);
    }
  }
  const createRes = await fetch(baseUrl, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify(body),
  });
  if (!createRes.ok) {
    throw new Error(`GCal INSERT failed: ${await createRes.text()}`);
  }
  const created = await createRes.json();
  return created.id || null;
}

async function deleteCalendarEvent(
  baseUrl: string,
  accessToken: string,
  eventId: string | null
) {
  if (!eventId) return;
  const res = await fetch(`${baseUrl}/${encodeURIComponent(eventId)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok && res.status !== 404 && res.status !== 410) {
    throw new Error(`GCal DELETE failed: ${await res.text()}`);
  }
}

function calendarFieldsChanged(
  oldRec: TaskRecord | null,
  newRec: TaskRecord
): boolean {
  if (!oldRec) return true;
  return (
    oldRec.title !== newRec.title ||
    (oldRec.emoji || "") !== (newRec.emoji || "") ||
    oldRec.start_time !== newRec.start_time ||
    oldRec.end_time !== newRec.end_time ||
    Boolean(oldRec.completed) !== Boolean(newRec.completed)
  );
}

async function saveGoogleEventId(taskId: string, googleEventId: string) {
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) return;

  const res = await fetch(
    `${supabaseUrl}/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}`,
    {
      method: "PATCH",
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify({ google_event_id: googleEventId }),
    }
  );

  if (!res.ok) {
    console.error("Failed to save google_event_id:", await res.text());
  }
}

Deno.serve(async (req: Request) => {
  try {
    const serviceAccountEmail = Deno.env.get("GOOGLE_SERVICE_ACCOUNT_EMAIL");
    const privateKey = Deno.env.get("GOOGLE_PRIVATE_KEY");
    const calendarId = Deno.env.get("GOOGLE_CALENDAR_ID");

    if (!serviceAccountEmail || !privateKey || !calendarId) {
      return new Response(
        JSON.stringify({
          error:
            "Missing secrets: GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_PRIVATE_KEY, or GOOGLE_CALENDAR_ID",
        }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }

    const payload: WebhookPayload = await req.json();
    const { type, record, old_record } = payload;

    // Skip rows imported from Google Calendar (they already have google_event_id on INSERT)
    if (type === "INSERT" && record?.google_event_id) {
      return new Response(
        JSON.stringify({ ok: true, skipped: "imported calendar event" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // Skip read-only external holiday/festival calendars (prefixed with "ext:")
    const activeEventId = record?.google_event_id || old_record?.google_event_id || "";
    if (activeEventId.startsWith("ext:")) {
      return new Response(
        JSON.stringify({ ok: true, skipped: "read-only holiday/festival calendar" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // Prevent infinite webhook loop when we write google_event_id back,
    // and skip updates that don't affect Google Calendar (e.g. manual_percent)
    if (
      type === "UPDATE" &&
      record &&
      record.google_event_id &&
      !calendarFieldsChanged(old_record, record)
    ) {
      return new Response(
        JSON.stringify({ ok: true, skipped: "no calendar fields changed" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    const accessToken = await getGoogleAccessToken(
      serviceAccountEmail,
      privateKey
    );
    const baseUrl = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;
    const authHeaders = {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    };

    if ((type === "INSERT" || type === "UPDATE") && record) {
      const { mainId, endId } = parseEventIds(record.google_event_id);
      const hasDistinctEnd =
        new Date(record.end_time).getTime() >
        new Date(record.start_time).getTime();

      const newMainId = await upsertCalendarEvent(
        baseUrl,
        authHeaders,
        mainId,
        buildCalendarEvent(record)
      );

      let newEndId: string | null = null;
      if (hasDistinctEnd) {
        newEndId = await upsertCalendarEvent(
          baseUrl,
          authHeaders,
          endId,
          buildEndReminderEvent(record)
        );
      } else if (endId) {
        await deleteCalendarEvent(baseUrl, accessToken, endId);
      }

      const combinedIds = formatEventIds(newMainId, newEndId);
      if (combinedIds && combinedIds !== (record.google_event_id || "")) {
        await saveGoogleEventId(record.id, combinedIds);
      }

      return new Response(
        JSON.stringify({
          ok: true,
          action: type === "INSERT" ? "created" : "updated",
          eventId: combinedIds,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (type === "DELETE" && old_record?.google_event_id) {
      const { mainId, endId } = parseEventIds(old_record.google_event_id);
      await deleteCalendarEvent(baseUrl, accessToken, mainId);
      await deleteCalendarEvent(baseUrl, accessToken, endId);
      return new Response(
        JSON.stringify({
          ok: true,
          action: "deleted",
          eventId: old_record.google_event_id,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    return new Response(
      JSON.stringify({ ok: true, skipped: "no-op" }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  } catch (err) {
    console.error("sync-google-calendar error:", err);
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
});

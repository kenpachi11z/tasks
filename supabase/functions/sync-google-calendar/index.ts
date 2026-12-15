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

function buildCalendarEvent(task: TaskRecord) {
  const prefix = task.emoji ? `${task.emoji} ` : "";
  const suffix = task.completed ? " ✅" : "";
  return {
    summary: `${prefix}${task.title}${suffix}`,
    description: "Synced from Progress Task & Reminder Board",
    start: { dateTime: new Date(task.start_time).toISOString() },
    end: { dateTime: new Date(task.end_time).toISOString() },
    reminders: {
      useDefault: false,
      overrides: [{ method: "popup", minutes: 0 }],
    },
  };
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

    if (type === "INSERT" && record) {
      const res = await fetch(baseUrl, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify(buildCalendarEvent(record)),
      });
      if (!res.ok) throw new Error(`GCal INSERT failed: ${await res.text()}`);
      const created = await res.json();
      if (created.id) {
        await saveGoogleEventId(record.id, created.id);
      }
      return new Response(
        JSON.stringify({ ok: true, action: "created", eventId: created.id }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (type === "UPDATE" && record) {
      if (record.google_event_id) {
        const res = await fetch(
          `${baseUrl}/${encodeURIComponent(record.google_event_id)}`,
          {
            method: "PATCH",
            headers: authHeaders,
            body: JSON.stringify(buildCalendarEvent(record)),
          }
        );
        // If event was manually deleted in Google Calendar, recreate it
        if (res.status === 404 || res.status === 410) {
          const createRes = await fetch(baseUrl, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify(buildCalendarEvent(record)),
          });
          if (!createRes.ok) {
            throw new Error(`GCal recreate failed: ${await createRes.text()}`);
          }
          const created = await createRes.json();
          if (created.id) await saveGoogleEventId(record.id, created.id);
          return new Response(
            JSON.stringify({ ok: true, action: "recreated", eventId: created.id }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (!res.ok) throw new Error(`GCal UPDATE failed: ${await res.text()}`);
        return new Response(
          JSON.stringify({ ok: true, action: "updated", eventId: record.google_event_id }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      } else {
        const res = await fetch(baseUrl, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify(buildCalendarEvent(record)),
        });
        if (!res.ok) throw new Error(`GCal INSERT-on-update failed: ${await res.text()}`);
        const created = await res.json();
        if (created.id) await saveGoogleEventId(record.id, created.id);
        return new Response(
          JSON.stringify({ ok: true, action: "created", eventId: created.id }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    }

    if (type === "DELETE" && old_record?.google_event_id) {
      const res = await fetch(
        `${baseUrl}/${encodeURIComponent(old_record.google_event_id)}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${accessToken}` },
        }
      );
      if (!res.ok && res.status !== 404 && res.status !== 410) {
        throw new Error(`GCal DELETE failed: ${await res.text()}`);
      }
      return new Response(
        JSON.stringify({ ok: true, action: "deleted", eventId: old_record.google_event_id }),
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

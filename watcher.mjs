import { readFile, rename, writeFile } from "node:fs/promises";

const API_URL = "https://vtuapi.internyet.in/api/v2/companies";
const STATE_PATH = new URL("./state.json", import.meta.url);
const MAX_MESSAGE_LENGTH = 4000;
const REQUEST_DELAY_MS = 300;
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const sleep = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateCompany(company, page) {
  if (
    !isRecord(company) ||
    (typeof company.id !== "string" && typeof company.id !== "number") ||
    String(company.id).length === 0 ||
    typeof company.name !== "string" ||
    typeof company.slug !== "string" ||
    typeof company.is_under_scrutiny !== "boolean" ||
    !Number.isFinite(company.internships_count) ||
    company.internships_count < 0 ||
    !isRecord(company.status) ||
    typeof company.status.label !== "string"
  ) {
    throw new Error(`Invalid company data on page ${page}`);
  }

  return {
    id: String(company.id),
    snapshot: {
      name: company.name,
      slug: company.slug,
      is_under_scrutiny: company.is_under_scrutiny,
      status_label: company.status.label,
      internships_count: company.internships_count,
    },
  };
}

async function fetchPage(page) {
  let lastError;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) {
      await sleep(REQUEST_DELAY_MS);
    }

    try {
      const response = await fetch(`${API_URL}?page=${page}`, {
        headers: { "User-Agent": USER_AGENT },
      });

      if (!response.ok) {
        throw new Error(`API returned HTTP ${response.status}`);
      }

      return await response.json();
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(`Failed to fetch page ${page} after 2 retries: ${lastError.message}`);
}

async function fetchSnapshot() {
  const snapshot = new Map();
  let page = 1;

  while (true) {
    if (page > 1) {
      await sleep(REQUEST_DELAY_MS);
    }

    const body = await fetchPage(page);
    const pagination = body?.meta?.pagination;

    if (
      !isRecord(body) ||
      !Array.isArray(body.data) ||
      !isRecord(pagination) ||
      !Number.isInteger(pagination.last_page) ||
      pagination.last_page < page ||
      typeof pagination.has_more !== "boolean"
    ) {
      throw new Error(`Invalid API response on page ${page}`);
    }

    for (const company of body.data) {
      const { id, snapshot: companySnapshot } = validateCompany(company, page);
      // The list can shift while we scan (companies get added), so the same
      // company may show up on two pages. Keep the first copy and move on.
      if (snapshot.has(id)) {
        continue;
      }
      snapshot.set(id, companySnapshot);
    }

    if (!pagination.has_more) {
      break;
    }
    if (page >= pagination.last_page) {
      throw new Error(`Pagination ended unexpectedly on page ${page}`);
    }
    page += 1;
  }

  return snapshot;
}

function validateSavedState(value) {
  if (!isRecord(value)) {
    throw new Error("state.json must contain a JSON object");
  }

  const previous = new Map();
  for (const [id, company] of Object.entries(value)) {
    if (
      !isRecord(company) ||
      typeof company.name !== "string" ||
      typeof company.slug !== "string" ||
      typeof company.is_under_scrutiny !== "boolean" ||
      typeof company.status_label !== "string" ||
      !Number.isFinite(company.internships_count) ||
      company.internships_count < 0
    ) {
      throw new Error("state.json contains invalid company data");
    }
    previous.set(id, company);
  }
  return previous;
}

async function readSavedState() {
  try {
    const savedValue = JSON.parse(await readFile(STATE_PATH, "utf8"));
    if (savedValue === null) {
      return { exists: false, snapshot: new Map() };
    }
    return {
      exists: true,
      snapshot: validateSavedState(savedValue),
    };
  } catch (error) {
    if (error.code === "ENOENT") {
      return { exists: false, snapshot: new Map() };
    }
    if (error instanceof SyntaxError) {
      throw new Error("state.json is not valid JSON");
    }
    throw error;
  }
}

// Alert rules:
// - approved: the scrutiny flag went from true to false (status_label is ignored,
//   because "Published" / "Re-submitted" do not mean approved)
// - opened / increased / new company: only for companies that are approved now
function buildEvents(previous, current) {
  const events = {
    approved: [],
    opened: [],
    increased: [],
    newCompany: [],
  };

  for (const [id, company] of current) {
    const old = previous.get(id);

    if (!old) {
      if (!company.is_under_scrutiny) {
        events.newCompany.push(company);
      }
      continue;
    }

    if (old.is_under_scrutiny === true && company.is_under_scrutiny === false) {
      events.approved.push(company);
      continue;
    }

    if (!company.is_under_scrutiny) {
      if (old.internships_count === 0 && company.internships_count > 0) {
        events.opened.push(company);
      } else if (company.internships_count > old.internships_count) {
        events.increased.push(company);
      }
    }
  }

  return events;
}

function escapeHtml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function makeMessageChunks(title, companies, includeInternshipsCount = false) {
  const chunks = [];
  let message = title;

  for (const company of companies) {
    const name = escapeHtml(company.name.replace(/[\r\n]+/g, " ").trim());
    const count = company.internships_count;
    const label = includeInternshipsCount
      ? `${name} (${count} ${count === 1 ? "internship" : "internships"})`
      : name;
    const url = `https://vtu.internyet.in/companies/${encodeURIComponent(company.slug)}`;
    const line = `\n<a href="${url}">${label}</a>`;

    if (title.length + line.length > MAX_MESSAGE_LENGTH) {
      throw new Error("A company alert exceeds Telegram's message limit");
    }
    if (message.length + line.length > MAX_MESSAGE_LENGTH) {
      chunks.push(message);
      message = title + line;
    } else {
      message += line;
    }
  }

  if (message !== title) {
    chunks.push(message);
  }
  return chunks;
}

function makeTelegramError(status, description, retryAfter) {
  const error = new Error("Telegram alert failed");
  error.status = status;
  error.description = description;
  error.retryAfter = retryAfter;
  error.isParseError = /can't parse entities|parse entities|parse error/i.test(
    description,
  );
  return error;
}

async function sendTelegramMessage(text, token, chatId, useHtml = true) {
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        ...(useHtml ? { parse_mode: "HTML" } : {}),
        disable_web_page_preview: true,
      }),
    });
  } catch {
    throw makeTelegramError(null, "Network request failed");
  }

  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) {
    throw makeTelegramError(
      response.status,
      typeof result?.description === "string"
        ? result.description
        : "Telegram returned an invalid response",
      result?.parameters?.retry_after,
    );
  }
}

// Plain-text fallback: keep the link by writing "Name - URL" instead of an HTML anchor.
function makePlainTextMessage(message) {
  return message
    .replace(/<a\b[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gi, "$2 - $1")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
}

function safeTelegramDescription(description, token) {
  return description
    .replaceAll(
      `https://api.telegram.org/bot${token}/sendMessage`,
      "[REDACTED URL]",
    )
    .replaceAll(token, "[REDACTED]")
    .replace(/[\r\n]+/g, " ");
}

async function sendTelegramMessageWithRetries(message, token, chatId) {
  let text = message;
  let useHtml = true;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await sendTelegramMessage(text, token, chatId, useHtml);
      return;
    } catch (error) {
      const status = error.status ?? "unavailable";
      const description = safeTelegramDescription(error.description, token);
      console.error(`Telegram alert failed (HTTP ${status}): ${description}`);

      if (error.isParseError && useHtml) {
        text = makePlainTextMessage(message);
        useHtml = false;
      }

      if (attempt === 3) {
        throw new Error("Telegram alert failed after 3 attempts");
      }

      if (
        error.status === 429 &&
        typeof error.retryAfter === "number" &&
        Number.isFinite(error.retryAfter) &&
        error.retryAfter >= 0
      ) {
        await sleep(Math.min(error.retryAfter, 30) * 1000);
      } else {
        await sleep(1000);
      }
    }
  }
}

async function sendAlerts(events) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  const categories = [
    { key: "approved", title: "✅ Approved" },
    { key: "opened", title: "🎉 Internships opened" },
    { key: "increased", title: "📈 Internships increased" },
    { key: "newCompany", title: "🆕 New companies" },
  ];
  let sentMessage = false;

  for (const { key, title } of categories) {
    if (events[key].length === 0) {
      continue;
    }
    if (!token || !chatId) {
      throw new Error("Telegram secrets are required to send alerts");
    }

    const messages = makeMessageChunks(
      title,
      events[key],
      key === "approved",
    );
    for (let index = 0; index < messages.length; index += 1) {
      if (sentMessage) {
        await sleep(1000);
      }
      await sendTelegramMessageWithRetries(messages[index], token, chatId);
      sentMessage = true;
    }
  }
}

async function saveSnapshot(snapshot) {
  const temporaryPath = new URL("./state.json.tmp", import.meta.url);
  await writeFile(
    temporaryPath,
    `${JSON.stringify(Object.fromEntries(snapshot), null, 2)}\n`,
    "utf8",
  );
  await rename(temporaryPath, STATE_PATH);
}

async function main() {
  const current = await fetchSnapshot();
  const saved = await readSavedState();

  // Missing or empty state.json: save a baseline and send nothing,
  // so an empty file can never trigger a flood of alerts.
  if (!saved.exists || saved.snapshot.size === 0) {
    await saveSnapshot(current);
    console.log("Baseline saved; no alerts sent.");
    return;
  }

  const events = buildEvents(saved.snapshot, current);
  await sendAlerts(events);
  await saveSnapshot(current);
  console.log("Scan complete; state saved.");
}

main().catch((error) => {
  console.error(`Watcher failed: ${error.message}`);
  process.exitCode = 1;
});

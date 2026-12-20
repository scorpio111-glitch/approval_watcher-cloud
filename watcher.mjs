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
      if (snapshot.has(id)) {
        throw new Error(`Duplicate company id on page ${page}`);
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
      events.newCompany.push(company);
      continue;
    }

    if (
      (old.is_under_scrutiny && !company.is_under_scrutiny) ||
      (old.status_label !== "Published" && company.status_label === "Published")
    ) {
      events.approved.push(company);
    }
    if (old.internships_count === 0 && company.internships_count > 0) {
      events.opened.push(company);
    } else if (company.internships_count > old.internships_count) {
      events.increased.push(company);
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

function makeMessageChunks(title, companies) {
  const chunks = [];
  let message = title;

  for (const company of companies) {
    const name = escapeHtml(company.name.replace(/[\r\n]+/g, " ").trim());
    const url = `https://vtu.internyet.in/companies/${encodeURIComponent(company.slug)}`;
    const line = `\n<a href="${url}">${name}</a>`;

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

async function sendTelegramMessage(text, token, chatId) {
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });
  } catch {
    throw new Error("Could not send Telegram alert");
  }

  if (!response.ok) {
    throw new Error(`Telegram alert failed with HTTP ${response.status}`);
  }
  const result = await response.json().catch(() => null);
  if (!result?.ok) {
    throw new Error("Telegram rejected an alert");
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

  for (const { key, title } of categories) {
    if (events[key].length === 0) {
      continue;
    }
    if (!token || !chatId) {
      throw new Error("Telegram secrets are required to send alerts");
    }

    for (const message of makeMessageChunks(title, events[key])) {
      await sendTelegramMessage(message, token, chatId);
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

  if (!saved.exists) {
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

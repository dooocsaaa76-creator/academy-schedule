// 홍보 마감 카톡 알림 — 매일 오전 9시(한국) GitHub Actions에서 실행
// 내일 마감이고 완료 안 된 홍보 할 일을 담당자별로 묶어, 카카오 ‘나에게 보내기’로 보냅니다.
import { pathToFileURL } from "node:url";

const KAUTH = "https://kauth.kakao.com/oauth/token";
const KMEMO = "https://kapi.kakao.com/v2/api/talk/memo/default/send";
const KME = "https://kapi.kakao.com/v2/user/me";
const DOW = "일월화수목금토";

/* 한국 날짜 (YYYY-MM-DD) */
export function kstDate(offsetDays = 0, now = Date.now()) {
  return new Date(now + 9 * 3600e3 + offsetDays * 864e5).toISOString().slice(0, 10);
}
const md = d => { const [, m, dd] = d.split("-").map(Number); return `${m}/${dd}`; };
const dow = d => DOW[new Date(d + "T00:00:00Z").getUTCDay()];
const CH = { blog: "블로그", sms: "문자", alimtalk: "알림톡", hq: "본사", insta: "인스타", channel: "카카오채널", etc: "" };

/* 내일 마감 업무를 담당자별로 모으기 */
export function collectTasks(events, target) {
  const by = {};
  for (const ev of events) for (const t of ev.tasks || []) {
    if (t.date !== target || t.done || !t.assignee) continue;
    (by[t.assignee] ||= []).push({ ...t, eventTitle: ev.title || "" });
  }
  for (const k in by) by[k].sort((a, b) => (a.time || "").localeCompare(b.time || ""));
  return by;
}

/* 200자 안에 들어가도록 메시지 만들기 */
export function buildText(name, target, tasks) {
  const head = `[홍보 마감] ${name}님, 내일(${md(target)} ${dow(target)}) 마감 ${tasks.length}건`;
  const lines = tasks.map(t => {
    const ch = CH[t.channel] || "", label = t.label || "";
    const what = label.includes(ch) ? label : [ch, label].filter(Boolean).join(" ");
    const extra = [t.eventTitle, t.audience, t.time].filter(Boolean).join(" · ");
    return `■ ${what}${extra ? `\n  ${extra}` : ""}`;
  });
  const tail = "\n완료하면 일정표에서 체크해 주세요.";
  let out = head;
  for (let i = 0; i < lines.length; i++) {
    const rest = lines.length - i - 1;
    const more = rest ? `\n외 ${rest}건은 일정표에서 확인` : "";
    if ((out + "\n" + lines[i] + more + tail).length > 200) {
      const left = lines.length - i;
      const cut = `${out}\n외 ${left}건은 일정표에서 확인`;
      return (cut + tail).length <= 200 ? cut + tail : cut.slice(0, 200);
    }
    out += "\n" + lines[i];
  }
  return (out + tail).length <= 200 ? out + tail : out.slice(0, 200);
}

async function postForm(url, body, headers = {}) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8", ...headers }, body: new URLSearchParams(body) });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, j };
}
export async function refreshToken(restKey, refresh, secret) {
  const body = { grant_type: "refresh_token", client_id: restKey, refresh_token: refresh };
  if (secret) body.client_secret = secret;
  const { ok, j } = await postForm(KAUTH, body);
  if (!ok || !j.access_token) throw Object.assign(new Error(j.error_description || j.error || "토큰 갱신 실패"), { broken: true });
  return j;
}
export async function sendMemo(access, text, appUrl) {
  const tpl = { object_type: "text", text, link: { web_url: appUrl, mobile_web_url: appUrl }, button_title: "일정표 열기" };
  const { ok, j } = await postForm(KMEMO, { template_object: JSON.stringify(tpl) }, { Authorization: "Bearer " + access });
  if (!ok || j.result_code !== 0) throw new Error(j.msg || "메시지 발송 실패");
}

/* 실행 */
export async function run({ db, env, now = Date.now(), log = console.log }) {
  const manual = env.MANUAL === "true", dry = env.DRY_RUN === "true";
  const settings = (await db.doc("academyPrivate/kakaoNotify").get()).data() || {};
  if (!settings.enabled && !manual) { log("카톡 알림이 꺼져 있어 보내지 않았어요. (일정표 > 카톡 알림에서 켜기)"); return { skipped: "off" }; }
  const today = kstDate(0, now), target = env.TARGET_DATE || kstDate(1, now);
  const events = (await db.collection("academyEvents").get()).docs.filter(d => !d.id.startsWith("_")).map(d => d.data());
  const people = (await db.collection("academyKakao").get()).docs;
  const logRef = db.doc(`academyPrivate/kakaoLog_${today}`);
  const prev = (await logRef.get()).data() || {};
  const alreadySent = prev.sent || {};
  const by = collectTasks(events, target);
  const results = [], sent = { ...alreadySent };
  const connected = new Set(people.map(p => p.id));

  for (const p of people) {
    const name = p.id, d = p.data(), tasks = by[name] || [];
    if (env.ONLY_NAME && env.ONLY_NAME !== name) continue;
    let access;
    try {
      const tk = await refreshToken(env.KAKAO_REST_KEY, d.refreshToken, env.KAKAO_CLIENT_SECRET);
      access = tk.access_token;
      const upd = { lastCheckedAt: now, lastError: null };
      if (tk.refresh_token) { upd.refreshToken = tk.refresh_token; upd.refreshExpiresAt = now + (tk.refresh_token_expires_in || 0) * 1000; }
      if (!d.verified) {
        const r = await fetch(KME, { headers: { Authorization: "Bearer " + access } }).then(r => r.json()).catch(() => ({}));
        if (r.id) { upd.verified = true; upd.kakaoId = r.id; }
      }
      await p.ref.update(upd);
    } catch (e) {
      await p.ref.update({ lastError: e.message, lastErrorAt: now });
      results.push({ name, status: "broken", count: tasks.length, error: e.message });
      continue;
    }
    if (!tasks.length) continue;
    if (alreadySent[name] && !dry && !manual) { results.push({ name, status: "already", count: tasks.length }); continue; }
    const text = buildText(name, target, tasks);
    if (dry) { results.push({ name, status: "dry", count: tasks.length, text }); continue; }
    try {
      await sendMemo(access, text, env.APP_URL);
      sent[name] = true;
      await p.ref.update({ lastSentAt: now });
      results.push({ name, status: "sent", count: tasks.length });
    } catch (e) {
      results.push({ name, status: "error", count: tasks.length, error: e.message });
    }
  }
  for (const [name, tasks] of Object.entries(by)) {
    if (!connected.has(name) && (!env.ONLY_NAME || env.ONLY_NAME === name)) results.push({ name, status: "not-connected", count: tasks.length });
  }
  await logRef.set({ day: today, target, dryRun: dry, manual, runAt: now, results, sent }, { merge: true });
  log(`마감일 ${target} · ${dry ? "확인만(보내지 않음)" : "발송"}`);
  for (const r of results) log(`- ${r.name}: ${({ sent: "보냄", dry: "보낼 예정", already: "오늘 이미 보냄", broken: "연결 끊김", error: "실패", "not-connected": "연결 안 됨" })[r.status]} (${r.count}건)${r.error ? " · " + r.error : ""}${r.text ? "\n" + r.text.replace(/^/gm, "    ") : ""}`);
  if (!results.length) log("- 보낼 업무가 없어요.");
  return { target, results };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const { initializeApp, cert } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  const env = process.env;
  for (const k of ["FIREBASE_SERVICE_ACCOUNT", "KAKAO_REST_KEY", "APP_URL"]) if (!env[k]) { console.error(`GitHub Secrets에 ${k}가 없어요.`); process.exit(1); }
  initializeApp({ credential: cert(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT)) });
  const out = await run({ db: getFirestore(), env });
  if (out.results?.some(r => r.status === "error")) process.exitCode = 1;
}

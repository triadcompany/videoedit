// Publicação no TikTok (Content Posting API, Direct Post).
//
// Variáveis de ambiente (EasyPanel):
//   TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET  credenciais do app em developers.tiktok.com
//   PUBLIC_URL                               endereço público do sistema (https://seu-dominio); sem ele, usa o do pedido
// Só para testes: TIKTOK_API_BASE e TIKTOK_AUTH_URL apontam para um TikTok simulado.
//
// Cada pessoa conecta as próprias contas do TikTok. Os tokens ficam em data/tiktok.json (modo 0600),
// nunca vão para o navegador e nunca são escritos no código.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import express from "express";

const API = (process.env.TIKTOK_API_BASE || "https://open.tiktokapis.com").replace(/\/$/, "");
const AUTH_URL = process.env.TIKTOK_AUTH_URL || "https://www.tiktok.com/v2/auth/authorize/";
const SCOPES = "user.info.basic,video.publish,video.upload";
// Cotas do TikTok por conta em 24 h: ~15 publicações diretas e 5 rascunhos pendentes (valores da documentação; ajustáveis por variável).
const LIMITS = { direct: Number(process.env.TIKTOK_LIMIT_DIRECT) || 15, draft: Number(process.env.TIKTOK_LIMIT_DRAFT) || 5 };
const CHUNK = 10 * 1024 * 1024; // pedaços de 10 MB (o TikTok aceita de 5 a 64 MB; o último pode ser maior)

export function setupTikTok(app, ctx) {
  const { DATA, DIRS, getDb, canVariation } = ctx;
  // aceita o valor colado com aspas, espaços ou < > por engano
  const clean = (v) => String(v || "").trim().replace(/^["'<\s]+|["'>\s]+$/g, "");
  const KEY = clean(process.env.TIKTOK_CLIENT_KEY);
  const SECRET = clean(process.env.TIKTOK_CLIENT_SECRET);
  const configured = !!(KEY && SECRET);
  // só o começo e o fim da chave (a chave do app não é segredo, mas não precisa aparecer inteira)
  const keyHint = KEY ? `${KEY.slice(0, 4)}…${KEY.slice(-3)} (${KEY.length} caracteres)` : "";
  console.log(configured ? `[tiktok] ativo. client_key ${keyHint}` : "[tiktok] não configurado (faltam TIKTOK_CLIENT_KEY e TIKTOK_CLIENT_SECRET)");
  const FILE = path.join(DATA, "tiktok.json");

  let store = { accounts: [], posts: [] };
  try { store = { accounts: [], posts: [], ...JSON.parse(fs.readFileSync(FILE, "utf8")) }; } catch {}
  // publicações que estavam em andamento quando o servidor reiniciou não têm como continuar
  for (const p of store.posts) if (p.status === "uploading") { p.status = "failed"; p.error = "O servidor reiniciou durante o envio. Envie de novo."; }
  const persist = () => { fs.writeFileSync(FILE, JSON.stringify(store, null, 2), { mode: 0o600 }); };
  persist();

  const base = (req) => (process.env.PUBLIC_URL || `${req.get("x-forwarded-proto") || req.protocol}://${req.get("host")}`).replace(/\/$/, "");
  const redirectUri = (req) => `${base(req)}/api/tiktok/callback`;
  const mine = (req) => store.accounts.filter((a) => a.owner === req.user.id);
  const publicAccount = (a) => ({ id: a.id, name: a.name, username: a.username || "", avatar: a.avatar || "" });
  const states = new Map(); // state -> { user, t }

  const form = (o) => new URLSearchParams(o).toString();
  async function call(url, opts) {
    const r = await fetch(url, opts);
    const j = await r.json().catch(() => ({}));
    return { r, j };
  }
  const apiErr = (j, fallback) => {
    const e = j?.error;
    return e && e.code && e.code !== "ok" ? `${e.code}${e.message ? `: ${e.message}` : ""}` : j?.error_description || fallback;
  };

  async function tokenRequest(params) {
    const { r, j } = await call(`${API}/v2/oauth/token/`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Cache-Control": "no-cache" },
      body: form({ client_key: KEY, client_secret: SECRET, ...params }),
    });
    if (!r.ok || !j.access_token) throw new Error(j.error_description || j.error || "O TikTok recusou o acesso.");
    return j;
  }
  const applyToken = (a, t) => {
    a.access = t.access_token;
    a.refresh = t.refresh_token || a.refresh;
    a.expiresAt = Date.now() + (t.expires_in || 86400) * 1000;
    a.refreshExpiresAt = Date.now() + (t.refresh_expires_in || 31536000) * 1000;
    a.scope = t.scope || a.scope;
  };
  async function freshToken(a) {
    if (a.expiresAt - Date.now() > 5 * 60 * 1000) return a.access;
    const t = await tokenRequest({ grant_type: "refresh_token", refresh_token: a.refresh });
    applyToken(a, t);
    persist();
    return a.access;
  }
  const authed = (token, extra = {}) => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8", ...extra });

  // ---------- conexão de contas ----------
  app.get("/api/tiktok/status", (req, res) => {
    res.set("Cache-Control", "no-store").json({
      configured, keyHint,
      redirectUri: configured ? redirectUri(req) : null,
      accounts: mine(req).map((a) => ({ ...publicAccount(a), canDraft: String(a.scope || "").includes("video.upload"), quota: quota(a.id) })),
    });
  });

  app.get("/api/tiktok/connect", (req, res) => {
    if (!configured) return res.status(503).send("O TikTok ainda não foi configurado no servidor (TIKTOK_CLIENT_KEY e TIKTOK_CLIENT_SECRET).");
    for (const [k, v] of states) if (Date.now() - v.t > 10 * 60 * 1000) states.delete(k);
    const state = crypto.randomBytes(18).toString("hex");
    states.set(state, { user: req.user.id, t: Date.now() });
    const q = form({ client_key: KEY, scope: SCOPES, response_type: "code", redirect_uri: redirectUri(req), state });
    res.redirect(302, `${AUTH_URL}?${q}`);
  });

  app.get("/api/tiktok/callback", async (req, res) => {
    const back = (msg) => res.redirect(302, `/?tiktok=${encodeURIComponent(msg)}`);
    try {
      const st = states.get(String(req.query.state || ""));
      states.delete(String(req.query.state || ""));
      if (!st || st.user !== req.user.id || Date.now() - st.t > 10 * 60 * 1000) return back("A conexão expirou. Tente de novo.");
      if (req.query.error) return back(req.query.error === "access_denied" ? "Você não autorizou o acesso no TikTok." : "O TikTok não concluiu a conexão.");
      const t = await tokenRequest({ code: String(req.query.code || ""), grant_type: "authorization_code", redirect_uri: redirectUri(req) });
      const { r, j } = await call(`${API}/v2/user/info/?fields=open_id,display_name,avatar_url,username`, { headers: authed(t.access_token) });
      const u = j?.data?.user || {};
      if (!r.ok && !u.open_id && !t.open_id) return back("Não foi possível ler o perfil do TikTok.");
      const openId = u.open_id || t.open_id;
      let a = store.accounts.find((x) => x.id === openId && x.owner === req.user.id);
      if (!a) { a = { id: openId, owner: req.user.id }; store.accounts.push(a); }
      Object.assign(a, { name: u.display_name || "Conta do TikTok", username: u.username || "", avatar: u.avatar_url || "" });
      applyToken(a, t);
      persist();
      back("ok");
    } catch (e) {
      back(e.message || "Falha ao conectar.");
    }
  });

  app.delete("/api/tiktok/accounts/:id", async (req, res) => {
    const i = store.accounts.findIndex((a) => a.id === req.params.id && a.owner === req.user.id);
    if (i < 0) return res.status(404).json({ error: "Conta não encontrada." });
    const [a] = store.accounts.splice(i, 1);
    persist(); // o token sai do servidor mesmo que o aviso ao TikTok falhe
    try {
      await call(`${API}/v2/oauth/revoke/`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form({ client_key: KEY, client_secret: SECRET, token: a.access }),
      });
    } catch {}
    res.json({ ok: true });
  });

  // opções que o TikTok permite para essa conta agora (privacidade, comentários, duração máxima)
  app.get("/api/tiktok/accounts/:id/creator", async (req, res) => {
    const a = mine(req).find((x) => x.id === req.params.id);
    if (!a) return res.status(404).json({ error: "Conta não encontrada." });
    try {
      const token = await freshToken(a);
      const { r, j } = await call(`${API}/v2/post/publish/creator_info/query/`, { method: "POST", headers: authed(token), body: "{}" });
      if (!r.ok || (j.error?.code && j.error.code !== "ok")) {
        const code = j?.error?.code;
        if (code === "access_token_invalid" || code === "scope_not_authorized") return res.status(409).json({ error: "O acesso a essa conta expirou. Conecte a conta de novo." });
        return res.status(502).json({ error: apiErr(j, "O TikTok não respondeu.") });
      }
      const d = j.data || {};
      res.json({
        username: d.creator_username || a.username, nickname: d.creator_nickname || a.name, avatar: d.creator_avatar_url || a.avatar,
        privacy: d.privacy_level_options || [], commentDisabled: !!d.comment_disabled, duetDisabled: !!d.duet_disabled,
        stitchDisabled: !!d.stitch_disabled, maxSeconds: d.max_video_post_duration_sec || 0,
      });
    } catch (e) {
      res.status(502).json({ error: e.message || "Falha ao consultar o TikTok." });
    }
  });

  // ---------- publicar ----------
  const ownPosts = (req) => store.posts.filter((p) => p.owner === req.user.id).sort((x, y) => y.at - x.at);
  const postView = (p) => ({ id: p.id, mode: p.mode || "direct", variation: p.variation, label: p.label, account: p.accountName, status: p.status, progress: p.progress || 0, error: p.error || "", at: p.at });

  app.get("/api/tiktok/posts", (req, res) => {
    res.set("Cache-Control", "no-store").json(ownPosts(req).slice(0, 30).map(postView));
  });

  // conta o que a conta já recebeu nas últimas 24 h (envios que falharam antes de o TikTok aceitar não contam)
  const quota = (accountId) => {
    const since = Date.now() - 24 * 60 * 60 * 1000;
    const used = { direct: 0, draft: 0 };
    for (const p of store.posts) if (p.account === accountId && p.at >= since && !(p.status === "failed" && !p.publishId)) used[p.mode === "draft" ? "draft" : "direct"]++;
    return { direct: { used: used.direct, limit: LIMITS.direct }, draft: { used: used.draft, limit: LIMITS.draft } };
  };

  // apaga do histórico os envios que falharam (só os da própria pessoa)
  app.delete("/api/tiktok/posts", (req, res) => {
    const before = store.posts.length;
    store.posts = store.posts.filter((p) => !(p.owner === req.user.id && p.status === "failed"));
    persist();
    res.json({ removed: before - store.posts.length });
  });

  const PRIVACY = new Set(["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"]);

  async function upload(post, a, file) {
    const size = fs.statSync(file).size;
    const chunk = size < CHUNK ? size : CHUNK;
    const total = Math.max(1, Math.floor(size / chunk));
    const token = await freshToken(a);
    const draft = post.mode === "draft";
    const body = draft ? { source_info: { source: "FILE_UPLOAD", video_size: size, chunk_size: chunk, total_chunk_count: total } } : {
      post_info: {
        title: post.title, privacy_level: post.privacy,
        disable_comment: post.disableComment, disable_duet: post.disableDuet, disable_stitch: post.disableStitch,
        brand_content_toggle: post.brandedContent, brand_organic_toggle: post.yourBrand,
      },
      source_info: { source: "FILE_UPLOAD", video_size: size, chunk_size: chunk, total_chunk_count: total },
    };
    const { r, j } = await call(`${API}/v2/post/publish/${draft ? "inbox/video" : "video"}/init/`, { method: "POST", headers: authed(token), body: JSON.stringify(body) });
    if (!r.ok || (j.error?.code && j.error.code !== "ok")) throw new Error(initError(j));
    const { publish_id: publishId, upload_url: url } = j.data || {};
    if (!publishId || !url) throw new Error("O TikTok não devolveu o endereço de envio.");
    post.publishId = publishId;

    const fd = fs.openSync(file, "r");
    try {
      for (let i = 0; i < total; i++) {
        const start = i * chunk;
        const end = i === total - 1 ? size - 1 : start + chunk - 1; // o último pedaço leva a sobra
        const buf = Buffer.alloc(end - start + 1);
        fs.readSync(fd, buf, 0, buf.length, start);
        const up = await fetch(url, {
          method: "PUT",
          headers: { "Content-Type": "video/mp4", "Content-Length": String(buf.length), "Content-Range": `bytes ${start}-${end}/${size}` },
          body: buf,
        });
        if (!up.ok && up.status !== 206) throw new Error(`O TikTok recusou o envio (erro ${up.status}).`);
        post.progress = Math.round(((i + 1) / total) * 100);
      }
    } finally { fs.closeSync(fd); }

    // o TikTok processa o vídeo depois do envio; acompanhamos até terminar
    post.status = "processing";
    persist();
    for (let n = 0; n < 60; n++) {
      await new Promise((ok) => setTimeout(ok, n < 5 ? 3000 : 10000));
      const t2 = await freshToken(a);
      const s = await call(`${API}/v2/post/publish/status/fetch/`, { method: "POST", headers: authed(t2), body: JSON.stringify({ publish_id: publishId }) });
      const st = s.j?.data?.status;
      if (st === "PUBLISH_COMPLETE") { post.status = "published"; ctx.onSent?.(post.variation, "published"); return; }
      if (st === "SEND_TO_USER_INBOX") { post.status = "draft"; ctx.onSent?.(post.variation, "draft"); return; }
      if (st === "FAILED") throw new Error(failReason(s.j.data.fail_reason));
    }
    post.status = "processing"; // ainda processando no TikTok; não é falha
    post.note = "O TikTok ainda está processando. Confira no app do TikTok.";
  }

  const initError = (j) => {
    const c = j?.error?.code;
    const map = {
      unaudited_client_can_only_post_to_private_accounts: "O app ainda não foi aprovado na auditoria do TikTok: só é possível publicar em conta privada e como \"Somente eu\".",
      url_ownership_unverified: "O TikTok não verificou o domínio do app.",
      spam_risk_too_many_posts: "Limite diário de publicações do TikTok atingido para essa conta. Tente amanhã.",
      spam_risk_user_banned_from_posting: "O TikTok bloqueou essa conta de publicar.",
      reached_active_user_cap: "O app atingiu o limite diário de usuários do TikTok.",
      access_token_invalid: "O acesso a essa conta expirou. Conecte a conta de novo.",
      scope_not_authorized: "Falta autorizar a publicação nessa conta. Conecte a conta de novo.",
      rate_limit_exceeded: "Muitos pedidos ao TikTok. Espere um minuto.",
      privacy_level_option_mismatch: "Essa opção de privacidade não está disponível para a conta.",
    };
    return map[c] || apiErr(j, "O TikTok recusou a publicação.");
  };
  const failReason = (r) => ({
    file_format_check_failed: "O TikTok não aceitou o formato do vídeo.",
    duration_check_failed: "A duração do vídeo não é aceita para essa conta.",
    frame_rate_check_failed: "O TikTok não aceitou a taxa de quadros.",
    picture_size_check_failed: "O TikTok não aceitou a resolução do vídeo.",
    internal: "Erro interno do TikTok. Tente de novo.",
  }[r] || `O TikTok não publicou o vídeo${r ? ` (${r})` : ""}.`);

  app.post("/api/tiktok/publish", express.json({ limit: "20kb" }), (req, res) => {
    const b = req.body || {};
    const a = mine(req).find((x) => x.id === b.account);
    if (!a) return res.status(404).json({ error: "Conta do TikTok não encontrada." });
    const db = getDb();
    const v = db.variations.find((x) => x.id === b.variation);
    if (!v || !canVariation(req, v.id)) return res.status(404).json({ error: "Variação não encontrada." });
    if (v.status !== "ready" || v.cap === "processing") return res.status(409).json({ error: "Essa variação ainda está sendo editada." });
    const file = path.join(DIRS.out, v.capFile || v.baseFile || v.file);
    if (!fs.existsSync(file)) return res.status(404).json({ error: "Arquivo do vídeo não encontrado." });
    const draft = b.mode === "draft";
    if (draft && !String(a.scope || "").includes("video.upload")) return res.status(409).json({ error: "Essa conta ainda não autorizou o envio de rascunhos. Conecte a conta de novo." });
    const q = quota(a.id)[draft ? "draft" : "direct"];
    if (q.used >= q.limit) return res.status(429).json({ error: draft ? `Essa conta já recebeu ${q.used} rascunhos nas últimas 24 horas (limite do TikTok: ${q.limit}).` : `Essa conta já recebeu ${q.used} publicações nas últimas 24 horas (limite do TikTok: cerca de ${q.limit}).` });
    const title = String(b.title || "").trim();
    if (title.length > 2200) return res.status(400).json({ error: "A legenda passa de 2.200 caracteres." });
    if (!draft && !PRIVACY.has(b.privacy)) return res.status(400).json({ error: "Escolha quem pode ver o vídeo." });
    if (b.confirmed !== true) return res.status(400).json({ error: "Confirme a publicação." });
    const yourBrand = b.yourBrand === true, brandedContent = b.brandedContent === true;
    if (!draft && b.commercial === true && !yourBrand && !brandedContent) return res.status(400).json({ error: "Marque se o vídeo promove sua marca, uma parceria paga ou os dois." });
    if (!draft && brandedContent && b.privacy === "SELF_ONLY") return res.status(400).json({ error: "Conteúdo de marca em parceria não pode ser privado." });
    if (store.posts.some((p) => p.variation === v.id && p.account === a.id && (p.status === "uploading" || p.status === "processing")))
      return res.status(409).json({ error: "Esse vídeo já está sendo enviado para essa conta." });

    const post = {
      id: crypto.randomUUID(), owner: req.user.id, account: a.id, accountName: a.name, mode: draft ? "draft" : "direct", variation: v.id, label: String(v.label || "").slice(0, 120),
      title, privacy: b.privacy, disableComment: b.disableComment !== false, disableDuet: b.disableDuet !== false, disableStitch: b.disableStitch !== false,
      yourBrand: b.commercial === true && yourBrand, brandedContent: b.commercial === true && brandedContent,
      status: "uploading", progress: 0, at: Date.now(),
    };
    store.posts.push(post);
    store.posts = store.posts.slice(-300);
    persist();
    upload(post, a, file)
      .catch((e) => { post.status = "failed"; post.error = e.message || "Falha no envio."; })
      .finally(persist);
    res.json(postView(post));
  });
}
